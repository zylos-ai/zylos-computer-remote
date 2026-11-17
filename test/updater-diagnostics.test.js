import test from 'node:test';
import assert from 'node:assert/strict';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { safeUpdaterDiagnostics, validateDiagnosticsQuery, createUpdaterDiagnostics } from '../src/lib/updater-diagnostics.js';
import { startService, cli, SimDevice, sleep } from './helpers.js';

const pause = { epoch: 'diagnostics-test', generation: 0, reason: null, emergency_stop: false };
const fixture = () => ({ schema_version: 1, scope: 'updater', sampled_at: '2026-01-01T00:00:00.000Z',
  client: { version: '0.1.8', build: { id: '20260101.000000Z', commit: 'a'.repeat(40) }, platform: 'darwin', arch: 'arm64' },
  updater: { initialized: true, enabled: false, reason: 'not_developer_id_signed', feed_configured: true,
    signature: { checked: true, valid: false, developer_id: false, team_id: null,
      verification: { status: 'failed', duration_ms: 123 }, inspection: { status: 'not_checked', duration_ms: null } }, location: 'applications',
    check: { status: 'unsupported', checked_at: null, error_code: null, latest: null, available: null },
    operation: { state: 'idle', error_code: null } }, retention: 'current_process',
  recent_events: [{ at: '2026-01-01T00:00:00.000Z', event: 'unavailable', code: 'not_developer_id_signed' }] });

test('updater snapshot is reconstructed from allowlisted fields, never console/errors/paths', () => {
  const raw = fixture();
  assert.deepEqual(safeUpdaterDiagnostics(raw), raw);
  const secret = '/Users/private-owner/API_KEY=super-secret';
  raw.extra = secret; raw.client.build.path = secret; raw.updater.signature.stderr = secret;
  raw.updater.feed_url = secret; raw.updater.check.message = secret; raw.updater.operation.stack = secret;
  raw.recent_events = Array.from({ length: 30 }, () => ({ at: raw.sampled_at, event: 'check_failed', code: secret, message: secret }));
  const result = safeUpdaterDiagnostics(raw);
  assert.equal(result.recent_events.length, 20);
  assert.equal(result.recent_events[0].code, null);
  assert.equal(JSON.stringify(result).includes(secret), false);
  for (const corrupt of [{ ...raw, schema_version: 2 }, { ...raw, scope: 'files' }, { ...raw, sampled_at: secret }, { ...raw, retention: 'forever' }]) {
    assert.equal(safeUpdaterDiagnostics(corrupt), null);
  }
  const signature = raw.updater.signature;
  signature.verification = { status: 'timed_out', duration_ms: 15012.4, stderr: secret };
  signature.inspection = { status: secret, duration_ms: 120001, path: secret };
  raw.recent_events = [{ at: raw.sampled_at, event: 'signature_verification', code: 'signature_timed_out', message: secret },
    { at: raw.sampled_at, event: 'signature_inspection', code: 'signature_unavailable', stack: secret }];
  const phases = safeUpdaterDiagnostics(raw);
  assert.deepEqual(phases.updater.signature.verification, { status: 'timed_out', duration_ms: 15012 });
  assert.deepEqual(phases.updater.signature.inspection, { status: 'not_checked', duration_ms: null });
  assert.deepEqual(phases.recent_events.map(event => event.code), ['signature_timed_out', 'signature_unavailable']);
  raw.recent_events = [{ at: raw.sampled_at, event: 'local_check_requested', code: null },
    { at: raw.sampled_at, event: 'check_unavailable', code: 'updater_unavailable' },
    { at: raw.sampled_at, event: 'startup_check_requested', code: null }];
  assert.deepEqual(safeUpdaterDiagnostics(raw).recent_events, raw.recent_events);
  raw.retention = 'bounded_history';raw.log_storage = { status: 'ready', path: secret, record_limit: 9999 };
  raw.recent_events = [{ at: raw.sampled_at, process_started_at: raw.sampled_at, event: 'signature_verification',
    code: 'signature_timed_out', duration_ms: 15012 }];
  const persisted = safeUpdaterDiagnostics(raw);
  assert.deepEqual(persisted.log_storage, { status: 'ready', record_limit: 256, byte_limit: 262144 });
  assert.deepEqual(persisted.recent_events, raw.recent_events);
  assert.equal(JSON.stringify(persisted).includes(secret), false);
  assert.equal(JSON.stringify(phases).includes(secret), false);
  delete signature.verification; delete signature.inspection;
  assert.deepEqual(safeUpdaterDiagnostics(raw).updater.signature.verification, { status: 'not_checked', duration_ms: null });
});

