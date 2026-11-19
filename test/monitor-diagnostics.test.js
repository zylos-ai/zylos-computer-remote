import assert from 'node:assert/strict';
import { test } from 'node:test';
import { safeCallContext, resultDiagnostic } from '../src/lib/diagnostics.js';
import { startService, cli, SimDevice, sleep } from './helpers.js';

const records = logs => logs.split('\n').filter(line => line.includes('diagnostic '))
  .map(line => JSON.parse(line.slice(line.indexOf('diagnostic ') + 11)));

test('monitor diagnostics preserve booleans and accepted health enums from result and session event shapes', () => {
  for (const reason of ['healthy', 'initialising', 'not_started', 'listen_access_unavailable', 'tap_create_failed', 'tap_disabled_timeout', 'tap_disabled_user_input', 'watcher_start_timeout', 'watch_request_failed', 'unknown']) {
    const context = safeCallContext({ takeover: { monitor_available: false, monitor_failure_reason: reason,
      tap_location: 'annotated_session', input_message_sampling: 'native_rate_limited' } });
    assert.equal(context.monitor_available, false);
    assert.equal(context.monitor_failure_reason, reason);
    assert.equal(context.tap_location, 'annotated_session');
    assert.equal(context.input_message_sampling, 'native_rate_limited');
    assert.equal(safeCallContext({ monitor: { available: false, reason, tap_location: 'annotated_session' } }).monitor_failure_reason, reason);
  }
  for (const location of ['annotated_session', 'session', 'unknown']) {
    const context = safeCallContext({ monitor: { available: true, reason: 'healthy', tap_location: location } });
    assert.equal(context.monitor_available, true);
    assert.equal(context.tap_location, location);
  }
  assert.equal(safeCallContext({ monitor: { available: false }, takeover: { monitor_available: true } }).monitor_available, false);
  const result = resultDiagnostic({ status: 'error', error: { code: 'background_monitor_unavailable' },
    diagnostics: { takeover: { monitor_available: false, monitor_failure_reason: 'tap_disabled_timeout', tap_location: 'annotated_session' } } });
  assert.equal(result.error_code, 'background_monitor_unavailable');
  assert.equal(result.diagnostics.monitor_failure_reason, 'tap_disabled_timeout');
});

test('unknown or malformed monitor metadata cannot disclose raw content or throw', () => {
  const secret = 'PRIVATE_TYPED_CONTENT_AND_PATH';
  const context = safeCallContext({ monitor: { available: secret, reason: secret, tap_location: secret, raw: secret } });
  assert.equal(context.monitor_available, null);
  assert.equal(context.monitor_failure_reason, null);
  assert.equal(context.tap_location, null);
  assert.doesNotMatch(JSON.stringify(context), new RegExp(secret));
  for (const value of [null, [], 3, 'private', { monitor: null }, { monitor: 3 }, { monitor: [] }, { takeover: null }]) {
    assert.doesNotThrow(() => safeCallContext(value));
  }
});

test('native monitor-loss evidence remains distinct from lagging JS health and retains uncertain partial delivery', () => {
  const secret = 'PRIVATE_NATIVE_MONITOR_PATH_OR_CONTENT';
  const result = resultDiagnostic({ status: 'error', executed: 0,
    error: { code: 'delivery_uncertain', message: secret, details: { input_monitor: {
      available: false, reason: 'tap_disabled_timeout', tap_location: 'annotated_session', raw: secret,
    } } },
    diagnostics: { takeover: { monitor_available: true, monitor_failure_reason: 'healthy', tap_location: 'annotated_session' } },
    action_results: [{ type: 'act_window', execution: { delivery_state: 'uncertain', events_posted: 3, cleanup: { completed: false } } }],
  });
  assert.equal(result.error_code, 'delivery_uncertain');
  assert.equal(result.receipts[0].delivery_state, 'uncertain');
  assert.equal(result.receipts[0].events_posted, 3);
  assert.deepEqual(result.native_input_monitor, { available: false, reason: 'tap_disabled_timeout', tap_location: 'annotated_session' });
  assert.equal(result.diagnostics.monitor_available, true);
  assert.equal(result.diagnostics.monitor_failure_reason, 'healthy');
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
  assert.equal(resultDiagnostic({ error: { details: { input_monitor: null } } }).native_input_monitor, null);
  assert.deepEqual(resultDiagnostic({ error: { details: { input_monitor: { available: secret, reason: secret, tap_location: secret } } } }).native_input_monitor,
    { available: null, reason: null, tap_location: null });
});

