import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { DeviceStore } from '../src/lib/store.js';
import { WorkspaceEnrollment } from '../src/lib/workspace-enrollment.js';
import { postJSON, SimDevice, startService } from './helpers.js';

const api = '/v1/workspace-enrollment';

function requestFor(device) {
  return {
    connection_id: crypto.randomUUID(),
    request_id: crypto.randomUUID(),
    public_key: device.publicKeyB64(),
    device_name: 'Workspace test Mac',
  };
}

function redemption(device, request, ticket) {
  const proof = device.sign([
    'openmax-desktop-enrollment-v1', request.connection_id, request.request_id, ticket, request.public_key,
  ].join('\n'));
  return { ...request, ticket, proof };
}

test('Workspace grant enrolls exactly one device and revokes its live session', async (t) => {
  const service = await startService({ COMPUTER_REMOTE_AGENT_NAME: 'Manual Agent' });
  t.after(async () => {
    await service.stop();
    fs.rmSync(service.dir, { recursive: true, force: true });
  });
  const headers = { 'X-Computer-Remote-Token': service.token() };
  const device = new SimDevice({ baseURL: service.deviceURL });
  const foreign = new SimDevice({ baseURL: service.deviceURL });
  const request = requestFor(device);
  const query = new URLSearchParams({ connection_id: request.connection_id, request_id: request.request_id });
  const status = async () => (await fetch(service.agentURL + api + '?' + query, { headers })).json();

  assert.equal((await postJSON(service.agentURL + api, request)).status, 401);
  assert.equal((await postJSON(service.deviceURL + api, request, headers)).status, 404);
  const issued = await postJSON(service.agentURL + api, request, headers);
  assert.equal(issued.status, 200);
  assert.deepEqual(await postJSON(service.agentURL + api, request, headers), issued);
  assert.equal((await status()).state, 'pending');

  const ticket = issued.json.ticket;
  const exchange = service.deviceURL + '/device/v1/workspace-pair';
  assert.equal((await postJSON(exchange, redemption(foreign, request, ticket))).status, 401);
  const otherKey = { ...request, public_key: foreign.publicKeyB64() };
  assert.equal((await postJSON(exchange, redemption(foreign, otherKey, ticket))).status, 401);
  assert.equal((await postJSON(exchange, redemption(device, { ...request, request_id: crypto.randomUUID() }, ticket))).status, 401);
  assert.equal((await postJSON(exchange + '/receipt', redemption(device, request, ticket))).status, 401);
  const accepted = await postJSON(exchange, redemption(device, request, ticket));
  assert.equal(accepted.status, 200);
  assert.equal(Object.hasOwn(accepted.json, 'agent_name'), false);
  device.deviceId = accepted.json.device_id;
  assert.equal((await postJSON(exchange, redemption(device, request, ticket))).status, 401);
  assert.deepEqual(await postJSON(exchange + '/receipt', redemption(device, request, ticket)), accepted);
  assert.equal((await postJSON(exchange + '/receipt', redemption(foreign, request, ticket))).status, 401);
  assert.deepEqual(await status(), { state: 'paired', device_id: device.deviceId, online: false });
  const { authOK } = await device.connect();
  assert.ok(authOK);
  assert.equal(Object.hasOwn(authOK, 'agent_name'), false);
  assert.deepEqual(await status(), { state: 'paired', device_id: device.deviceId, online: true });

  const revoke = { connection_id: request.connection_id, request_id: crypto.randomUUID() };
  assert.deepEqual(await postJSON(service.agentURL + api + '/revoke', revoke, headers), { status: 200, json: { revoked: true } });
  assert.equal((await device.closed).code, 4001);
  assert.deepEqual(await status(), { state: 'revoked', online: false });
  assert.equal((await postJSON(exchange + '/receipt', redemption(device, request, ticket))).status, 401);
  assert.equal((await device.connect()).closeCode, 4401);
  assert.equal((await postJSON(service.agentURL + api, request, headers)).status, 410);
  const saved = fs.readFileSync(path.join(service.dir, 'devices.json'), 'utf8');
  assert.ok(!saved.includes(ticket) && !service.logs().includes(ticket));
});

test('authenticated wait-online wakes for the exact signed WebSocket handshake and for revocation', async (t) => {
  const service = await startService();
  t.after(async () => {
    await service.stop();
    fs.rmSync(service.dir, { recursive: true, force: true });
  });
  const headers = { 'X-Computer-Remote-Token': service.token() };
  const device = new SimDevice({ baseURL: service.deviceURL });
  const foreign = new SimDevice({ baseURL: service.deviceURL });
  function waitPath({ connection_id, request_id }) {
    return api + '/wait-online?' + new URLSearchParams({ connection_id, request_id });
  }
  const wait = request => fetch(service.agentURL + waitPath(request), { headers, signal: AbortSignal.timeout(5000) });
  const request = requestFor(device);
  const unknown = await wait(request);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error, 'enrollment_not_found');
  assert.equal((await fetch(service.agentURL + waitPath(request))).status, 401);
  assert.equal((await fetch(service.deviceURL + waitPath(request), { headers })).status, 404);
  const { json: { ticket } } = await postJSON(service.agentURL + api, request, headers);
  assert.equal((await wait({ ...request, request_id: crypto.randomUUID() })).status, 409);

  const online = wait(request).then(r => r.json());
  const exchange = service.deviceURL + '/device/v1/workspace-pair';
  const redeemed = await postJSON(exchange, redemption(device, request, ticket));
  assert.equal(redeemed.status, 200);
  device.deviceId = redeemed.json.device_id;
  assert.equal((await foreign.connect({ deviceId: device.deviceId })).closeCode, 4401);
  assert.equal(await Promise.race([online, delay(25, 'still waiting')]), 'still waiting');
  assert.ok((await device.connect()).authOK);
  const ready = { state: 'paired', device_id: device.deviceId, online: true };
  assert.deepEqual(await online, ready);
  assert.deepEqual(await (await wait(request)).json(), ready);

  device.close();
  await device.closed;
  const statusURL = service.agentURL + api + '?' + new URLSearchParams({
    connection_id: request.connection_id, request_id: request.request_id,
  });
  assert.equal((await (await fetch(statusURL, { headers })).json()).online, false);
  const revoked = wait(request).then(r => r.json());
  await postJSON(service.agentURL + api + '/revoke', { ...request, request_id: crypto.randomUUID() }, headers);
  assert.deepEqual(await revoked, { state: 'revoked', online: false });
});

