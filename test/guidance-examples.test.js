import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { actParams } from '../scripts/computer.js';

test('foreground preparation guidance uses legal separate calls and a fresh background observation for new input', () => {
  const text = fs.readFileSync(new URL('../references/window-operations.md', import.meta.url), 'utf8');
  const section = text.split('## Brief foreground preparation, then return to background')[1].split('## Discovery and operation fields')[0];
  const commands = [...section.matchAll(/^zylos component exec computer-remote -- computer-remote act '([^']+)' --device DEVICE_ID --no-screenshot$/gm)];
  assert.equal(commands.length, 11);
  const calls = commands.map(match => actParams(match[1], { noShot: true }).params);
  for (const call of calls) {
    assert.equal(call.interaction_policy, 'background_preferred');
    assert.equal(call.actions.length, 1, 'activation/read/restoration/input are separate calls');
  }
  assert.deepEqual(calls.map(call => call.actions[0].type), [
    'get_window', 'focus_app', 'get_window', 'observe_window', 'focus_app',
    'get_window', 'observe_window', 'get_window', 'observe_window', 'act_window',
    'observe_window',
  ]);
  const focus = calls.filter(call => call.actions[0].type === 'focus_app');
  assert.deepEqual(focus.map(call => [call.target_app, call.actions[0].bundle_id]), [
    ['TARGET_BUNDLE', 'TARGET_BUNDLE'], ['ORIGINAL_BUNDLE', 'ORIGINAL_BUNDLE'],
  ]);
  const beforeInput = calls.findIndex(call => call.actions[0].type === 'act_window');
  assert.equal(calls[beforeInput - 2].actions[0].bundle_id, 'TARGET_BUNDLE');
  assert.equal(calls[beforeInput - 1].actions[0].handle, 'NEW_BACKGROUND_HANDLE');
  const input = calls[beforeInput].actions[0];
  assert.equal(input.handle, 'NEW_BACKGROUND_HANDLE');
  assert.equal(input.observation_id, 'NEW_BACKGROUND_OBSERVATION_ID');
  assert.notEqual(input.handle, calls[3].actions[0].handle, 'foreground preparation handle is not reused for the new background plan');
  assert.equal(calls[beforeInput + 1].actions[0].type, 'observe_window');
});
