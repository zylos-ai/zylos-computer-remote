import assert from 'node:assert/strict';
import test from 'node:test';
import { actParams } from '../scripts/computer.js';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { BACKGROUND_PREFERRED_POLICY, safeIncident, resultDiagnostic } from '../src/lib/diagnostics.js';
import { startService, cli, postJSON, SimDevice, sleep } from './helpers.js';

const diagnosticRows = logs => logs.split('\n').filter(line => line.includes('diagnostic ')).map(line => JSON.parse(line.slice(line.indexOf('diagnostic ') + 11)));
const execute = (svc, dev, params) => postJSON(`${svc.agentURL}/v1/execute`, {
  device: dev.deviceId, action: 'computer.batch', params,
}, { 'X-Computer-Remote-Token': svc.token() });

test('normal CLI permits an explicit agent foreground plan while strict opt-out remains hard', () => {
  const plan = { actions: [{ type: 'focus_app', bundle_id: 'test.app' }], target_app: 'test.app' };
  const normal = actParams(JSON.stringify(plan), {});
  assert.equal(normal.params.interaction_policy, 'background_preferred');
  assert.equal(normal.params.target_app, 'test.app');
  assert.equal(normal.params.actions.length, 1);
  assert.throws(() => actParams(JSON.stringify({ ...plan, interaction_policy: 'background_only' }), {}), error => error.code === 'foreground_disallowed');
  assert.equal(actParams(JSON.stringify({ ...plan, interaction_policy: 'background_only', actions: [{ type: 'screenshot' }] }), { allowForeground: true }).params.interaction_policy, 'background_only');
  assert.equal(actParams(JSON.stringify(plan), { allowForeground: true }).params.interaction_policy, 'foreground_allowed');
});

test('preferred default rejects unqualified clients before any prefix and forwards once to qualified clients', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect({ capabilities: [] });
    const params = { actions: [{ type: 'list_apps' }, { type: 'focus_app', bundle_id: 'test.app' }], target_app: 'test.app' };
    const before = dev.requests.length;
    const refused = await execute(svc, dev, params);
    assert.equal(refused.json.status_code, 426);
    assert.ok(refused.json.body.error.missing_capabilities.includes(BACKGROUND_PREFERRED_POLICY));
    assert.equal(refused.json.body.execution.delivery_state, 'not_sent');
    assert.equal(dev.requests.length, before);
    dev.close(); await dev.closed; await dev.connect({ capabilities: [BACKGROUND_PREFERRED_POLICY] });
    const sent = await execute(svc, dev, params);
    assert.equal(sent.json.status_code, 200);
    assert.equal(dev.requests.length, before + 1);
    assert.equal(dev.requests.at(-1).interaction_policy, 'background_preferred');
    assert.deepEqual(dev.requests.at(-1).required_capabilities, [BACKGROUND_PREFERRED_POLICY]);
    assert.deepEqual(dev.requests.at(-1).actions, params.actions);
    const caps = await cli(svc, ['capabilities']);
    assert.equal(caps.json.policy_contract.default, 'background_preferred');
    assert.equal(caps.json.policy_contract.automatic_replay_allowed, false);
  } finally { dev.close(); await svc.stop(); }
});

test('bound foreground keys are globally guarded and separately capability-gated before dispatch', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  const caps = ['app_window_handles_v1','window_observation_v1','window_actions_v1',BACKGROUND_PREFERRED_POLICY];
  const action = { type: 'act_window', handle: 'owned-handle', observation_id: 'fresh-observation',
    action: { type: 'press', key: 'cmd+shift+g', delivery_mode: 'foreground' } };
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code); await dev.connect({ capabilities: caps });
    const before = dev.requests.length;
    const strict = await execute(svc, dev, { actions: [action], interaction_policy: 'background_only' });
    assert.equal(strict.json.status_code, 409);
    assert.equal(strict.json.body.error.code, 'foreground_disallowed');
    const missing = await execute(svc, dev, { actions: [action] });
    assert.equal(missing.json.status_code, 426);
    assert.deepEqual(missing.json.body.error.missing_capabilities, ['foreground_window_key_v1']);
    assert.equal(dev.requests.length, before);
    dev.close(); await dev.closed; await dev.connect({ capabilities: [...caps,'foreground_window_key_v1'] });
    const r = await execute(svc, dev, { actions: [action] });
    assert.equal(r.json.status_code, 200);
    assert.equal(dev.requests.length, before + 1);
    assert.deepEqual(dev.requests.at(-1).actions, [action]);
    assert.ok(dev.requests.at(-1).required_capabilities.includes('foreground_window_key_v1'));
    assert.equal(dev.requests.at(-1).required_capabilities.includes('background_window_key'), false);
  } finally { dev.close(); await svc.stop(); }
});

test('replacement connections cannot inherit foreground bound-key capability', async () => {
  const hub = new Hub({ callTimeoutMs: 20 }, { info() {} }); let sends = 0;
  const conn = () => new DeviceConn({ readyState: 1, send() { sends++; }, close() {}, terminate() {} }, 'd');
  const base = ['window_actions_v1','app_window_handles_v1','window_observation_v1'];
  const admitted = conn(); admitted.capabilities = [...base,'foreground_window_key_v1']; hub.register(admitted);
  const replacement = conn(); replacement.capabilities = base; hub.register(replacement);
  const r = await hub.dispatch('d', { call_id: 'bound-key', interaction_policy: 'foreground_allowed',
    required_capabilities: ['foreground_window_key_v1'], actions: [{ type: 'act_window', handle: 'h', observation_id: 'o',
      action: { type: 'press', key: 'cmd+shift+g', delivery_mode: 'foreground' } }] });
  assert.equal(r.error, 'capability_unavailable');
  assert.deepEqual(r.missing_capabilities, ['foreground_window_key_v1']);
  assert.equal(r.dispatch_state, 'not_sent');
  assert.equal(sends, 0);
});

