import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsStrictBackgroundPointer, STRICT_BACKGROUND_POINTER } from '../src/lib/diagnostics.js';
import { resultDiagnostic } from '../src/lib/diagnostics.js';
import { startService, cli, postJSON, SimDevice } from './helpers.js';

const capabilities = ['window_actions_v1', 'app_window_handles_v1', 'window_observation_v1',
  'background_window_click', 'background_window_focus_field', 'background_window_pointer',
  'background_window_open', 'background_window_scroll', 'background_window_key', 'background_window_type_text'];
const bound = type => ({ type: 'act_window', handle: 'h', observation_id: 'o', action: { type, x: 10, y: 20,
  ...(type === 'drag' ? { to_x: 20, to_y: 30 } : {}), ...(type === 'scroll' ? { delta_y: 4 } : {}) } });
const legacy = type => ({ type, bundle_id: 'test.app', pid: 501, window_id: 7001, x: 10, y: 20,
  ...(type === 'background_drag' ? { path: [{ x: 10, y: 20 }, { x: 20, y: 30 }] } : {}) });
const finite = ['click', 'double_click', 'drag', 'focus_field'].map(bound)
  .concat(['background_click', 'background_double_click', 'background_drag'].map(legacy));

test('strict requirement covers finite button intents only, without changing explicit foreground policy', () => {
  for (const action of finite) {
    assert.equal(needsStrictBackgroundPointer([action], 'background_only'), true);
    assert.equal(needsStrictBackgroundPointer([action], 'foreground_allowed'), false);
  }
  for (const action of [bound('move'), bound('scroll'), bound('open'), { type: 'ax_action' },
    { type: 'ax_click' }, { type: 'background_keypress' }, { type: 'background_type' }]) {
    assert.equal(needsStrictBackgroundPointer([action], 'background_only'), false);
  }
});

test('gateway refuses old clients before dispatch and passes policy plus strict cap for upgraded clients', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect({ capabilities });
    const request = (actions, interaction_policy = 'background_only') => postJSON(`${svc.agentURL}/v1/execute`, {
      device: dev.deviceId, action: 'computer.batch', params: { actions,
        ...(interaction_policy ? { interaction_policy } : {}), screenshot_after: false },
    }, { 'X-Computer-Remote-Token': svc.token() });
    for (const action of finite) {
      const before = dev.requests.length;
      const r = await request([{ type: 'list_apps' }, action]);
      assert.equal(r.json.status_code, 426, JSON.stringify({ action, response: r.json }));
      assert.equal(r.json.body.error.details.refusal_reason, 'strict_background_pointer_capability_missing');
      assert.ok(r.json.body.error.missing_capabilities.includes(STRICT_BACKGROUND_POINTER));
      assert.equal(r.json.body.execution.delivery_state, 'not_sent');
      assert.equal(r.json.body.execution.events_posted, 0);
      assert.equal(dev.requests.length, before, 'no batch prefix may reach old client');
    }
    const explicit = await request([bound('click')], 'foreground_allowed');
    assert.equal(explicit.json.status_code, 200);
    assert.ok(!dev.requests.at(-1).required_capabilities.includes(STRICT_BACKGROUND_POINTER));
    assert.equal((await request([bound('move')])).json.status_code, 200);
    assert.equal((await request([bound('scroll')])).json.status_code, 200);
    assert.equal((await request([bound('open')])).json.status_code, 200);
    dev.close(); await dev.closed;
    await dev.connect({ capabilities: [...capabilities, ...Array.from({ length: 32 }, (_, i) => `additional_cap_${i}`), STRICT_BACKGROUND_POINTER] });
    dev.respond = req => ({ status: 'ok', executed: req.actions.length, action_results: [{ type: 'act_window',
      mechanism: 'AXPress', transaction: { route: 'accessibility', ax_actions_attempted: 1 },
      execution: { delivery_state: 'sent', events_posted: 0, cleanup: { completed: true } } }] });
    const positive = await request([bound('click')]);
    assert.equal(positive.json.status_code, 200);
    assert.equal(positive.json.body.action_results[0].mechanism, 'AXPress');
    assert.equal(dev.requests.at(-1).interaction_policy, 'background_only');
    assert.ok(dev.requests.at(-1).required_capabilities.includes(STRICT_BACKGROUND_POINTER));
    dev.respond = () => ({ status: 'error', executed: 0, error: { code: 'background_action_not_supported',
      message: 'DO_NOT_LOG_POINTER_PRIVATE', details: { refusal_reason: 'native_pointer_noninterference_unproven', raw: 'DO_NOT_LOG_POINTER_PRIVATE' } } });
    assert.equal((await request([bound('drag')])).json.body.error.details.refusal_reason, 'native_pointer_noninterference_unproven');
    assert.match(svc.logs(), /strict_background_pointer_capability_missing/);
    assert.match(svc.logs(), /native_pointer_noninterference_unproven/);
    assert.doesNotMatch(svc.logs(), /DO_NOT_LOG_POINTER_PRIVATE/);
  } finally { dev.close(); await svc.stop(); }
});

test('refusal diagnostics allow only known finite-pointer safety reasons', () => {
  assert.equal(resultDiagnostic({ error: { details: { refusal_reason: 'native_pointer_noninterference_unproven' } } }).refusal_reason,
    'native_pointer_noninterference_unproven');
  assert.equal(resultDiagnostic({ error: { details: { refusal_reason: 'raw_secret_path' } } }).refusal_reason, null);
});
