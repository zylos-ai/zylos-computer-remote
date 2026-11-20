import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeWindowAction, requiredWindowCapabilities, hasWindowMutation,
  NEW_INSTANCE_LAUNCH_CAPABILITY as capability } from '../src/lib/window-actions.js';
import { normalizeAction } from '../src/lib/actions.js';
import { validateActions } from '../src/lib/agent-lane.js';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { startService, cli, SimDevice, postJSON } from './helpers.js';

const plain = { type: 'launch_app', bundle_id: 'org.openmax.fixture.newinstance', activate: false };
const independent = { ...plain, new_instance: true };
const oldCapabilities = ['background_preferred_policy_v1', 'inactive_launch_v1'];

test('new instance is an explicit boolean launch option; false and omission retain existing defaults', () => {
  assert.deepEqual(normalizeWindowAction(plain), plain);
  assert.deepEqual(normalizeWindowAction({ ...plain, new_instance: false }), plain);
  assert.deepEqual(normalizeAction(independent), independent);
  assert.equal(validateActions([independent], 10), '');
  assert.equal(hasWindowMutation([independent]), true);
  assert.deepEqual(requiredWindowCapabilities([independent]), ['inactive_launch_v1', capability]);
  assert.deepEqual(requiredWindowCapabilities([plain]), ['inactive_launch_v1']);
  assert.deepEqual(requiredWindowCapabilities([{ ...plain, new_instance: false }]), ['inactive_launch_v1']);
  for (const value of [null, 0, 1, 'true', 'false', {}, []]) {
    const bad = { ...plain, new_instance: value };
    assert.throws(() => normalizeAction(bad), /new_instance must be a boolean/);
    assert.match(validateActions([bad], 10), /new_instance must be a boolean/);
  }
  for (const bad of [
    { ...independent, activate: true },
    { ...independent, activate: undefined },
    { type: 'get_app', bundle_id: plain.bundle_id, new_instance: true },
    { type: 'get_window', bundle_id: plain.bundle_id, new_instance: true },
    { type: 'observe_window', handle: 'h', new_instance: true },
    { type: 'act_window', handle: 'h', observation_id: 'o', action: { type: 'press', key: 'enter', new_instance: true } },
  ]) {
    assert.throws(() => normalizeAction(bad));
    assert.notEqual(validateActions([bad], 10), '');
  }
});

test('Hub rechecks new-instance capability after reconnect and refuses the entire batch before any prefix dispatch', async () => {
  const sent = [];
  const ws = { readyState: 1, send: value => sent.push(value), close() {}, terminate() {} };
  const hub = new Hub({ callTimeoutMs: 100 }, { info() {} });
  const old = new DeviceConn(ws, 'device');
  old.capabilities = [...oldCapabilities, capability];
  hub.register(old);
  const prepared = [{ type: 'click', x: 1, y: 1 }, independent];
  const replacement = new DeviceConn(ws, 'device');
  replacement.capabilities = oldCapabilities;
  hub.register(replacement);
  const result = await hub.dispatch('device', { call_id: 'new-launch', actions: prepared });
  assert.equal(result.error, 'capability_unavailable');
  assert.deepEqual(result.missing_capabilities, [capability]);
  assert.equal(result.dispatch_state, 'not_sent');
  assert.equal(sent.length, 0);
  assert.equal(replacement.pending.size, 0);
});

test('public API and CLI preserve explicit new-instance requests only for capable clients without fallback', async () => {
  const svc = await startService();
  const device = new SimDevice({ baseURL: svc.deviceURL });
  const api = actions => postJSON(svc.agentURL + '/v1/execute', {
    action: 'computer.batch', params: { actions, screenshot_after: false },
  }, { 'X-Computer-Remote-Token': svc.token() });
  try {
    await device.pair((await cli(svc, ['pair-code'])).json.code);
    await device.connect({ capabilities: oldCapabilities });
    const refused = await cli(svc, ['act', JSON.stringify([{ type: 'click', x: 1, y: 1 }, independent]), '--no-screenshot']);
    assert.equal(refused.code, 2);
    assert.match(JSON.stringify(refused.json), /inactive_new_instance_launch_v1/);
    assert.equal(device.requests.length, 0, 'No earlier mutation prefix dispatched');
    const rawRefused = await api([independent]);
    assert.equal(rawRefused.json.status_code, 426);
    assert.equal(device.requests.length, 0);
    const compatible = await api([{ ...plain, new_instance: false }]);
    assert.equal(compatible.json.status_code, 200);
    assert.deepEqual(device.requests.at(-1).actions, [plain]);
    assert.equal(device.requests.at(-1).required_capabilities.includes(capability), false);
    device.close();
    await device.closed;
    await device.connect({ capabilities: [...oldCapabilities, capability] });
    const launched = await cli(svc, ['act', JSON.stringify([independent]), '--no-screenshot']);
    assert.equal(launched.code, 0, launched.stdout + launched.stderr);
    assert.deepEqual(device.requests.at(-1).actions, [independent]);
    assert.ok(device.requests.at(-1).required_capabilities.includes(capability));
    assert.equal(device.requests.at(-1).actions[0].activate, false);
    const before = device.requests.length;
    const invalid = await api([{ ...plain, new_instance: 'true' }]);
    assert.equal(invalid.json.status_code, 400);
    assert.equal(device.requests.length, before);
  } finally { device.close(); await svc.stop(); }
});
