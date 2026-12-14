import test from 'node:test';
import assert from 'node:assert/strict';
import { interpretExecute } from '../src/lib/actions.js';
import { historyRecord } from '../src/lib/history.js';

test('window failures give precise read-only recovery and retain client restrictions', () => {
  for (const code of ['ambiguous_target', 'stale_target', 'stale_handle']) {
    const body = { status: 'error', error: { code }, automatic_replay_allowed: false,
      task_continuation: { current_resource_mutation_allowed: false }, execution: { delivery_state: 'uncertain' } };
    const out = interpretExecute({ status_code: 409, body });
    assert.match(out.agent_instruction, /read-only recovery is permitted/);
    assert.match(out.agent_instruction, /get_window/);
    assert.match(out.agent_instruction, /Do not replay input/);
    if (code === 'ambiguous_target') assert.match(out.agent_instruction, /Never guess/);
    assert.deepEqual(out.task_continuation, body.task_continuation);
    assert.deepEqual(out.execution, body.execution);
    assert.equal(out.automatic_replay_allowed, false);
    for (const status of ['paused', 'blocked_by_policy', 'denied_by_user', 'needs_app_grant']) {
      const refused = interpretExecute({ status_code: 403, body: { ...body, status } });
      assert.doesNotMatch(refused.agent_instruction, /get_window/);
    }
  }
});

test('gateway errors retain a bounded reason in history without raw transport data', () => {
  for (const error of ['device_offline', 'device_timeout', 'rate_limited', 'invalid_actions', 'PRIVATE']) {
    const entry = historyRecord({ result: { error, message: 'PRIVATE' } });
    assert.equal(entry.status, 'error');
    assert.equal(entry.error_code, error === 'PRIVATE' ? 'unknown' : error);
    assert.doesNotMatch(JSON.stringify(entry), /PRIVATE/);
  }
});

test('established desktop rejection codes survive the diagnostic and history allowlists', () => {
  for (const code of ['stale_ref','inventory_timeout','semantic_not_supported','minimized_or_hidden_window',
    'text_receiver_not_editable','receiver_lifecycle_unresolved','window_not_found','native_key_release_unresolved']) {
    const row = historyRecord({ result: { status: 'error', error: { code, message: 'PRIVATE' } } });
    assert.equal(row.error_code, code);
    assert.doesNotMatch(JSON.stringify(row), /PRIVATE/);
  }
});

test('real CLI returns ambiguous candidates without redispatch or guessing', async () => {
  const { startService, cli, SimDevice } = await import('./helpers.js');
  const svc = await startService();
  const dev = new SimDevice({baseURL:svc.deviceURL});
  try {
    await dev.pair((await cli(svc,['pair-code'])).json.code);
    await dev.connect({capabilities:['background_preferred_policy_v1','window_actions_v1','app_window_handles_v1']});
    const candidates = [10, 11].map(window_id => ({ bundle_id:'com.example.Fixture', pid:45, window_id }));
    dev.respond = () => ({ status:'error', executed:0, automatic_replay_allowed:false,
      error:{ code:'ambiguous_target', details:{window_candidates:candidates} } });
    const result = await cli(svc,['act', JSON.stringify([{type:'get_window',bundle_id:'com.example.Fixture'}]),'--no-screenshot']);
    assert.equal(dev.requests.length,1);
    assert.deepEqual(result.json.error.details.window_candidates,candidates);
    assert.match(result.json.agent_instruction,/window_candidates/);
    assert.equal(result.json.automatic_replay_allowed,false);
  } finally {
    dev.close();
    await svc.stop();
  }
});

test('legacy policy preflight narrows guidance without rewriting the original failure or overriding Pause', () => {
  const details = { preflight_code: 'blocked_by_policy', delivery_state: 'not_sent', automatic_replay_allowed: false };
  const body = { status: 'error', error: { code: 'internal', details } };
  const result = interpretExecute({ status_code: 500, body });
  assert.equal(result.status, 'error');
  assert.equal(result.error.code, 'internal');
  assert.match(result.agent_instruction, /protected foreground/);
  assert.match(result.agent_instruction, /Do not retry/);
  const paused = interpretExecute({ status_code: 500, body: { ...body, status: 'paused' } });
  assert.match(paused.agent_instruction, /Do not auto-Resume/);
  const other = interpretExecute({ status_code: 500, body: { status: 'error', error: { code: 'internal' } } });
  assert.doesNotMatch(other.agent_instruction, /protected foreground/);
});
