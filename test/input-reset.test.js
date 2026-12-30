import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { startService, cli, postJSON, SimDevice } from './helpers.js';

test('agent recovers only a confirmed unsent cleanup refusal and never resends the batch', async () => {
  const svc = await startService();
  const dev = new SimDevice({ baseURL: svc.deviceURL });
  const controls = [];
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect({ capabilities: ['background_preferred_policy_v1', 'input_session_reset_v2'] });
    let verified = false, fail = false;
    dev.ws.on('message', line => {
      const m = JSON.parse(line);
      if (m.type !== 'control.reset_input_session') return;
      controls.push(m);
      if (fail) return dev.send('action.result', { call_id: m.call_id, status: 'error', executed: 0, error: { code: 'input_reset_timeout' } });
      dev.send('action.result', { call_id: m.call_id, status: 'ok', executed: 0, reset: true,
        cleanupVerified: verified, requires_fresh_observation: true, automatic_replay_allowed: false });
    });
    const details = { native_request_ids: [41], blocked: true, delivery_state: 'not_sent', events_posted: 0, reason: 'native_cleanup_unverified', automatic_replay_allowed: false };
    dev.respond = () => ({ status: 'error', executed: 0, action_results: [{ execution: { delivery_state: details.delivery_state } }],
      error: { code: 'native_cleanup_pending', details } });
    const run = async () => (await postJSON(svc.agentURL + '/v1/execute', {
      device: dev.deviceId, action: 'computer.batch', params: { actions: [{ type: 'focus_app', bundle_id: 'test.app' }] },
    }, { 'X-Computer-Remote-Token': svc.token() })).json.body;
    for (const value of [false, true]) {
      verified = value;
      const result = await run();
      assert.equal(result.error.code, 'native_cleanup_pending');
      assert.deepEqual(result.input_reset, { reset: true, cleanupVerified: verified });
      assert.equal(result.automatic_replay_allowed, false);
      assert.equal(result.requires_observation, true);
      assert.equal(controls.at(-1).session_id, dev.requests.at(-1).session_id);
      assert.equal(controls.length, dev.requests.length);
    }
    details.delivery_state = 'unknown';
    assert.equal((await run()).input_reset, undefined);
    details.delivery_state = 'not_sent';
    details.reason = 'input_reset_incomplete';
    assert.equal((await run()).input_reset, undefined);
    assert.equal(controls.length, 2);
    assert.equal(dev.requests.length, 4);
    details.reason = 'native_cleanup_unverified';
    fail = true;
    const refused = await run();
    assert.equal(refused.error.code, 'native_cleanup_pending');
    assert.deepEqual(refused.input_reset, { reset: false, code: 'input_reset_timeout' });
    assert.equal(refused.retry_input, false);
    assert.equal(dev.requests.length, 5);
    assert.equal(controls.length, 3);
    dev.respond = () => ({ status: 'error', executed: 1, error: { code: 'native_cleanup_pending', details } });
    assert.equal((await run()).input_reset, undefined);
    dev.close();
    await dev.closed;
    await dev.connect({ capabilities: ['background_preferred_policy_v1', 'input_session_reset_v1'] });
    dev.respond = () => ({ status: 'error', executed: 0, error: { code: 'native_cleanup_pending', details } });
    assert.equal((await run()).input_reset, undefined);
    assert.equal(controls.length, 3);
    assert.equal(dev.requests.length, 7);
  } finally {
    dev.close();
    await svc.stop();
    fs.rmSync(svc.dir, { recursive: true, force: true });
  }
});