test('wait-online returns current offline or pending status on timeout and releases aborted waits', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-workspace-enroll-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const enrollment = new WorkspaceEnrollment(new DeviceStore(directory), { live: () => null }, Date.now, 15);
  const mac = new SimDevice({ baseURL: 'http://127.0.0.1' });
  const request = requestFor(mac);
  const { ticket, expires_at } = enrollment.issue(request);
  assert.deepEqual(await enrollment.waitOnline(request), { state: 'pending', online: false, expires_at });
  const { device_id } = enrollment.redeem(redemption(mac, request, ticket));
  assert.deepEqual(await enrollment.waitOnline(request), { state: 'paired', online: false, device_id });

  const controller = new AbortController();
  const awaiting = enrollment.waitOnline(request, controller.signal);
  controller.abort();
  await assert.rejects(awaiting, { name: 'AbortError' });
  assert.equal(enrollment.waiters.size, 0);
});

test('expiry, restart and a revoke before preparation cannot reissue a pending grant', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-workspace-enroll-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const hub = { live: () => null, kick: () => assert.fail('no device should be kicked') };
  let now = Date.now();
  const enrollment = new WorkspaceEnrollment(new DeviceStore(directory), hub, () => now);
  const mac = new SimDevice({ baseURL: 'http://127.0.0.1' });
  const pending = requestFor(mac);
  const { ticket } = enrollment.issue(pending);
  const restarted = new WorkspaceEnrollment(new DeviceStore(directory), hub, () => now);
  assert.throws(() => restarted.issue(pending), { status: 410 });
  assert.throws(() => restarted.redeem(redemption(mac, pending, ticket)), { status: 401 });

  now += 5 * 60_000;
  assert.throws(() => enrollment.redeem(redemption(mac, pending, ticket)), { status: 401 });
  assert.throws(() => enrollment.issue(pending), { status: 410 });

  const discarded = requestFor(mac);
  const second = enrollment.issue(discarded);
  assert.deepEqual(enrollment.discard({ ...discarded, request_id: crypto.randomUUID() }), { discarded: false });
  assert.deepEqual(enrollment.discard(discarded), { discarded: true });
  assert.throws(() => enrollment.redeem(redemption(mac, discarded, second.ticket)), { status: 401 });

  const late = requestFor(mac);
  assert.deepEqual(enrollment.revoke({ ...late, request_id: crypto.randomUUID() }), { revoked: true });
  assert.throws(() => enrollment.issue(late), { status: 410 });
  assert.throws(() => new WorkspaceEnrollment(new DeviceStore(directory), hub).issue(late), { status: 410 });
});

test('maintenance expires receipts and retires old enrollment fences without removing paired devices', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-workspace-enroll-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const hub = { live: () => null, kick: () => assert.fail('no live device should be kicked') };
  const store = new DeviceStore(directory);
  let now = Date.now();
  const enrollment = new WorkspaceEnrollment(store, hub, () => now);
  const mac = new SimDevice({ baseURL: 'http://127.0.0.1' });
  const paired = requestFor(mac);
  const revoked = requestFor(mac);
  const pending = requestFor(mac);
  const legacy = requestFor(mac);
  const { ticket } = enrollment.issue(paired);
  const proof = redemption(mac, paired, ticket);
  const device = enrollment.redeem(proof);
  assert.deepEqual(enrollment.receipt(proof), device);
  enrollment.issue(pending);
  enrollment.revoke(revoked);
  store.setWorkspaceEnrollment(legacy.connection_id, { state: 'revoked', request_id: legacy.request_id });

  now += 5 * 60_000;
  enrollment.prune();
  assert.throws(() => enrollment.receipt(proof), { status: 401 });
  assert.throws(() => enrollment.issue(pending), { status: 410 });
  assert.throws(() => enrollment.issue(revoked), { status: 410 });
  const reloaded = new DeviceStore(directory);
  assert.equal(reloaded.workspaceEnrollment(pending.connection_id).state, 'expired');
  assert.equal(reloaded.workspaceEnrollment(legacy.connection_id).state, 'revoked');

  now += 24 * 60 * 60_000;
  new WorkspaceEnrollment(reloaded, hub, () => now).prune();
  const cleaned = new DeviceStore(directory);
  for (const operation of [pending, revoked, legacy]) {
    assert.equal(cleaned.workspaceEnrollment(operation.connection_id), null);
  }
  assert.equal(cleaned.get(device.device_id).device_id, device.device_id);
  assert.equal(cleaned.workspaceEnrollment(paired.connection_id).state, 'paired');
});
