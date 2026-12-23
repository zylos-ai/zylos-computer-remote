import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWindowAction, requiredWindowCapabilities } from '../src/lib/window-actions.js';
import { runWindowTask } from '../src/lib/window-task.js';
import { normalizeAction, interpretExecute } from '../src/lib/actions.js';
import { CaptureOnlyScope } from '../src/lib/capture-only.js';
import { validateActions } from '../src/lib/agent-lane.js';

test('window operations require exact bounded schema across ingress and normalization', () => {
  const actions = [
    { type: 'get_app', bundle_id: 'example.app' },
    { type: 'get_window', bundle_id: 'example.app', pid: 9, window_id: 40 },
    { type: 'get_window', app_handle: 'app:1', window_id: 40 },
    { type: 'observe_window', handle: 'win:1' },
    { type: 'launch_app', bundle_id: 'example.app', activate: false },
    ...[
      { type: 'click', x: 0.5, y: 3 }, { type: 'double_click', x: 0, y: 1 },
      { type: 'focus_field', x: 0.5, y: 3 },
      { type: 'move', x: 2, y: 4 }, { type: 'drag', x: 0, y: 0, to_x: 4, to_y: 5 },
      { type: 'scroll', x: 1, y: 1, delta_y: 3 },
      { type: 'press', key: 'cmd+a' }, { type: 'type', text: 'hello' }, { type: 'paste', text: 'world' },
    ].map(action => ({ type: 'act_window', handle: 'win:1', observation_id: 'obs:1', action })),
  ];
  for (const action of actions) {
    assert.deepEqual(normalizeAction(action), normalizeWindowAction(action));
    assert.equal(validateActions([action], 10), '');
  }
  for (const action of [
    { type: 'launch_app', bundle_id: 'example.app', activate: true },
    { type: 'get_window', bundle_id: 'example.app', pid: 0 },
    { type: 'get_window', bundle_id: 'example.app', app_handle: 'app:1' },
    { type: 'observe_window', handle: '' },
    { type: 'act_window', handle: 'h', observation_id: 'o', action: { type: 'click', x: -1, y: 0 } },
    { type: 'act_window', handle: 'h', observation_id: 'o', action: { type: 'click', x: 1, y: NaN } },
    { type: 'act_window', handle: 'h', observation_id: 'o', action: { type: 'press', key: 'a', pid: 42 } },
    { type: 'act_window', handle: 'h', observation_id: 'o', action: { type: 'focus_app' } },
  ]) {
    assert.throws(() => normalizeAction(action));
    assert.notEqual(validateActions([action], 10), '');
  }
});
test('explicit foreground bound press requires its own capability and preserves the default route', () => {
  const base = { type: 'act_window', handle: 'h', observation_id: 'o', action: { type: 'press', key: 'cmd+shift+g' } };
  for (const delivery_mode of [undefined, 'auto', 'foreground']) {
    const a = { ...base, action: { ...base.action, ...(delivery_mode === undefined ? {} : { delivery_mode }) } };
    assert.deepEqual(normalizeAction(a), a);
    assert.equal(validateActions([a], 10), '');
    const caps = requiredWindowCapabilities([a]);
    assert.ok(caps.includes(delivery_mode === 'foreground' ? 'foreground_window_key_v1' : 'background_window_key'));
    assert.equal(caps.includes(delivery_mode === 'foreground' ? 'background_window_key' : 'foreground_window_key_v1'), false);
  }
  for (const delivery_mode of [null, true, {}, 'background', 'global']) assert.throws(() => normalizeAction({ ...base, action: { ...base.action, delivery_mode } }));
});

