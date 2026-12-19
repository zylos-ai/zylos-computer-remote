import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GrantWatchRegistry, createC4GrantNotifier, APP_AUTHORIZATION_EVENTS } from '../src/lib/app-authorization-events.js';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { startService, postJSON, SimDevice } from './helpers.js';
const tick = () => new Promise(r => setImmediate(r));
function fixture({ ttlMs = 100, max = 64, notify } = {}) {
  let now = 0; const received = [];
  const conn = { deviceId: 'device', capabilities: [APP_AUTHORIZATION_EVENTS], state: 'idle', authorization: { revision: 1 }, pause: { epoch: 'epoch', generation: 0, emergency_stop: false, reason: null } };
  const hub = { live: () => conn, sessions: new Map([['device', { id: 'session' }]]) };
  const registry = new GrantWatchRegistry({ hub, notifier: { available: true, notify: notify || (async e => { received.push(e); return { status: 'queued' }; }) }, now: () => now, ttlMs, max });
  const req = { call_id: 'call', session_id: 'session' }; const w = registry.begin(conn, req);
  const result = { status: 'needs_app_grant', error: { code: 'app_not_granted', details: { app_grant: { bundle_id: 'app.fixture' } } }, app_authorization_watch: { id: w.id, bundle_id: 'app.fixture' } };
  const event = { watch_id: w.id, event_id: 'event', session_id: 'session', call_id: 'call', bundle_id: 'app.fixture', outcome: 'allowed', authorization_revision: 2, pause: { epoch: 'epoch', generation: 0 }, automatic_replay_allowed: false };
  return { registry, hub, conn, w, req, result, event, received, expire: () => { now = 101; } };
}
test('before/after result races notify once, forged correlation never queues', async () => {
  for (const before of [true, false]) {
    const x = fixture(); x.conn.authorization.revision = 2;
    if (!before) x.registry.result(x.w, x.result);
    assert.equal(x.registry.event(x.conn, { ...x.event, call_id: 'forged' }), false);
    assert.equal(x.registry.event(x.conn, { ...x.event, session_id: 'forged' }), false);
    assert.equal(x.registry.event(x.conn, x.event), true);
    if (before) x.registry.result(x.w, x.result);
    assert.equal(x.registry.event(x.conn, x.event), false); await tick();
    assert.equal(x.received.length, 1); assert.equal(x.registry.snapshot().outcomes[0].status, 'queued');
    assert.equal(JSON.stringify(x.received).includes('app.fixture'), false);
  }
});
test('unproved result, revision drift, revoke, pause, session end, disconnect and expiry invalidate', async () => {
  for (const invalidate of [x => { x.result.status = 'ok'; }, x => { x.conn.authorization.revision = 3; }, x => { x.conn.state = 'paused'; }, x => { x.conn.pause.generation++; }, x => x.hub.sessions.clear(), x => { x.hub.live = () => ({}); }, x => x.expire()]) {
    const x = fixture(); x.conn.authorization.revision = 2;
    x.registry.event(x.conn, x.event); invalidate(x); x.registry.result(x.w, x.result); await tick();
    assert.equal(x.received.length, 0);
  }
});
test('bounds, missing capability/control, failed adapter and cancellation before async enqueue', async () => {
  const x = fixture({ max: 1, notify: async () => { throw new Error('failed'); } });
  x.registry.result(x.w, x.result); x.conn.authorization.revision = 2; x.registry.event(x.conn, x.event); await tick();
  assert.equal(x.registry.snapshot().outcomes[0].status, 'failed');
  x.conn.pause = {}; assert.equal(x.registry.begin(x.conn, x.req), null);
  const y = fixture(); y.registry.result(y.w, y.result); y.conn.authorization.revision = 2;
  y.registry.event(y.conn, y.event); y.conn.state = 'paused'; await tick();
  assert.equal(y.received.length, 0); assert.equal(y.registry.snapshot().outcomes[0].status, 'cancelled');
});
test('adapter never invokes unsupported target and uses bounded execFile, truthful queue proof', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-adapter-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'c4.js');
  fs.writeFileSync(script, '');
  let calls = 0;
  const run = (exe, args, opts, callback) => { calls++; assert.equal(exe, process.execPath); assert.equal(args[0], script); assert.equal(opts.timeout, 5000); assert.ok(args.includes('--no-ack-suffix')); assert.ok(!args.includes('--group')); callback(null, 'OK: enqueued control 42\n'); };
  assert.equal((await createC4GrantNotifier({ script, run }).notify({})).status, 'unavailable'); assert.equal(calls, 0);
  for (const invalid of [path.join(dir, 'missing'), dir]) {
    const adapter = createC4GrantNotifier({ script: invalid, singleOrigin: true, run });
    assert.equal(adapter.available, false);
    assert.equal((await adapter.notify({})).status, 'unavailable');
  }
  assert.equal(calls, 0);
  assert.equal((await createC4GrantNotifier({ script, singleOrigin: true, run }).notify({ outcome: 'allowed' })).status, 'queued');
  assert.equal((await createC4GrantNotifier({ script, singleOrigin: true, run: (a,b,c,cb) => cb(null, 'not queued') }).notify({})).status, 'failed');
});
test('real gateway WS correlation invokes isolated C4 executable once with safe payload', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-c4-fixture-'));
  const script = path.join(dir, 'fake-c4.cjs'); const output = path.join(dir, 'events.jsonl');
  fs.writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2))+'\\n'); console.log('OK: enqueued control 1');`);
  const svc = await startService({ COMPUTER_REMOTE_C4_CONTROL_SCRIPT: script, COMPUTER_REMOTE_C4_SINGLE_ORIGIN: 'true' }); t.after(() => svc.stop());
  const headers = { 'X-Computer-Remote-Token': svc.token() };
  const pair = await postJSON(svc.agentURL + '/v1/pair-code', {}, headers);
  const sim = new SimDevice({ baseURL: svc.deviceURL }); t.after(() => sim.close());
  await sim.pair(pair.json.code); await sim.connect({ capabilities: [APP_AUTHORIZATION_EVENTS, 'background_preferred_policy_v1'] });
  sim.send('status', { state: 'idle', pause: { epoch: 'epoch', generation: 0, emergency_stop: false, reason: null }, authorization: { revision: 1 } });
  await new Promise(r => setTimeout(r, 15));
  sim.respond = req => {
    sim.send('status', { state: 'idle', pause: { epoch: 'epoch', generation: 0, emergency_stop: false, reason: null }, authorization: { revision: 2 } });
    const event = { event: 'app_authorization_outcome', session_id: req.session_id, call_id: req.call_id, watch_id: req.authorization_watch_id, event_id: 'event', bundle_id: 'app.fixture', outcome: 'allowed', authorization_revision: 2, pause: { epoch: 'epoch', generation: 0 }, automatic_replay_allowed: false };
    sim.send('session.event', event); sim.send('session.event', event);
    return { status: 'needs_app_grant', executed: 0, error: { code: 'app_not_granted', details: { app_grant: { bundle_id: 'app.fixture' } } }, app_authorization_watch: { id: req.authorization_watch_id, bundle_id: 'app.fixture' } };
  };
  const response = await postJSON(svc.agentURL + '/v1/execute', { action: 'computer.batch', params: { actions: [{ type: 'list_apps' }], screenshot_after: false } }, headers);
  assert.equal(response.status, 200);
  let state;
  for (let n=0; n<50; n++) { state = await (await fetch(svc.agentURL + '/v1/authorization-events', { headers })).json(); if (state.outcomes[0]?.status === 'queued') break; await new Promise(r => setTimeout(r, 10)); }
  assert.equal(state.outcomes[0]?.status, 'queued', JSON.stringify({response, state, requests: sim.requests, logs: svc.logs()})); assert.equal(sim.requests.length, 1);
  const rows = fs.readFileSync(output, 'utf8').trim().split('\n'); assert.equal(rows.length, 1);
  assert.equal(rows[0].includes('app.fixture'), false); assert.equal(rows[0].includes('automatic_replay_allowed'), true);
  // A later stale status may not rewind revision after a revoke/change.
  sim.respond = req => {
    const control = { epoch: 'epoch', generation: 0, emergency_stop: false, reason: null };
    sim.send('status', { state: 'idle', pause: control, authorization: { revision: 4 } });
    sim.send('status', { state: 'idle', pause: control, authorization: { revision: 3 } });
    sim.send('session.event', { event: 'app_authorization_outcome', session_id: req.session_id,
      call_id: req.call_id, watch_id: req.authorization_watch_id, event_id: 'stale-event',
      bundle_id: 'app.fixture', outcome: 'allowed', authorization_revision: 3,
      pause: control, automatic_replay_allowed: false });
    return { status: 'needs_app_grant', executed: 0, error: { code: 'app_not_granted', details: { app_grant: { bundle_id: 'app.fixture' } } }, app_authorization_watch: { id: req.authorization_watch_id, bundle_id: 'app.fixture' } };
  };
  await postJSON(svc.agentURL + '/v1/execute', { action: 'computer.batch', params: { actions: [{ type: 'list_apps' }], screenshot_after: false } }, headers);
  // WebSocket results follow the two status frames and stale event. A
  // consumed watch records queueing before spawning the C4 executable, so
  // query the registry as evidence independent of child-process scheduling.
  const afterStale = await fetch(svc.agentURL + '/v1/authorization-events', { headers }).then(r => r.json());
  assert.equal(afterStale.outcomes.length, 1);
  assert.equal(afterStale.outcomes[0].status, 'queued');
  assert.equal(fs.readFileSync(output, 'utf8').trim().split('\n').length, 1);

});

test('revoke before enqueue microtask and conflicting paused flag cancel notification', async () => {
  for (const invalidate of [x => { x.conn.authorization.revision++; }, x => { x.conn.pause.paused = true; }]) {
    const x = fixture(); x.registry.result(x.w, x.result); x.conn.authorization.revision = 2;
    x.registry.event(x.conn, x.event); invalidate(x); await tick();
    assert.equal(x.received.length, 0); assert.equal(x.registry.snapshot().outcomes[0].status, 'cancelled');
  }
});
test('buffer strips extra payload and count/TTL bounds watches', () => {
  const x = fixture({ max: 1 }); x.conn.authorization.revision = 2;
  x.registry.event(x.conn, { ...x.event, extra: 'private content', pause: { ...x.event.pause, extra: 'private' } });
  assert.equal(JSON.stringify(x.w.event).includes('private'), false);
  x.registry.begin(x.conn, { call_id: 'second', session_id: 'session' });
  assert.equal(x.registry.watches.size, 1); assert.equal(x.registry.watches.has(x.w.id), false);
  x.expire(); x.registry.prune(); assert.equal(x.registry.watches.size, 0);
});

test('default configuration does not advertise grant notifications or issue watches', async t => {
  const svc = await startService({ COMPUTER_REMOTE_C4_CONTROL_SCRIPT: undefined, COMPUTER_REMOTE_C4_SINGLE_ORIGIN: undefined });
  const sim = new SimDevice({ baseURL: svc.deviceURL });
  t.after(async () => { sim.close(); await svc.stop(); fs.rmSync(svc.dir, { recursive: true, force: true }); });
  const headers = { 'X-Computer-Remote-Token': svc.token() };
  const pair = await postJSON(svc.agentURL + '/v1/pair-code', {}, headers);
  await sim.pair(pair.json.code);
  const { authOK } = await sim.connect({ capabilities: [APP_AUTHORIZATION_EVENTS, 'background_preferred_policy_v1'] });
  assert.equal(authOK.capabilities.app_authorization_events_v1, false);
  sim.send('status', { state: 'idle', pause: { epoch: 'epoch', generation: 0, emergency_stop: false, reason: null }, authorization: { revision: 1 } });
  const response = await postJSON(svc.agentURL + '/v1/execute', { action: 'computer.batch', params: { actions: [{ type: 'list_apps' }], screenshot_after: false } }, headers);
  assert.equal(response.status, 200);
  assert.equal(sim.requests.length, 1);
  assert.equal(Object.hasOwn(sim.requests[0], 'authorization_watch_id'), false);
  const snapshot = await fetch(svc.agentURL + '/v1/authorization-events', { headers }).then(r => r.json());
  assert.deepEqual(snapshot, { available: false, target: null, pending: 0, outcomes: [] });
});

test('disabled notification bypasses watcher begin and result during ordinary action dispatch', async () => {
  const sent = [];
  const hub = new Hub({ callTimeoutMs: 100 }, { info() {} });
  const conn = new DeviceConn({ readyState: 1, send: wire => sent.push(JSON.parse(wire)) }, 'fixture');
  conn.capabilities = ['background_preferred_policy_v1', APP_AUTHORIZATION_EVENTS];
  hub.register(conn);
  let watcherCalls = 0;
  hub.grantEvents.begin = () => { watcherCalls++; return null; };
  hub.grantEvents.result = () => { watcherCalls++; };
  const dispatched = hub.dispatch('fixture', { call_id: 'call', session_id: 'session',
    actions: [{ type: 'list_apps' }], interaction_policy: 'background_preferred' });
  assert.equal(sent.length, 1);
  assert.equal(Object.hasOwn(sent[0], 'authorization_watch_id'), false);
  hub.deliver(conn, { call_id: 'call', status: 'ok', executed: 1 });
  assert.equal((await dispatched).result.status, 'ok');
  assert.equal(watcherCalls, 0);
});
