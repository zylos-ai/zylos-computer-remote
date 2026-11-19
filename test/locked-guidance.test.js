import assert from 'node:assert/strict';
import test from 'node:test';
import { resultDiagnostic, safeTaskContinuation } from '../src/lib/diagnostics.js';
import { interpretExecute } from '../src/lib/actions.js';

test('lock and target-conflict diagnostics retain exact typed reasons without inventing lock state', () => {
  for (const code of ['screen_locked', 'user_input_conflict']) {
    assert.equal(resultDiagnostic({ status: 'error', error: { code } }).error_code, code);
  }
  assert.equal(resultDiagnostic({ status: 'error', error: { code: 'stale_target' } }).error_code, 'stale_target');
  assert.equal(resultDiagnostic({ status: 'error', error: { code: 'private arbitrary text' } }).error_code, 'unknown');
});

test('locked continuation and CLI guidance wait for local unlock, never screenshot or replay', () => {
  const continuation = { next_step: 'wait_for_screen_unlock', foreground_escalation: 'forbidden',
    current_resource_mutation_allowed: false, automatic_replay_allowed: false };
  assert.equal(safeTaskContinuation(continuation).next_step, 'wait_for_screen_unlock');
  const body = { status: 'error', executed: 0,
    error: { code: 'screen_locked', message: 'Screen is locked（屏幕已锁定）' }, task_continuation: continuation };
  const result = interpretExecute({ status_code: 200, body });
  assert.equal(result.error.code, 'screen_locked');
  assert.equal(result.task_continuation.next_step, 'wait_for_screen_unlock');
  assert.match(result.agent_instruction, /屏幕已锁定/);
  assert.match(result.agent_instruction, /unlock the Mac locally/);
  assert.match(result.agent_instruction, /Do not unlock automatically or replay input/);
  assert.doesNotMatch(result.agent_instruction, /fresh screenshot/);
});