test('focus_field is an explicit window-only operation with no caller button or modifier override', () => {
  const base = { type: 'act_window', handle: 'h', observation_id: 'o', action: { type: 'focus_field', x: 1, y: 2 } };
  assert.deepEqual(normalizeAction(base), base);
  for (const action of [
    { type: 'focus_field', x: 1, y: 2 },
    ...[{ button: 'left' }, { button: 'right' }, { modifiers: ['cmd'] }, { flags: 0 },
      { focus_proof: 'window' }, { x: -1 }, { y: Infinity }, { x: 1e8 }]
      .map(extra => ({ ...base, action: { ...base.action, ...extra } })),
  ]) {
    assert.throws(() => normalizeAction(action));
    assert.notEqual(validateActions([action], 10), '');
  }
  assert.equal(normalizeAction({ ...base, action: { type: 'click', x: 1, y: 2 } }).action.type, 'click');
  assert.equal(normalizeAction({ ...base, action: { type: 'double_click', x: 1, y: 2 } }).action.type, 'double_click');
});
test('observation images are private files, while identity and receipts survive', () => {
  const out = interpretExecute({ status_code: 200, body: { status: 'ok', app_handle: 'a', window_handle: 'w',
    observation: { observation_id: 'o', geometry: { width: 40 }, screenshot: { b64: 'U0VDUkVU', width: 40, height: 30 } },
    action_results: [{ delivery: 'posted', verified: false }],
  } }, { save: () => '/private/shot.png' });
  assert.equal(out.observation.screenshot.path, '/private/shot.png');
  assert.equal(out.observation.observation_id, 'o');
  assert.equal(out.window_handle, 'w');
  assert.equal(out.action_results[0].verified, false);
  assert.ok(!JSON.stringify(out).includes('U0VDUkVU'));
});
test('Agent loop verifies fresh observations and never equates delivery with completion', async () => {
  let n = 0; const sent = [];
  const out = await runWindowTask({ handle: 'w', maxSteps: 3,
    observe: async () => ({ observation_id: 'o' + n, done: n === 2 }),
    verify: async ({ observation }) => ({ status: observation.done ? 'passed' : 'pending' }),
    plan: async () => ({ type: 'click', x: 1, y: 2 }),
    act: async (a) => { sent.push(a); n++; return { status: 'ok', executed: 1 }; },
  });
  assert.equal(out.verified, true); assert.equal(out.steps, 2);
  assert.deepEqual(sent.map(a => a.observation_id), ['o0', 'o1']);
});
test('Agent loop stops uncertain writes and only replans explicit stale zero-delivery refusal', async () => {
  for (const receipt of [{ status: 'error', executed: 1, error: { code: 'delivery_uncertain' } },
    { status: 'paused', executed: 0 }, { status: 'error', error: { code: 'stale_observation' } }]) {
    let calls = 0;
    const out = await runWindowTask({ handle: 'w', observe: async () => ({ observation_id: 'o' }),
      verify: async () => ({ status: 'pending' }), plan: async () => ({ type: 'press', key: 'enter' }),
      act: async () => { calls++; return receipt; } });
    assert.equal(out.task_status, 'blocked'); assert.equal(calls, 1);
  }
  let attempts = 0;
  const out = await runWindowTask({ handle: 'w', maxSteps: 2, observe: async () => ({ observation_id: 'o' + attempts }),
    verify: async () => ({ status: 'pending' }), plan: async () => ({ type: 'click', x: 1, y: 2 }),
    act: async () => { attempts++; return { status: 'error', executed: 0, error: { code: 'stale_observation' } }; } });
  assert.equal(out.task_status, 'budget_exhausted'); assert.equal(attempts, 2);
});
test('Agent cancellation before execution emits no mutation', async () => {
  const c = new AbortController();
  let calls = 0;
  const out = await runWindowTask({ handle: 'w', signal: c.signal, observe: async () => ({ observation_id: 'o' }),
    verify: async () => ({ status: 'pending' }), plan: async () => { c.abort(); return { type: 'click' }; },
    act: async () => { calls++; } });
  assert.equal(out.task_status, 'cancelled'); assert.equal(calls, 0);
});


test('window contract preserves supported mouse buttons and matches native key bound', () => {
  const wrap = action => ({ type: 'act_window', handle: 'h', observation_id: 'o', action });
  for (const type of ['click', 'double_click', 'drag']) {
    const action = { type, x: 1, y: 2, ...(type === 'drag' ? { to_x: 3, to_y: 4 } : {}), button: 'right' };
    assert.deepEqual(normalizeWindowAction(wrap(action)).action, action);
    assert.throws(() => normalizeWindowAction(wrap({ ...action, button: 'extra' })));
  }
  assert.doesNotThrow(() => normalizeWindowAction(wrap({ type: 'press', key: 'a'.repeat(128) })));
  assert.throws(() => normalizeWindowAction(wrap({ type: 'press', key: 'a'.repeat(129) })));
  assert.deepEqual(requiredWindowCapabilities([wrap({ type: 'focus_field', x: 1, y: 2 })]),
    ['window_actions_v1', 'app_window_handles_v1', 'window_observation_v1', 'background_window_focus_field']);
  assert.deepEqual(requiredWindowCapabilities([{ type: 'get_app', bundle_id: 'example.app' }]), ['app_window_handles_v1']);
});