test('Hub rechecks preferred policy on a replacement connection without trusting admission-time caps', async () => {
  const hub = new Hub({ callTimeoutMs: 20 }, { info() {} }); let sends = 0;
  const conn = new DeviceConn({ readyState: 1, send() { sends++; }, close() {}, terminate() {} }, 'd');
  conn.capabilities = []; hub.register(conn);
  const r = await hub.dispatch('d', { call_id: 'c', actions: [{ type: 'focus_app', bundle_id: 'test.app' }], interaction_policy: 'background_preferred' });
  assert.equal(r.error, 'capability_unavailable'); assert.equal(r.dispatch_state, 'not_sent');
  assert.deepEqual(r.missing_capabilities, [BACKGROUND_PREFERRED_POLICY]); assert.equal(sends, 0);
});

test('foreground resource yield keeps session/task and never causes gateway escalation or retry', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code); await dev.connect();
    dev.respond = req => {
      dev.send('session.event', { event: 'foreground_yield', session_id: req.session_id, call_id: req.call_id,
        interaction_policy: 'background_preferred', conflict: { kind: 'pointer', input_type: 'pointer_move', scope: 'desktop', ownership: 'known', reason: 'foreground_resource_busy', target_pid: 99 } });
      return { status: 'error', executed: 0, error: { code: 'foreground_resource_busy' },
        task_continuation: { next_step: 'observe_then_replan', automatic_replay_allowed: false, requires_fresh_observation: true },
        foreground_context: { before: { bundle_id: 'private.owner', pid: 99 }, after: { bundle_id: 'test.app', pid: 42 }, restoration: { status: 'preserve_user_choice', automatic: false, requires_fresh_observation: true } },
        incident: { reason: 'foreground_resource_busy', next_step: 'observe_then_replan', automatic_replay_allowed: false,
          action_sequence: [{ index: 0, type: 'click', status: 'failed', error_code: 'foreground_resource_busy', delivery_state: 'not_sent', cleanup_completed: true }] } };
    };
    const r = await cli(svc, ['act', '{"target_app":"test.app","actions":[{"type":"click","x":1,"y":2}]}']);
    assert.equal(r.json.error.code, 'foreground_resource_busy');
    assert.equal(r.json.task_continuation.next_step, 'observe_then_replan');
    assert.equal(r.json.foreground_context.restoration.status, 'preserve_user_choice');
    assert.equal(r.json.incident.action_sequence.length, 1);
    const first = dev.requests.at(-1); assert.equal(dev.requests.length, 1);
    dev.respond = null; await cli(svc, ['apps']); await sleep(20);
    assert.equal(dev.requests.at(-1).session_id, first.session_id);
    assert.equal(dev.requests.length, 2, 'only caller requested reads, no implicit retries');
    const rows = diagnosticRows(svc.logs());
    assert.equal(rows.find(row => row.event === 'session_event').session_event, 'foreground_yield');
    const result = rows.find(row => row.event === 'execute_result' && row.call_id === first.call_id);
    assert.equal(result.task_continuation.next_step, 'observe_then_replan');
    assert.equal(result.incident.action_sequence[0].status, 'failed');
    assert.doesNotMatch(svc.logs(), /private\.owner/);
  } finally { dev.close(); await svc.stop(); }
});

test('incident logging is bounded, preserves truthful partial state and excludes scene payloads', () => {
  const secret = 'PRIVATE_TEXT_TITLE_PATH';
  const incident = { reason: 'helper_timeout', next_step: 'inspect_execution_outcome', automatic_replay_allowed: false,
    text: secret, screenshot: secret, action_sequence: Array.from({ length: 50 }, (_, index) => ({ index, type: 'act_window', action_kind: 'type', status: index ? 'not_executed' : 'failed', error_code: 'helper_timeout', delivery_state: 'partial_or_uncertain', cleanup_completed: null, text: secret })) };
  const out = resultDiagnostic({ error: { code: 'helper_timeout' }, incident,
    foreground_context: { before: { bundle_id: secret, pid: 1 }, after: { pid: 2 }, restoration: { status: 'unverified', automatic: false } },
    action_results: [{ type: 'act_window', execution: { delivery_state: 'partial_or_uncertain', cleanup: { completed: null } } }] });
  assert.equal(out.receipts[0].delivery_state, 'partial_or_uncertain');
  assert.equal(out.incident.action_sequence.length, 10);
  assert.equal(out.incident.action_sequence[0].cleanup_completed, null);
  assert.equal(out.foreground_context.before.pid, 1);
  assert.equal(out.incident.next_step, 'inspect_execution_outcome');
  assert.doesNotMatch(JSON.stringify(out), new RegExp(secret));
  assert.equal(safeIncident({ reason: secret, next_step: secret, automatic_replay_allowed: true }).reason, null);
  assert.equal(safeIncident({ automatic_replay_allowed: true }).automatic_replay_allowed, true, 'logger does not fabricate a safer client state');
});
