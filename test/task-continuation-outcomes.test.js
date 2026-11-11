import test from 'node:test';
import assert from 'node:assert/strict';
import { resultDiagnostic, safeNativeOutcomes } from '../src/lib/diagnostics.js';
import { interpretExecute } from '../src/lib/actions.js';
import { startService, cli, SimDevice, sleep } from './helpers.js';

const continuation = {
  task_state: 'waiting_for_authorization', next_step: 'wait_for_authorization',
  task_continuation_allowed: false, current_resource_mutation_allowed: false,
  foreground_escalation: 'forbidden', read_only_recovery_allowed: true,
  mutation_requires_fresh_plan: true, verify_previous_effect: true,
  require_confirmed_cleanup: true, automatic_replay_allowed: false,
};
const outcome = {
  native_request_id: 101, method: 'background_type_text', state: 'terminal',
  resource: { pid: 501, bundle_id: 'test.app' }, timed_out_at: 1000, completed_at: 2000,
  delivery_state: 'partial_or_uncertain', events_posted: 8, ax_actions_attempted: 0,
  focus_preparation_records: 2, cleanup: { completed: true, tail_pending: false },
  error_code: 'cancelled_after_delivery', mutation_blocked: false, automatic_replay_allowed: false,
};

test('authorization blocks retain the wait, no-mutation and no-foreground contract in diagnostics and CLI', () => {
  for (const errorCode of ['permission_missing', 'secure_field', 'app_blocked', 'denied_by_user', 'background_monitor_unavailable']) {
    const body = { status: 'error', error: { code: errorCode }, task_continuation: continuation,
      incident: { reason: errorCode, next_step: 'wait_for_authorization', automatic_replay_allowed: false, action_sequence: [] } };
    const log = resultDiagnostic(body);
    assert.equal(log.error_code, errorCode);
    assert.equal(log.task_continuation.task_state, 'waiting_for_authorization');
    assert.equal(log.task_continuation.next_step, 'wait_for_authorization');
    assert.equal(log.task_continuation.foreground_escalation, 'forbidden');
    assert.equal(log.task_continuation.current_resource_mutation_allowed, false);
    assert.equal(log.task_continuation.task_continuation_allowed, false);
    assert.equal(log.incident.next_step, 'wait_for_authorization');
    assert.deepEqual(interpretExecute({ status_code: 500, body }).task_continuation, continuation);
  }
});

test('late native outcomes expose only bounded metadata and preserve unknown cleanup', () => {
  const privateText = 'SECRET_INPUT_SCREENSHOT_CREDENTIAL';
  const raw = { ...outcome, text: privateText, screenshot: privateText, message: privateText,
    result: { text: privateText }, resource: { ...outcome.resource, path: privateText },
    cleanup: { completed: null, tail_pending: null, raw: privateText }, mutation_blocked: true };
  const out = interpretExecute({ status_code: 200, body: { status: 'ok', native_outcomes: [raw] } });
  assert.equal(out.native_outcomes[0].native_request_id, 101);
  assert.equal(out.native_outcomes[0].resource.bundle_id, 'test.app');
  assert.equal(out.native_outcomes[0].delivery_state, 'partial_or_uncertain');
  assert.equal(out.native_outcomes[0].cleanup.completed, null);
  assert.equal(out.native_outcomes[0].mutation_blocked, true);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(privateText));
  const log = resultDiagnostic({ native_outcomes: [raw], error: { code: 'helper_timeout',
    details: { native_request_id: 101, native_outcome_state: 'awaiting_native', text: privateText } } });
  assert.deepEqual(log.native_outcome_request, { native_request_id: 101, state: 'awaiting_native' });
  assert.deepEqual(log.native_outcomes, { count: 1, awaiting_native: 0, mutation_blocked: 1, native_request_ids: [101] });
  assert.doesNotMatch(JSON.stringify(log), /test\.app|SECRET_INPUT/);
  const invalid = safeNativeOutcomes([{ method: privateText, state: privateText, native_request_id: privateText, resource: { bundle_id: 'not a bundle' } }], { includeBundle: true })[0];
  assert.equal(invalid.method, null); assert.equal(invalid.state, null);
  assert.equal(invalid.native_request_id, null); assert.equal(invalid.resource.bundle_id, null);
  assert.equal(safeNativeOutcomes(Array(300).fill(raw)).length, 256);
  assert.equal(safeNativeOutcomes({ raw }), null);
});

test('a denied mutation remains a single call; a later explicit read carries sanitized final outcomes', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code); await dev.connect();
    dev.respond = () => ({ status: 'error', executed: 0, error: { code: 'permission_missing' }, task_continuation: continuation });
    const denied = await cli(svc, ['act', '{"target_app":"test.app","actions":[{"type":"focus_app","bundle_id":"test.app"}]}']);
    assert.equal(denied.json.task_continuation.next_step, 'wait_for_authorization');
    assert.equal(denied.json.task_continuation.current_resource_mutation_allowed, false);
    assert.equal(dev.requests.length, 1, 'no gateway foreground fallback or retry after permission refusal');
    dev.respond = () => ({ status: 'ok', executed: 1, native_outcomes: [{ ...outcome, payload: 'NEVER_PUBLISH_OUTCOME_PAYLOAD' }] });
    const read = await cli(svc, ['apps']); await sleep(20);
    assert.equal(read.json.native_outcomes[0].state, 'terminal');
    assert.equal(read.json.native_outcomes[0].cleanup.completed, true);
    assert.equal(read.json.native_outcomes[0].automatic_replay_allowed, false);
    assert.equal(dev.requests.length, 2);
    assert.doesNotMatch(read.stdout + svc.logs(), /NEVER_PUBLISH_OUTCOME_PAYLOAD/);
    assert.match(svc.logs(), /wait_for_authorization/);
  } finally { dev.close(); await svc.stop(); }
});