test('local capture-only contract accepts diagnostic requests and prevents input on bound handles', () => {
  for (const action of [{ type: 'get_window', bundle_id: 'fixture.app' }, { type: 'observe_window', handle: 'bound' }]) {
    const request = { ...action, capture_only: true };
    assert.ok(requiredWindowCapabilities([request]).includes('exact_window_capture_only_v1'));
    assert.deepEqual(normalizeAction(request), request);
    assert.equal(validateActions([request], 10), '');
  }
  const scope = new CaptureOnlyScope();
  const connection = {};
  const session = 'session';
  const bind = { type: 'get_window', bundle_id: 'fixture.app', capture_only: true };
  const state = scope.state(connection, session);
  assert.throws(() => scope.accept(connection, session, [bind], { status: 'ok', window_handle: { handle: 'bound' } }, state), /Malformed capture-only/);
  const result = {
    status: 'ok',
    window_handle: { handle: 'bound', capture_only: true, input_authority: false, diagnostic_only: true },
    task_continuation: { current_resource_mutation_allowed: false, automatic_replay_allowed: false, foreground_escalation: 'forbidden' },
  };
  assert.equal(scope.accept(connection, session, [bind], result, state), result);
  assert.throws(() => scope.prepare(connection, session, [{ type: 'act_window', handle: 'bound' }]), /cannot accept input/);
  assert.deepEqual(scope.prepare(connection, session, [{ type: 'observe_window', handle: 'bound' }]), [{ type: 'observe_window', handle: 'bound', capture_only: true }]);
});

test('explicit native input is negotiated only on bound click and text actions', () => {
  const base = { type: 'act_window', handle: 'h', observation_id: 'o' };
  for (const action of [{ type: 'click', x: 1, y: 2 }, { type: 'double_click', x: 1, y: 2 }, { type: 'type', text: 'suffix' }]) {
    const request = { ...base, action: { ...action, input_method: 'native' } };
    assert.deepEqual(normalizeAction(request), request);
    assert.equal(validateActions([request], 10), '');
    assert.ok(requiredWindowCapabilities([request]).includes('background_window_native_input_v1'));
    assert.ok(!requiredWindowCapabilities([{ ...base, action }]).includes('background_window_native_input_v1'));
    assert.throws(() => normalizeAction({ ...base, action: { ...action, input_method: 'auto' } }));
  }
  assert.throws(() => normalizeAction({ ...base, action: { type: 'open', x: 1, y: 2, input_method: 'native' } }));
});

test('top-level input_method is rejected before legacy action normalization or dispatch', () => {
  for (const action of [
    { type: 'click', x: 1, y: 2 },
    { type: 'double_click', x: 1, y: 2 },
    { type: 'type', text: 'remaining text' },
    { type: 'click', element: 1 },
  ]) {
    assert.doesNotThrow(() => normalizeAction(action));
    assert.equal(validateActions([action], 10), '');
    for (const input_method of ['native', null]) {
      const request = { ...action, input_method };
      assert.throws(() => normalizeAction(request), /input_method belongs inside a bound act_window action/);
      assert.match(validateActions([request], 10), /input_method belongs inside a bound act_window action/);
    }
  }
});

test('visual feedback survives normalization and requires capability before dispatch', () => {
  const observe = { type: 'observe_window', handle: 'w', visual_feedback: true };
  const act = { type: 'act_window', handle: 'w', observation_id: 'o', action: { type: 'press', key: 'enter' }, visual_feedback: true };
  for (const action of [observe, act]) {
    assert.deepEqual(normalizeAction(action), action);
    assert.equal(validateActions([action], 10), '');
    assert.ok(requiredWindowCapabilities([action]).includes('window_visual_feedback_v1'));
    assert.throws(() => normalizeAction({ ...action, visual_feedback: false }));
  }
  for (const action of [{ type: 'click', x: 1, y: 1 }, { type: 'get_window', bundle_id: 'test.app' }]) {
    assert.throws(() => normalizeAction({ ...action, visual_feedback: true }));
    assert.notEqual(validateActions([{ ...action, visual_feedback: true }], 10), '');
  }
});
