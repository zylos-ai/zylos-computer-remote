import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { compareSemver, versionStatus, updateHint, outdatedRefusal } from '../src/lib/client-update.js';
import { startService, cli, postJSON, SimDevice, sleep } from './helpers.js';
import { safePause, safePermissions } from '../src/lib/device-lane.js';

describe('device status sanitizers', () => {
  test('pause keeps startup_pause', () => {
    assert.deepEqual(safePause({ reason: 'startup_pause', emergency_stop: false }), { reason: 'startup_pause', emergency_stop: false });
    assert.deepEqual(safePause({ reason: 'bogus' }), {});
  });
  test('permissions are whitelisted', () => {
    assert.deepEqual(safePermissions({ screen: true, ax: false, accessibility: 'granted', input_monitoring: 'not_determined',
      secret: 'x', screen2: true, automation: { nested: 1 } }), { screen: true, ax: false, accessibility: 'granted', input_monitoring: 'not_determined' });
    assert.deepEqual(safePermissions({ screen: 'Has Spaces <script>' }), {});
    assert.deepEqual(safePermissions(['screen']), {});
    assert.deepEqual(safePermissions(null), {});
  });
});

describe('semver compare', () => {
  test('orders versions', () => {
    assert.equal(compareSemver('1.2.3', '1.2.3'), 0);
    assert.equal(compareSemver('1.2.3', '1.2.4'), -1);
    assert.equal(compareSemver('1.10.0', '1.9.9'), 1);
    assert.equal(compareSemver('v2.0.0', '1.99.99'), 1);
    assert.equal(compareSemver('1.0.0-beta.2', '1.0.0'), -1);
    assert.equal(compareSemver('1.0.0-beta.2', '1.0.0-beta.10'), -1);
    assert.equal(compareSemver('1.0.0-alpha', '1.0.0-1'), 1);
    assert.equal(compareSemver('1.0.0+build.5', '1.0.0'), 0);
  });
  test('invalid => null', () => {
    for (const v of ['', 'sim/1.0', '1.2', null, undefined, 'abc']) assert.equal(compareSemver(v, '1.0.0'), null);
  });
});

describe('versionStatus / updateHint', () => {
  const cu = { enabled: true, latestVersion: '1.3.0', minVersion: '1.2.0', updateBaseUrl: 'https://h/computer-remote/updates', notes: 'n' };
  test('disabled => no hint, never outdated', () => {
    assert.equal(updateHint({ ...cu, enabled: false }, '0.0.1'), null);
    assert.deepEqual(versionStatus({ ...cu, enabled: false }, '0.0.1'), { outdated: false, required: false, known: true });
  });
  test('below min => required', () => {
    assert.deepEqual(updateHint(cu, '1.1.9'), { latest: '1.3.0', min_version: '1.2.0', url: 'https://h/computer-remote/updates', notes: 'n', outdated: true, required: true });
  });
  test('between min and latest => outdated only', () => {
    assert.deepEqual(versionStatus(cu, '1.2.0'), { outdated: true, required: false, known: true });
  });
  test('current => neither', () => {
    assert.deepEqual(versionStatus(cu, '1.3.0'), { outdated: false, required: false, known: true });
  });
  test('unknown version => not outdated', () => {
    assert.deepEqual(versionStatus(cu, 'sim/1.0'), { outdated: false, required: false, known: false });
    assert.deepEqual(versionStatus(cu, ''), { outdated: false, required: false, known: false });
  });
  test('refusal shape', () => {
    const r = outdatedRefusal('d1', cu, '1.0.0');
    assert.equal(r.status_code, 426);
    assert.equal(r.body.error.code, 'client_outdated');
    assert.equal(r.body.error.min_version, '1.2.0');
  });
});

async function pairedDevice(svc, clientVersion) {
  const pc = await cli(svc, ['pair-code']);
  const dev = new SimDevice({ baseURL: svc.deviceURL });
  const r = await dev.pair(pc.json.code);
  assert.equal(r.status, 200);
  const c = await dev.connect({ clientVersion });
  assert.ok(c.authOK);
  await sleep(50);
  return dev;
}