test('diagnostics query accepts only one optional bounded device selection', () => {
  assert.deepEqual(validateDiagnosticsQuery(new URLSearchParams()), { device: undefined });
  assert.deepEqual(validateDiagnosticsQuery(new URLSearchParams('device=owned-device')), { device: 'owned-device' });
  for (const q of ['scope=files', 'device=a&device=b', 'device=', 'device=/secret', 'device=' + 'a'.repeat(129)]) {
    assert.throws(() => validateDiagnosticsQuery(new URLSearchParams(q)), { code: 'invalid_diagnostics_query' });
  }
});

test('snapshot admission binds pause and current connection, isolates concurrent reads, and never creates action sessions', async () => {
  let conn = { capabilities: ['updater_diagnostics_v1'], pause, state: 'running' };
  let finish; const sent = [];
  const hub = { live: () => conn, dispatch: async (...args) => { sent.push(args); return new Promise(resolve => { finish = resolve; }); },
    session: () => assert.fail('diagnostics must not create or refresh an action session') };
  const read = createUpdaterDiagnostics({ resolveDevice: () => ({ device_id: 'owned' }), hub });
  const first = read({});
  assert.equal((await read({})).body.error.code, 'diagnostics_busy');
  assert.equal(sent[0][2], 'diagnostics.request');
  assert.deepEqual(sent[0][1].principal, { authenticated: true, kind: 'local_agent' });
  assert.equal(sent[0][1].session_id, undefined);
  finish({ result: { status: 'ok', diagnostics: fixture() } });
  assert.equal((await first).status_code, 200, 'cached reads can coexist with a running task');
  const replaced = read({}); conn = { ...conn }; finish({ result: { status: 'ok', diagnostics: fixture() } });
  assert.equal((await replaced).body.error.code, 'diagnostics_connection_changed');
  const paused = read({}); conn.pause = { ...pause, generation: 1, reason: 'user_pause' };
  finish({ result: { status: 'ok', diagnostics: fixture() } });
  assert.equal((await paused).body.error.code, 'diagnostics_connection_changed');
  const count = sent.length;
  assert.equal((await read({})).body.error.code, 'client_not_ready');
  conn.pause = undefined;
  assert.equal((await read({})).body.error.code, 'client_not_ready');
  conn.pause = { reason: null, emergency_stop: false };
  assert.equal((await read({})).body.error.code, 'client_not_ready', 'partial pause metadata is not admission');
  conn.pause = pause; conn.capabilities = [];
  assert.equal((await read({})).status_code, 426);
  conn = null;
  assert.equal((await read({})).status_code, 503);
  assert.equal(sent.length, count);
});

test('hub rechecks current diagnostics capability and correlates result lane and connection', async () => {
  const hub = new Hub({ callTimeoutMs: 500 }, { info() {} });
  const frames = [];
  const socket = { readyState: 1, send: data => frames.push(JSON.parse(data)), close() {}, terminate() {} };
  const conn = new DeviceConn(socket, 'owned'); conn.capabilities = ['updater_diagnostics_v1']; hub.register(conn);
  const pending = hub.dispatch('owned', { call_id: 'read' }, 'diagnostics.request');
  assert.equal(hub.deliver(conn, { call_id: 'read', status: 'ok' }), false);
  assert.equal(hub.deliver(conn, { call_id: 'read', status: 'ok' }, 'file.result'), false);
  assert.equal(hub.deliver(conn, { call_id: 'read', status: 'ok' }, 'diagnostics.result'), true);
  assert.equal((await pending).result.status, 'ok');
  const replacement = new DeviceConn(socket, 'owned'); hub.register(replacement);
  assert.equal((await hub.dispatch('owned', { call_id: 'later' }, 'diagnostics.request')).error, 'capability_unavailable');
  assert.equal(frames.length, 1);
});

