// End-to-end: real service process + real CLI + JS simulated Mac client.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startService, cli, postJSON, SimDevice, SIM_PNG, startPrefixProxy, sleep } from './helpers.js';

describe('computer-remote e2e (JS simulated device)', () => {
  let svc;
  let proxy;
  before(async () => {
    svc = await startService({ COMPUTER_REMOTE_HEARTBEAT_MS: '300', COMPUTER_REMOTE_OFFLINE_AFTER_MS: '1200' });
    proxy = await startPrefixProxy(svc.ports.device);
  });
  after(async () => {
    await proxy?.close();
    await svc?.stop();
    // Secrets/payloads must never be logged.
    assert.doesNotMatch(svc.logs(), new RegExp(SIM_PNG.toString('base64').slice(0, 24).replace(/[+/]/g, '.')));
    assert.doesNotMatch(svc.logs(), /hunter2-secret-text/);
    fs.rmSync(svc.dir, { recursive: true, force: true });
  });

  let dev;

  test('pair-code -> pair through the /computer-remote prefix -> devices', async () => {
    const pc = await cli(svc, ['pair-code']);
    assert.equal(pc.code, 0, pc.stderr);
    assert.match(pc.json.code, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(pc.json.ttl_s, 600);

    dev = new SimDevice({ baseURL: proxy.baseURL });
    const r = await dev.pair(pc.json.code.toLowerCase().replace(/^(....)/, '$1-')); // normalization: case + dash
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(r.json.device_id, /^[0-9a-f-]{36}$/);

    // One-shot: the same code is now dead.
    const again = await new SimDevice({ baseURL: proxy.baseURL }).pair(pc.json.code);
    assert.deepEqual([again.status, again.json.error], [400, 'invalid_code']);

    const st = fs.statSync(path.join(svc.dir, 'devices.json'));
    assert.equal(st.mode & 0o777, 0o600);
    const saved = JSON.parse(fs.readFileSync(path.join(svc.dir, 'devices.json'), 'utf8'));
    assert.equal(saved.devices[0].device_id, dev.deviceId);
    assert.equal(saved.devices[0].name, 'Sim Mac');

    const ls = await cli(svc, ['devices']);
    assert.equal(ls.json.devices.length, 1);
    assert.equal(ls.json.devices[0].online, false);
  });

  test('ws handshake via prefix proxy: hello -> auth (DER sig) -> auth_ok, status, online', async () => {
    const r = await dev.connect();
    assert.ok(r.authOK, `closed ${r.closeCode}`);
    assert.equal(r.authOK.v, 1);
    const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(r.authOK.remote_version, manifest.version);
    assert.equal(r.authOK.heartbeat_s, 1); // 300ms rounds to the 1s floor
    assert.deepEqual(r.authOK.policy, { max_batch: 10, call_timeout_s: 120 });
    await sleep(100);
    const ls = await cli(svc, ['devices']);
    const d = ls.json.devices[0];
    assert.equal(d.online, true);
    assert.equal(d.state, 'idle');
    assert.deepEqual(d.permissions, { screen: true, ax: true });
    assert.equal(d.displays[0].scale, 2);
    assert.ok(Date.parse(d.last_seen_at) > Date.now() - 5000);

    dev.send('status', {
      state: 'idle', permissions: { screen: true, ax: true },
      authorization: { revision: 4, grants_revision: 3, credential: 'ready', grants: { 'com.secret.App': 'always' }, secret: 'never expose' },
    });
    await sleep(50);
    const sanitized = (await cli(svc, ['devices'])).json.devices[0].authorization;
    assert.deepEqual(sanitized, { revision: 4, grants_revision: 3, credential: 'ready' });
  });

  test('server pings and the device stays online past offline_after when it pongs', async () => {
    await sleep(1600);
    assert.ok(dev.frames.filter((t) => t === 'ping').length >= 3);
    const ls = await cli(svc, ['devices']);
    assert.equal(ls.json.devices[0].online, true);
  });

  test('screenshot: CLI writes the PNG to a 0600 temp file, prints only path+size', async () => {
    const r = await cli(svc, ['screenshot', '--app', 'com.apple.TextEdit']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.status, 'ok');
    assert.equal(r.json.device_id, dev.deviceId);
    assert.deepEqual({ ...r.json.screenshot, path: undefined }, { path: undefined, width: 2, height: 1, scale: 2, mime: 'image/png', app: 'com.apple.TextEdit' });
    assert.ok(!r.stdout.includes(SIM_PNG.toString('base64')));
    assert.ok(r.json.screenshot.path.startsWith(svc.shotDir));
    assert.deepEqual(fs.readFileSync(r.json.screenshot.path), SIM_PNG);
    assert.equal(fs.statSync(r.json.screenshot.path).mode & 0o777, 0o600);

    const req = dev.requests.at(-1);
    assert.deepEqual(req.actions, [{ type: 'screenshot' }]);
    assert.equal(req.screenshot_after, false);
    assert.equal(req.target_app, 'com.apple.TextEdit');
    assert.match(req.session_id, /^[0-9a-f-]{36}$/);
    assert.equal(req.agent.member_id, 'local-agent');
  });

  test('malformed application targets are rejected before any device permission request', async () => {
    const before = dev.requests.length;
    for (const target_app of [{ bundle_id: 'test.app' }, [], 1, true, null, '', '  ']) {
      const r = await postJSON(`${svc.agentURL}/v1/execute`, {
        device: dev.deviceId, action: 'computer.batch', params: { target_app, actions: [{ type: 'ax_inspect' }] },
      }, { 'X-Computer-Remote-Token': svc.token() });
      assert.equal(r.status, 200); // The API wraps action failures in its HTTP response.
      assert.equal(r.json.status_code, 400);
      assert.equal(r.json.body.error, 'invalid_target_app');
      assert.match(JSON.stringify(r.json), /target_app must be a non-empty string/);
      assert.equal(dev.requests.length, before);
    }
    const invalidCLI = await cli(svc, ['act', JSON.stringify({ target_app: { bundle_id: 'test.app' }, actions: [{ type: 'ax_inspect' }] })]);
    assert.notEqual(invalidCLI.code, 0);
    assert.match(invalidCLI.stderr + invalidCLI.stdout, /target_app must be a non-empty string/);
    assert.equal(dev.requests.length, before);
  });

  test('act: Claude computer-tool names are normalized onto the wire protocol', async () => {
    const actions = [
      { action: 'left_click', coordinate: [120.4, 45.6] },
      { type: 'type', text: 'hunter2-secret-text', delivery_mode: 'foreground' },
      { action: 'key', text: 'command+Return' },
      { action: 'scroll', coordinate: [10, 10], scroll_direction: 'up', scroll_amount: 2 },
      { action: 'wait', duration: 0.5 },
      {
        type: 'wait', ms: 0, bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 'axw:501:0', poll_ms: 25,
        until: { match: { role: 'AXTextArea' }, value_equals: 'ready' },
      },
    ];
    const r = await cli(svc, ['act', JSON.stringify(actions), '--allow-foreground']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.executed, 6);
    assert.equal(r.json.frontmost_app, 'com.apple.TextEdit');
    assert.ok(fs.existsSync(r.json.screenshot.path)); // screenshot_after defaults to true
    const req = dev.requests.at(-1);
    assert.deepEqual(req.actions, [
      { type: 'click', x: 120, y: 46, button: 'left' },
      { type: 'type', text: 'hunter2-secret-text', delivery_mode: 'foreground' },
      { type: 'keypress', keys: ['cmd', 'enter'] },
      { type: 'scroll', x: 10, y: 10, scroll_x: 0, scroll_y: -2 },
      { type: 'wait', ms: 500 },
      {
        type: 'wait', ms: 0, bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 'axw:501:0', poll_ms: 50,
        until: { match: { role: 'AXTextArea' }, value_equals: 'ready' },
      },
    ]);
    assert.equal(req.screenshot_after, true);
    // Same agent session across calls.
    assert.equal(req.session_id, dev.requests[0].session_id);
  });

  test('act validation happens before the network; server validates too', async () => {
    const r = await cli(svc, ['act', JSON.stringify(Array.from({ length: 11 }, () => ({ type: 'screenshot' })))]);
    assert.equal(r.code, 1);
    assert.match(r.json.error, /at most 10/);
    const n = dev.requests.length;
    const raw = await postJSON(`${svc.agentURL}/v1/execute`, { action: 'computer.batch', params: { actions: [{ type: 'rm_rf' }] } }, { 'X-Computer-Remote-Token': svc.token() });
    assert.equal(raw.json.status_code, 400);
    assert.equal(raw.json.body.error, 'invalid_actions');
    assert.equal(dev.requests.length, n);
  });

  test('apps', async () => {
    const r = await cli(svc, ['apps']);
    assert.equal(r.code, 0);
    assert.deepEqual(dev.requests.at(-1).actions, [{ type: 'list_apps' }]);
    assert.equal(dev.requests.at(-1).screenshot_after, false);
    assert.deepEqual(r.json.apps.map((a) => [a.bundle_id, a.granted]), [['com.apple.TextEdit', true], ['com.apple.Terminal', false]]);
  });

  test('device-reported statuses map to status_code + agent guidance (exit 2)', async () => {
    const cases = [
      ['needs_app_grant', 403, /authorized yet/],
      ['denied_by_user', 403, /rejected/],
      ['blocked_by_policy', 403, /blocked by local policy/],
      ['paused', 423, /paused/],
      ['error', 500, /fresh screenshot/],
    ];
    for (const [status, code, guidance] of cases) {
      dev.respond = (req) => ({ status, executed: 0, error: { code: 'x', message: `sim ${status}` }, frontmost_app: 'com.apple.finder' });
      const r = await cli(svc, ['act', '[{"type":"click","x":1,"y":2}]', '--allow-foreground']);
      assert.equal(r.code, 2, status);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.status, status);
      assert.equal(r.json.status_code, code);
      assert.deepEqual(r.json.error, { code: 'x', message: `sim ${status}` });
      assert.match(r.json.agent_instruction, guidance);
    }
    dev.respond = null;
  });

  test('session.event kill_switch ends the agent session (next call gets a new session_id)', async () => {
    const before = dev.requests.at(-1).session_id;
    dev.send('session.event', { session_id: before, event: 'kill_switch' });
    await sleep(100);
    await cli(svc, ['screenshot']);
    assert.notEqual(dev.requests.at(-1).session_id, before);
  });

  test('agent lane rejects proxied requests, missing token, and is not on the device lane', async () => {
    const tok = { 'X-Computer-Remote-Token': svc.token() };
    let r = await fetch(`${svc.agentURL}/v1/devices`, { headers: { ...tok, 'X-Forwarded-For': '1.2.3.4' } });
    assert.equal(r.status, 403);
    r = await fetch(`${svc.agentURL}/v1/devices`, { headers: { ...tok, Forwarded: 'for=1.2.3.4' } });
    assert.equal(r.status, 403);
    r = await fetch(`${svc.agentURL}/v1/devices`);
    assert.equal(r.status, 401);
    r = await fetch(`${svc.agentURL}/v1/devices`, { headers: tok });
    assert.equal(r.status, 200);
    // Through the public path nothing but /device/v1/* exists.
    for (const p of ['/v1/devices', '/v1/pair-code', '/v1/execute', '/']) {
      r = await fetch(`${proxy.baseURL}${p}`, { method: 'POST', headers: tok, body: '{}' });
      assert.equal(r.status, 404, p);
    }
  });

  test('auth failures close 4401: bad signature, unknown device, foreign key', async () => {
    const bad = new SimDevice({ baseURL: svc.deviceURL });
    bad.privateKey = dev.privateKey; bad.publicKey = dev.publicKey; bad.deviceId = dev.deviceId;
    let r = await bad.connect({ tamper: true });
    assert.equal(r.closeCode, 4401);
    r = await new SimDevice({ baseURL: svc.deviceURL }).connect({ deviceId: '00000000-0000-0000-0000-000000000000' });
    assert.equal(r.closeCode, 4401);
    // Another key cannot impersonate the paired device.
    r = await new SimDevice({ baseURL: svc.deviceURL }).connect({ deviceId: dev.deviceId });
    assert.equal(r.closeCode, 4401);
    // The real device was not disturbed.
    assert.equal((await cli(svc, ['devices'])).json.devices[0].online, true);
  });

  test('a second connection of the same device replaces the first (4000)', async () => {
    const second = new SimDevice({ baseURL: svc.deviceURL });
    second.privateKey = dev.privateKey; second.publicKey = dev.publicKey; second.deviceId = dev.deviceId;
    const r = await second.connect();
    assert.ok(r.authOK);
    assert.equal((await dev.closed).code, 4000);
    const shot = await cli(svc, ['screenshot']);
    assert.equal(shot.json.ok, true);
    assert.equal(second.requests.length, 1);
    dev = second;
  });

  test('heartbeat timeout closes 4408 when the device goes silent', async () => {
    dev.autoPong = false;
    const c = await dev.closed;
    assert.equal(c.code, 4408);
    const ls = await cli(svc, ['devices']);
    assert.equal(ls.json.devices[0].online, false);
    assert.ok(ls.json.devices[0].last_seen_at);
    const off = await cli(svc, ['screenshot']);
    assert.equal(off.code, 2);
    assert.equal(off.json.status, 'device_offline');
    assert.equal(off.json.status_code, 503);
    assert.match(off.json.agent_instruction, /offline/);
  });

  test('raw r||s signatures and raw-point public keys are accepted (cws-connect parity)', async () => {
    const pc = await cli(svc, ['pair-code']);
    const raw = new SimDevice({ baseURL: proxy.baseURL, rawSig: true, rawKey: true });
    assert.equal((await raw.pair(pc.json.code, 'Raw Mac')).status, 200);
    const r = await raw.connect();
    assert.ok(r.authOK);
    // Two devices now: the CLI must ask which one only if >1 online... one online -> picks it.
    assert.equal((await cli(svc, ['screenshot'])).json.device_id, raw.deviceId);
    // Device-initiated unpair (signed) closes nothing else and forgets it.
    const u = await raw.unpair();
    assert.equal(u.status, 200);
    assert.equal((await raw.closed).code, 4001);
    const forged = await new SimDevice({ baseURL: svc.deviceURL }).pair('AAAAAAAA');
    assert.equal(forged.status, 400);
  });

  test('CLI unpair removes the device and kicks its socket with 4001', async () => {
    const r = await dev.connect();
    assert.ok(r.authOK);
    const u = await cli(svc, ['unpair', dev.deviceId]);
    assert.equal(u.code, 0, u.stderr);
    assert.equal((await dev.closed).code, 4001);
    assert.deepEqual((await cli(svc, ['devices'])).json.devices, []);
    const again = await dev.connect();
    assert.equal(again.closeCode, 4401);
    const none = await cli(svc, ['screenshot']);
    assert.equal(none.code, 1);
    assert.equal(none.json.code, 'no_device');
  });
});