describe('client update disabled (default)', () => {
  let svc, dev;
  before(async () => { svc = await startService(); });
  after(async () => { dev?.close(); await svc?.stop(); fs.rmSync(svc.dir, { recursive: true, force: true }); });
  test('auth_ok has no update field; old client can act; listing has no outdated flag', async () => {
    dev = await pairedDevice(svc, '0.0.1');
    assert.equal('update' in dev.authOK, false);
    const ls = await cli(svc, ['devices']);
    assert.equal(ls.json.devices[0].client_version, '0.0.1');
    assert.equal('outdated' in ls.json.devices[0], false);
    const r = await cli(svc, ['apps']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  });
});

describe('client update enabled', () => {
  let svc;
  const devs = [];
  before(async () => {
    svc = await startService({ COMPUTER_REMOTE_CLIENT_UPDATE_ENABLED: 'true', COMPUTER_REMOTE_CLIENT_LATEST_VERSION: '1.3.0',
      COMPUTER_REMOTE_CLIENT_MIN_VERSION: '1.2.0', COMPUTER_REMOTE_CLIENT_UPDATE_BASE_URL: 'https://h.example/computer-remote/updates/',
      COMPUTER_REMOTE_CLIENT_UPDATE_NOTES: 'fixes' });
  });
  after(async () => { devs.forEach((d) => d.close()); await svc?.stop(); fs.rmSync(svc.dir, { recursive: true, force: true }); });

  test('outdated client: hint in auth_ok, stays online, actions refused with client_outdated', async () => {
    const dev = await pairedDevice(svc, '1.1.0'); devs.push(dev);
    assert.deepEqual(dev.authOK.update, { latest: '1.3.0', min_version: '1.2.0', url: 'https://h.example/computer-remote/updates', notes: 'fixes', outdated: true, required: true });
    const ls = await cli(svc, ['devices']);
    const d = ls.json.devices[0];
    assert.deepEqual([d.online, d.client_version, d.outdated, d.update_required], [true, '1.1.0', true, true]);
    const r = await cli(svc, ['apps']);
    assert.notEqual(r.code, 0);
    assert.equal(r.json.error.code, 'client_outdated');
    assert.equal(r.json.error.min_version, '1.2.0');
    assert.equal(dev.requests.length, 0);
    const f = await postJSON(`${svc.agentURL}/v1/files`, { op: 'roots' }, { 'X-Computer-Remote-Token': svc.token() });
    assert.equal(f.json.status_code, 426);
    assert.equal(f.json.body.error.code, 'client_outdated');
    assert.equal(f.json.body.error.min_version, '1.2.0');
    assert.match(svc.logs(), /client_outdated/);
    dev.close(); await sleep(100);
  });

  test('current client: not outdated, actions dispatched', async () => {
    const dev = await pairedDevice(svc, '1.3.0'); devs.push(dev);
    assert.deepEqual([dev.authOK.update.outdated, dev.authOK.update.required], [false, false]);
    const r = await cli(svc, ['apps', '--device', dev.deviceId]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(dev.requests.length, 1);
    dev.close(); await sleep(100);
  });

  test('unparseable client version: not outdated, warn logged, actions allowed', async () => {
    const dev = await pairedDevice(svc, 'sim/1.0'); devs.push(dev);
    assert.equal(dev.authOK.update.required, false);
    assert.match(svc.logs(), /unparseable client_version/);
    const r = await cli(svc, ['apps', '--device', dev.deviceId]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
  });
});

describe('status sanitization end to end', () => {
  let svc, dev;
  before(async () => { svc = await startService(); });
  after(async () => { dev?.close(); await svc?.stop(); fs.rmSync(svc.dir, { recursive: true, force: true }); });
  test('devices shows startup_pause and only whitelisted permissions', async () => {
    dev = await pairedDevice(svc, '1.0.0');
    dev.send('status', { state: 'idle', pause: { generation: 1, reason: 'startup_pause', emergency_stop: false },
      permissions: { screen: true, accessibility: 'granted', evil: 'x', ax: { deep: true } } });
    await sleep(80);
    const d = (await cli(svc, ['devices'])).json.devices[0];
    assert.equal(d.pause.reason, 'startup_pause');
    assert.deepEqual(d.permissions, { screen: true, accessibility: 'granted' });
  });
});