test('invalid client diagnostics, refusal details and transport failures never leak or retry', async () => {
  const conn = { capabilities: ['updater_diagnostics_v1'], pause, state: 'idle' };
  let response, calls = 0;
  const read = createUpdaterDiagnostics({ resolveDevice: () => ({ device_id: 'owned' }),
    hub: { live: () => conn, dispatch: async () => { calls++; return response; } } });
  response = { result: { status: 'ok', diagnostics: { ...fixture(), schema_version: 99, raw: 'PRIVATE' } } };
  assert.equal((await read({})).body.error.code, 'invalid_diagnostics_result');
  response = { result: { status: 'error', error: { code: '/secret/path', message: 'PRIVATE', stack: 'PRIVATE' } } };
  const refused = await read({});
  assert.equal(refused.body.error.code, 'diagnostics_unavailable');
  assert.equal(JSON.stringify(refused).includes('PRIVATE'), false);
  response = { error: 'device_timeout', dispatch_state: 'sent' };
  const timeout = await read({});
  assert.equal(timeout.status_code, 504); assert.equal(timeout.body.error.code, 'device_timeout');
  assert.equal(calls, 3, 'exactly one dispatch per explicit query, no hidden retry');
  response = { result: { status: 'ok', diagnostics: fixture() } };
  assert.equal((await read({})).status_code, 200, 'pending slot released after failures');
});

test('real gateway and CLI expose only cached updater snapshot with authentication and no UI/action requests', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  const requests = []; const auth = { 'X-Computer-Remote-Token': svc.token() };
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect({ capabilities: ['updater_diagnostics_v1'] });
    dev.send('status', { state: 'idle', pause });
    dev.ws.on('message', raw => {
      const request = JSON.parse(raw); if (request.type !== 'diagnostics.request') return;
      requests.push(request);
      const diagnostics = fixture(); diagnostics.raw_log = 'SENSITIVE-CONSOLE-TEXT';
      dev.send('diagnostics.result', { call_id: request.call_id, status: 'ok', diagnostics });
    });
    await sleep(30);
    assert.equal((await fetch(`${svc.agentURL}/v1/diagnostics`)).status, 401);
    assert.equal((await fetch(`${svc.agentURL}/v1/diagnostics`, { headers: { ...auth, 'X-Forwarded-For': '127.0.0.1' } })).status, 403);
    assert.equal((await fetch(`${svc.agentURL}/v1/diagnostics?scope=raw`, { headers: auth })).status, 400);
    const result = await cli(svc, ['diagnostics', '--device', dev.deviceId]);
    assert.equal(result.code, 0, result.stderr); assert.equal(result.json.ok, true);
    assert.deepEqual(result.json.diagnostics, fixture());
    assert.equal(result.stdout.includes('SENSITIVE-CONSOLE-TEXT'), false);
    assert.equal(dev.requests.length, 0, 'no action dispatch, screenshot, focus or input');
    assert.equal(requests.length, 1); assert.equal(requests[0].scope, 'updater');
    dev.send('status', { state: 'paused', pause: { ...pause, generation: 1, reason: 'user_pause' } }); await sleep(30);
    const blocked = await cli(svc, ['diagnostics']);
    assert.equal(blocked.code, 2); assert.equal(blocked.json.error.code, 'client_not_ready');
    assert.equal(requests.length, 1, 'paused request not dispatched');
    assert.equal((await cli(svc, ['diagnostics', '--app', 'example.app'])).code, 1);
  } finally { dev.close(); await svc.stop(); }
});