test('monitor-loss event and failure are logged without takeover or session rollover', async () => {
  const svc = await startService();
  const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect({ capabilities: ['background_preferred_policy_v1', 'strict_background_pointer_v1'] });
    dev.respond = req => {
      dev.send('session.event', { session_id: req.session_id, event: 'input_monitor_unavailable', call_id: req.call_id,
        action_index: 0, action_type: 'background_click', interaction_mode: 'background',
        monitor: { available: false, reason: 'tap_disabled_timeout', tap_location: 'annotated_session', raw: 'NEVER_LOG_MONITOR_PRIVATE' } });
      return { status: 'error', executed: 0, error: { code: 'background_monitor_unavailable', message: 'NEVER_LOG_MONITOR_PRIVATE' },
        diagnostics: { interaction_mode: 'background', takeover: { monitor_available: false,
          monitor_failure_reason: 'tap_disabled_timeout', tap_location: 'annotated_session', input_message_sampling: 'native_rate_limited' } } };
    };
    const out = await cli(svc, ['act', JSON.stringify([{ type: 'background_click', bundle_id: 'test.app', pid: 501, window_id: 7001, x: 10, y: 20 }]), '--no-screenshot']);
    assert.equal(out.json.error.code, 'background_monitor_unavailable');
    const first = dev.requests.at(-1);
    dev.respond = null;
    assert.equal((await cli(svc, ['apps'])).code, 0);
    assert.equal(dev.requests.at(-1).session_id, first.session_id, 'monitor health event must not itself end the session');
    await sleep(20);
    const all = records(svc.logs());
    const event = all.find(record => record.event === 'session_event');
    assert.equal(event.session_event, 'input_monitor_unavailable');
    assert.equal(event.call_id, first.call_id);
    assert.deepEqual(event.pending_call_ids, [first.call_id]);
    assert.equal(event.context.monitor_available, false);
    assert.equal(event.context.monitor_failure_reason, 'tap_disabled_timeout');
    assert.equal(event.context.tap_location, 'annotated_session');
    const end = all.find(record => record.event === 'execute_result' && record.call_id === first.call_id);
    assert.equal(end.error_code, 'background_monitor_unavailable');
    assert.equal(end.diagnostics.monitor_available, false);
    assert.equal(end.diagnostics.monitor_failure_reason, 'tap_disabled_timeout');
    assert.equal(end.diagnostics.tap_location, 'annotated_session');
    assert.equal(end.diagnostics.input_message_sampling, 'native_rate_limited');
    assert.equal(all.filter(record => record.event === 'session_created').length, 1);
    assert.equal(all.filter(record => record.event === 'session_ended').length, 0);
    assert.equal(all.some(record => record.session_event === 'user_takeover'), false);
    assert.doesNotMatch(svc.logs(), /NEVER_LOG_MONITOR_PRIVATE/);
  } finally { dev.close(); await svc.stop(); }
});


test('window conflict metadata survives result and session diagnostics without accepting private values', () => {
  const conflict = { kind: 'pointer', scope: 'window', input_type: 'pointer_down', ownership: 'known',
    reason: 'target_window_input', target_pid: 501, window_id: 7001,
    raw: 'PRIVATE_WINDOW_TITLE_OR_CONTENT' };
  const expected = { kind: 'pointer', scope: 'window', input_type: 'pointer_down', ownership: 'known',
    reason: 'target_window_input', target_pid: 501, window_id: 7001 };
  const result = resultDiagnostic({ status: 'error', error: { code: 'user_input_conflict', details: { conflict } },
    diagnostics: { takeover: { conflict } } });
  assert.deepEqual(result.conflict, expected);
  assert.deepEqual(result.diagnostics.conflict, expected);
  assert.deepEqual(safeCallContext({ conflict }).conflict, expected);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_WINDOW_TITLE_OR_CONTENT/);
  const invalid = safeCallContext({ conflict: { ...conflict,
    scope: 'PRIVATE_WINDOW_TITLE_OR_CONTENT', reason: 'PRIVATE_WINDOW_TITLE_OR_CONTENT' } });
  assert.equal(invalid.conflict.scope, null);
  assert.equal(invalid.conflict.reason, null);
  assert.doesNotMatch(JSON.stringify(invalid), /PRIVATE_WINDOW_TITLE_OR_CONTENT/);
});
