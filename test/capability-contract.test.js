import test from 'node:test';
import assert from 'node:assert/strict';
import { startService, cli, postJSON, SimDevice } from './helpers.js';
import { Hub, DeviceConn } from '../src/lib/hub.js';
const focus = { type: 'act_window', handle: 'w', observation_id: 'o', action: { type: 'focus_field', x: 3, y: 4 } };
const capabilities = ['window_actions_v1', 'app_window_handles_v1', 'window_observation_v1', 'background_window_focus_field', 'background_preferred_policy_v1'];

test('local gateway refuses entire mixed batch on legacy client, negotiates fresh connection, preserves focus_field', async () => {
  const svc = await startService();
  const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect();
    const request = actions => postJSON(`${svc.agentURL}/v1/execute`, { action: 'computer.batch', params: { actions, interaction_policy: 'background_preferred' } }, { 'X-Computer-Remote-Token': svc.token() });
    const refused = await request([{ type: 'click', x: 1, y: 2 }, focus]);
    assert.equal(refused.json.status_code, 426);
    assert.equal(refused.json.body.executed, 0);
    assert.ok(refused.json.body.error.missing_capabilities.includes('window_actions_v1'));
    assert.equal(dev.requests.length, 0, 'no prefix of rejected batch reaches client');
    assert.equal((await cli(svc, ['capabilities'])).json.gateway_capabilities[0], 'device_capability_enforcement_v1');
    dev.close(); await dev.closed;
    await dev.connect({ capabilities: ['app_window_handles_v1', 'background_preferred_policy_v1'] });
    assert.equal((await request([{ type: 'get_app', bundle_id: 'example.app' }])).json.status_code, 200, 'read-only handles need no window mutation contract beyond preferred policy');
    dev.close(); await dev.closed;
    await dev.connect({ capabilities });
    assert.deepEqual((await cli(svc, ['devices'])).json.devices[0].capabilities, capabilities);
    const accepted = await request([focus]);
    assert.equal(accepted.json.status_code, 200);
    assert.deepEqual(dev.requests.at(-1).actions, [focus]);
    assert.deepEqual(dev.requests.at(-1).required_capabilities, capabilities);
    const before = dev.requests.length;
    const raw = await postJSON(`${svc.agentURL}/v1/execute`, { action: 'computer.batch', params: { actions: [focus], required_capabilities: ['future_contract_v2'] } }, { 'X-Computer-Remote-Token': svc.token() });
    assert.equal(raw.json.status_code, 426);
    assert.equal(dev.requests.length, before);
  } finally { dev.close(); await svc.stop(); }
});

test('dispatch checks the current connection rather than trusting earlier capability probe', async () => {
  const sent = [];
  const hub = new Hub({ callTimeoutMs: 100 }, { info() {} });
  const ws = { readyState: 1, send(value) { sent.push(value); }, close() {}, terminate() {} };
  const old = new DeviceConn(ws, 'device'); old.capabilities = capabilities;
  hub.register(old);
  assert.deepEqual(hub.live('device').capabilities, capabilities);
  const replacement = new DeviceConn(ws, 'device');
  hub.register(replacement);
  const result = await hub.dispatch('device', { call_id: 'c', actions: [focus], required_capabilities: capabilities });
  assert.equal(result.error, 'capability_unavailable');
  assert.ok(result.missing_capabilities.includes('window_actions_v1'));
  assert.equal(sent.length, 0);
});

test('transport failures distinguish pre-send refusal from unknown native delivery, never replay', async () => {
  const { transportFailureEvidence } = await import('../src/lib/agent-lane.js');
  const { interpretExecute } = await import('../src/lib/actions.js');
  const hub = new Hub({ callTimeoutMs: 15 }, { info() {} });
  const req = { call_id: 'c', actions: [{ type: 'click', x: 1, y: 2 }] };
  const offline = await hub.dispatch('device', req);
  assert.equal(transportFailureEvidence(offline).execution.delivery_state, 'not_sent');
  assert.equal(transportFailureEvidence(offline).executed, 0);
  for (const scenario of ['timeout', 'lost', 'send_throw', 'send_refused']) {
    let sends = 0;
    const ws = { readyState: scenario === 'send_refused' ? 0 : 1,
      send() { sends++; if (scenario === 'send_throw') throw new Error('send failed'); }, close() {}, terminate() {} };
    const conn = new DeviceConn(ws, 'device');
    hub.register(conn);
    const pending = hub.dispatch('device', req);
    if (scenario === 'lost') conn.close(1000, 'lost');
    const failure = await pending;
    const out = interpretExecute({ status_code: failure.error === 'device_timeout' ? 504 : 503,
      body: { error: failure.error, ...transportFailureEvidence(failure) } });
    const notSent = scenario === 'send_refused';
    assert.equal(out.execution.delivery_state, notSent ? 'not_sent' : 'unknown', scenario);
    assert.equal(out.execution.events_posted, notSent ? 0 : null, scenario);
    assert.equal(out.automatic_replay_allowed, false);
    assert.equal(out.requires_observation, true);
    assert.equal(out.execution.automatic_replay_allowed, false);
    assert.equal(out.execution.requires_observation, true);
    assert.equal(out.client_state, undefined, 'transport loss cannot establish pause state');
    if (!notSent) assert.equal(out.executed, undefined, 'do not invent zero native delivery');
    assert.equal(sends, notSent ? 0 : 1, 'no resend after uncertainty');
    assert.equal(conn.pending.size, 0);
  }
});

test('local CLI preserves uncertainty when device disconnects after receiving one mutation', async () => {
  const svc = await startService();
  const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect();
    dev.respond = () => { queueMicrotask(() => dev.close()); return null; };
    const out = await cli(svc, ['act', '[{"type":"click","x":1,"y":2}]', '--allow-foreground']);
    assert.equal(out.code, 2);
    assert.equal(out.json.status, 'device_offline');
    assert.equal(out.json.execution.delivery_state, 'unknown');
    assert.equal(out.json.execution.events_posted, null);
    assert.equal(out.json.automatic_replay_allowed, false);
    assert.equal(out.json.requires_observation, true);
    assert.equal(out.json.executed, undefined);
    assert.equal(out.json.client_state, undefined);
    assert.equal(dev.requests.length, 1);
  } finally { dev.close(); await svc.stop(); }
});