describe('pairing limits', () => {
  test('codes expire after the TTL and bad codes are rate limited', async () => {
    const svc = await startService({ COMPUTER_REMOTE_PAIRING_TTL_MS: '300', COMPUTER_REMOTE_PAIR_FAIL_PER_IP: '3' });
    try {
      const pc = await cli(svc, ['pair-code']);
      await sleep(400);
      const late = await new SimDevice({ baseURL: svc.deviceURL }).pair(pc.json.code);
      assert.deepEqual([late.status, late.json.error], [400, 'invalid_code']);
      for (let i = 0; i < 2; i++) assert.equal((await new SimDevice({ baseURL: svc.deviceURL }).pair('BBBBBBBB')).status, 400);
      const fresh = await cli(svc, ['pair-code']);
      const limited = await new SimDevice({ baseURL: svc.deviceURL }).pair(fresh.json.code);
      assert.deepEqual([limited.status, limited.json.error], [429, 'rate_limited']);
    } finally {
      await svc.stop();
      fs.rmSync(svc.dir, { recursive: true, force: true });
    }
  });

  test('call timeout: a device that never answers yields device_timeout (504)', async () => {
    const svc = await startService({ COMPUTER_REMOTE_CALL_TIMEOUT_MS: '500' });
    try {
      const pc = await cli(svc, ['pair-code']);
      const dev = new SimDevice({ baseURL: svc.deviceURL });
      await dev.pair(pc.json.code);
      const ok = await dev.connect();
      assert.equal(ok.authOK.policy.call_timeout_s, 1);
      dev.respond = () => null;
      const r = await cli(svc, ['screenshot']);
      assert.equal(r.code, 2);
      assert.deepEqual([r.json.status, r.json.status_code], ['device_timeout', 504]);
      assert.equal(r.json.execution.delivery_state, 'unknown');
      assert.equal(r.json.execution.events_posted, null);
      assert.equal(r.json.automatic_replay_allowed, false);
      assert.equal(r.json.requires_observation, true);
      assert.equal(r.json.client_state, undefined);
      assert.equal(dev.requests.length, 1);
      dev.close();
    } finally {
      await svc.stop();
      fs.rmSync(svc.dir, { recursive: true, force: true });
    }
  });
});
