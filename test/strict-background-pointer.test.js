import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startService, cli, postJSON, SimDevice } from './helpers.js';

test('removed policies refuse the entire batch before dispatch instead of weakening no-activation', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect();
    for (const interaction_policy of ['background_only', 'foreground_allowed']) {
      const initial = dev.requests.length;
      const response = await postJSON(`${svc.agentURL}/v1/execute`, {
        device: dev.deviceId, action: 'computer.batch', params: { interaction_policy,
          actions: [{ type: 'list_apps' }, { type: 'focus_app', bundle_id: 'test.app' }], screenshot_after: false },
      }, { 'X-Computer-Remote-Token': svc.token() });
      assert.equal(response.json.status_code, 400);
      assert.equal(response.json.body.error, 'invalid_interaction_policy');
      assert.equal(dev.requests.length, initial);
    }
    const accepted = await cli(svc, ['act', '[{"type":"focus_app","bundle_id":"test.app"}]']);
    assert.equal(accepted.code, 0);
    assert.equal(dev.requests.at(-1).interaction_policy, 'background_preferred');
    assert.equal(dev.requests.at(-1).required_capabilities.includes('strict_background_pointer_v1'), false);
  } finally { dev.close(); await svc.stop(); }
});
