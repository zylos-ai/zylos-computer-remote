import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actionKinds, resultDiagnostic, safeBuild, safeCallContext } from '../src/lib/diagnostics.js';
import { actParams } from '../scripts/computer.js';
import { startService, cli, postJSON, SimDevice, sleep } from './helpers.js';

const diagnostics = logs => logs.split('\n').filter(l => l.includes('diagnostic ')).map(l => JSON.parse(l.slice(l.indexOf('diagnostic ') + 11)));
test('actual explicit AX press and setter receipts retain canonical method without asserting effect', () => {
  for (const [type, mechanism, expected] of [['ax_action','press','AXPress'],['ax_set_value','AXValue','AXValue']]) {
    const result = resultDiagnostic({ status: 'ok', action_results: [{ type, route: 'semantic', action: 'press',
      mechanism, ref: 'PRIVATE_REF', value: 'PRIVATE_VALUE', transaction: { ax_actions_attempted: 1, events_posted: 0 },
      execution: { delivery_state: 'unknown', events_posted: 0, cleanup: { completed: false } } }] });
    assert.equal(result.receipts[0].route, 'accessibility');
    assert.equal(result.receipts[0].mechanism, expected);
    assert.equal(result.receipts[0].delivery_state, 'unknown');
    assert.equal(result.receipts[0].cleanup_completed, false);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_|effect_verified/);
  }
});

test('semantic method normalization never guesses from arbitrary action strings or missing attempt evidence', () => {
  for (const change of [
    r => { r.type = 'type'; }, r => { r.action = 'focus'; }, r => { r.route = 'foreground'; },
    r => { r.transaction.ax_actions_attempted = 0; }, r => { r.transaction.ax_actions_attempted = 2; },
    r => { r.transaction.events_posted = 2; }, r => { r.execution = { events_posted: 2 }; },
    r => { r.transaction.events_posted = 2; r.execution = { events_posted: 0 }; },
    r => { r.execution = { events_posted: 0, ax_actions_attempted: 2 }; },
    r => { r.execution = { events_posted: null }; },
    r => { delete r.transaction; }, r => { r.mechanism = 'PRIVATE_METHOD'; },
  ]) {
    const receipt = { type: 'ax_action', route: 'semantic', action: 'press', mechanism: 'press',
      transaction: { ax_actions_attempted: 1, events_posted: 0 } }; change(receipt);
    const result = resultDiagnostic({ status: 'ok', action_results: [receipt] });
    assert.equal(result.receipts[0].mechanism, null);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_METHOD/);
  }
});

test('diagnostic allowlists reject payloads and log injection', () => {
  const secret = 'SENSITIVE_CHAT_OR_PATH';
  const r = resultDiagnostic({ status: secret, executed: -1, error: { code: secret, message: secret, details: {
    conflict: { kind: secret, scope: 'process', ownership: 'unknown', input_type: 'pointer_move', reason: 'unknown_input_owner', target_pid: 501, window_id: secret, text: secret },
  } }, diagnostics: { interaction_mode: 'background', failed_action_index: 0, failed_action_kind: 'click', takeover: { ignored_unrelated_events: 4, unknown_owner_events: 1 } },
  action_results: [{ type: 'act_window', screenshot: secret, transaction: { raw_error: secret }, execution: { delivery_state: secret, cleanup: { completed: true }, events_posted: 0 } }] });
  assert.doesNotMatch(JSON.stringify(r), new RegExp(secret));
  assert.equal(r.error_code, 'unknown'); assert.equal(r.conflict.input_type, 'pointer_move');
  assert.equal(r.diagnostics.ignored_unrelated_events, 4);
  assert.deepEqual(actionKinds([{ type: 'act_window', action: { type: 'paste', text: secret } }]), [{ type: 'act_window', action: 'paste' }]);
  assert.deepEqual(safeBuild({ id: '20261111.152315Z', commit: '497edfb', path: secret }), { id: '20261111.152315Z', commit: '497edfb' });
  assert.equal(safeBuild({ id: secret }), null);
  assert.equal(safeCallContext({ action_type: secret }).action_type, null);
  assert.doesNotThrow(() => resultDiagnostic({ error: null, action_results: [null, 3, [], 'secret'] }));
  assert.doesNotMatch(JSON.stringify(resultDiagnostic({ error: null, action_results: [null, 3, [], 'secret'] })), /secret/);
});

test('diagnostics preserve known desktop failure codes without storing messages', () => {
  const codes = ['app_not_found', 'ax_windows_unavailable', 'batch_too_large', 'file_access_denied',
    'pointer_feedback_unavailable', 'postcondition_failed', 'focus_handoff_pending', 'background_cleanup_pending'];
  for (const code of codes) {
    const result = resultDiagnostic({ status: 'error', error: { code, message: 'private window or path' } });
    assert.equal(result.error_code, code);
    assert.doesNotMatch(JSON.stringify(result), /private window or path/);
  }
});

test('diagnostics keep bounded client timing despite wall clock adjustments', () => {
  const clientTiming = { received_at: '2026-01-01T00:00:01.000Z', replied_at: '2026-01-01T00:00:00.000Z', duration_ms: 8 };
  const record = timing => resultDiagnostic({ diagnostics: { client_timing: timing } }).diagnostics;
  assert.deepEqual(record({ ...clientTiming, private_text: 'secret' }).client_timing, clientTiming);
  assert.equal(record({ ...clientTiming, duration_ms: -1 }).client_timing, undefined);
  assert.equal(record({ ...clientTiming, replied_at: '2026-02-30T00:00:00.000Z' }).client_timing, undefined);
});

test('CLI has one preferred policy and rejects removed alternatives', () => {
  assert.equal(actParams('[{"type":"screenshot"}]', {}).params.interaction_policy, 'background_preferred');
  assert.equal(actParams('[{"type":"focus_app","bundle_id":"test.app"}]', {}).params.interaction_policy, 'background_preferred');
  assert.equal(actParams('[{"type":"focus_app","bundle_id":"test.app"}]', { allowForeground: true }).params.interaction_policy, 'background_preferred');
  assert.throws(() => actParams('{"actions":[{"type":"screenshot"}],"interaction_policy":"foreground_allowed"}', {}), /interaction_policy/);
  assert.throws(() => actParams('{"actions":[{"type":"screenshot"}],"interaction_policy":"bogus"}', {}), /interaction_policy/);
});

test('gateway enforces explicit strict opt-out while preferred default permits agent-selected foreground', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code); await dev.connect();
    const initial = dev.requests.length;
    for (const actions of [
      [{ type: 'focus_app', bundle_id: 'test.app' }],
      [{ type: 'get_window', bundle_id: 'test.app' }, { type: 'focus_app', bundle_id: 'test.app' }],
      [{ type: 'type', text: 'never log', delivery_mode: 'foreground' }],
    ]) {
      const r = await postJSON(`${svc.agentURL}/v1/execute`, { device: dev.deviceId, action: 'computer.batch', params: { actions, interaction_policy: 'background_only' } }, { 'X-Computer-Remote-Token': svc.token() });
      assert.equal(r.json.status_code, 400); assert.equal(r.json.body.error, 'invalid_interaction_policy');
      assert.equal(dev.requests.length, initial);
    }
    const denied = await cli(svc, ['act', '{"actions":[{"type":"focus_app","bundle_id":"test.app"}],"interaction_policy":"background_only"}']);
    assert.equal(denied.json.code, 'invalid_interaction_policy');
    const allowed = await cli(svc, ['act', '[{"type":"focus_app","bundle_id":"test.app"}]', '--allow-foreground']);
    assert.equal(allowed.code, 0); assert.equal(dev.requests.at(-1).interaction_policy, 'background_preferred');
    const sentBeforeLegacy = dev.requests.length;
    const legacy = await postJSON(`${svc.agentURL}/v1/execute`, { device: dev.deviceId, action: 'computer.batch', params: { actions: [{ type: 'focus_app', bundle_id: 'test.app' }] } }, { 'X-Computer-Remote-Token': svc.token() });
    assert.equal(legacy.json.status_code, 200);
    assert.equal(dev.requests.length, sentBeforeLegacy + 1);
    assert.equal(dev.requests.at(-1).interaction_policy, 'background_preferred');
  } finally { dev.close(); await svc.stop(); }
});

test('takeover logs correlate pending call, session rollover, precise timing and bounded error metadata', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect({ clientBuild: { id: '20261111.152315Z', secret: 'DO_NOT_LOG' } });
    dev.respond = req => {
      dev.send('session.event', { session_id: req.session_id, event: 'user_takeover', call_id: req.call_id,
        action_index: 0, action_type: 'focus_app', interaction_mode: 'foreground',
        conflict: { kind: 'pointer', input_type: 'pointer_move', scope: 'desktop', ownership: 'known', reason: 'foreground_input', target_pid: 502, text: 'DO_NOT_LOG' } });
      return { status: 'error', executed: 0, error: { code: 'user_takeover', message: 'DO_NOT_LOG', details: { password: 'DO_NOT_LOG' } } };
    };
    const r = await cli(svc, ['act', '[{"type":"focus_app","bundle_id":"test.app"}]', '--allow-foreground']);
    assert.equal(r.json.error.code, 'user_takeover'); const first = dev.requests.at(-1);
    dev.respond = null; await cli(svc, ['apps']); await sleep(20);
    assert.notEqual(first.session_id, dev.requests.at(-1).session_id);
    const logs = diagnostics(svc.logs()); const event = logs.find(l => l.event === 'session_event');
    assert.equal(event.call_id, first.call_id); assert.deepEqual(event.pending_call_ids, [first.call_id]);
    assert.equal(event.context.conflict.input_type, 'pointer_move');
    const start = logs.find(l => l.event === 'execute_start' && l.call_id === first.call_id);
    const end = logs.find(l => l.event === 'execute_result' && l.call_id === first.call_id);
    assert.equal(end.session_id, first.session_id); assert.equal(end.error_code, 'user_takeover');
    assert.ok(Date.parse(end.finished_at) >= Date.parse(start.started_at)); assert.ok(end.duration_ms >= 0);
    assert.deepEqual(end.client_build, { id: '20261111.152315Z' });
    assert.equal(logs.filter(l => l.event === 'session_created').length, 2);
    assert.doesNotMatch(svc.logs(), /DO_NOT_LOG/);
  } finally { dev.close(); await svc.stop(); }
});
