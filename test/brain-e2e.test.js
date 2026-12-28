// Brain end-to-end: real service + JS simulated Mac + mock Zylos Core infer server.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startService, cli, SimDevice, sleep, postJSON } from './helpers.js';
import { INFER_PATH } from '../src/lib/brain/model.js';

const CAPS = ['background_preferred_policy_v1', 'semantic_snapshot', 'semantic_action', 'snapshot_refs',
  'window_actions_v1', 'app_window_handles_v1', 'window_observation_v1', 'background_window_key', 'background_window_click', 'background_window_scroll'];
const APP = 'org.fixture.notes';

function simApp(device) {
  const state = { value: '', snap: 0, obs: 0, pressed: [] };
  const nodes = () => [
    { ref: `ax:${state.snap}:0`, role: 'AXWindow', title: 'Fixture', depth: 0 },
    { ref: `ax:${state.snap}:1`, role: 'AXTextField', title: 'Message', value: state.value, depth: 1 },
    { ref: `ax:${state.snap}:2`, role: 'AXButton', title: 'Send', depth: 1 },
  ];
  const snapshot = () => ({ snapshot_id: ++state.snap, target: { bundle_id: APP, pid: 42, window_id: 'axw:42:0', cg_window_id: 7 }, complete: true, nodes: nodes() });
  device.respond = (req) => {
    const a = req.actions[0];
    if (a.type === 'ax_snapshot') return { status: 'ok', executed: 1, ax_snapshot: snapshot() };
    if (a.type === 'ax_type') { state.value += a.text; return { status: 'ok', executed: 1, post_ax_snapshot: snapshot() }; }
    if (a.type === 'get_window') return { status: 'ok', executed: 1, window_handle: { handle: 'wh-1', target: { bundle_id: APP, pid: 42, window_id: 7 } } };
    if (a.type === 'observe_window') return { status: 'ok', executed: 1, observation: { observation_id: `ob-${++state.obs}`, visual_actionable: true } };
    if (a.type === 'act_window') { state.pressed.push(a.action); return { status: 'ok', executed: 1 }; }
    return { status: 'error', executed: 0, error: { code: 'bad_request' } };
  };
  return state;
}

async function mockCore(handler) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    seen.push({ url: req.url, component: req.headers['x-zylos-component'], body: JSON.parse(body) });
    const out = await handler(seen.at(-1));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, text: JSON.stringify(out), json: out }));
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-'));
  fs.mkdirSync(path.join(root, 'sock'));
  await new Promise(r => server.listen(path.join(root, 'sock', 'dashboard.sock'), r));
  return { root, seen, async close() {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  } };
}

const PLAN = { actions: [{ type: 'type', element: 1, text: 'hello' }, { type: 'key', key: 'return' }],
  expected_result: 'Message shows hello', verify: { name: 'Message', value_equals: 'hello' } };

test('brain e2e: one Core infer call types hello + return through the real gateway, verified from AX', async t => {
  let gate, release;
  const core = await mockCore(async ({ body }) => { if (gate) await gate; return body.messages[0].content[0].text.includes('Goal: wait') ? { ask_user: 'Which?' } : PLAN; });
  t.after(() => core.close());
  const svc = await startService({ ZYLOS_DIR: core.root, COMPUTER_REMOTE_BRAIN_MODEL: 'fixture-vision', COMPUTER_REMOTE_BRAIN_USER_TIMEOUT_MS: '60000' });
  const device = new SimDevice({ baseURL: svc.deviceURL });
  const headers = { 'X-Computer-Remote-Token': svc.token() };
  try {
    assert.equal((await device.pair((await cli(svc, ['pair-code'])).json.code)).status, 200);
    assert.ok((await device.connect({ capabilities: CAPS })).authOK);
    await sleep(30);
    const state = simApp(device);

    // dry_run: observe + plan, zero input.
    const dry = await cli(svc, ['brain', 'start', '--goal', 'type hello into Message and press return', '--app', APP, '--dry-run', '--wait']);
    assert.equal(dry.code, 0, dry.stderr);
    assert.equal(dry.json.state, 'planned');
    assert.equal(dry.json.proposal.actions.length, 2);
    assert.equal(device.requests.filter(r => ['ax_type', 'act_window'].includes(r.actions[0].type)).length, 0);

    // background run.
    const run = await cli(svc, ['brain', 'start', '--goal', 'type hello into Message and press return', '--app', APP, '--window', '7', '--wait']);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.json.state, 'passed', JSON.stringify(run.json));
    assert.equal(run.json.counters.model_calls, 1);
    assert.equal(run.json.target.window_id, 7);
    assert.equal(run.json.goal_verified.by, 'local_ax');
    assert.equal(state.value, 'hello');
    assert.deepEqual(state.pressed, [{ type: 'press', key: 'return' }]);
    const typed = device.requests.find(r => r.actions[0].type === 'ax_type');
    assert.match(typed.actions[0].ref, /^ax:\d+:1$/, 'element index resolved to the Mac ref by the gateway');
    assert.equal(core.seen.length, 2);
    assert.equal(core.seen[1].url, INFER_PATH);
    assert.equal(core.seen[1].component, 'computer-remote');
    assert.equal(core.seen[1].body.provider, 'core');
    assert.equal(core.seen[1].body.model, 'fixture-vision');
    assert.equal(core.seen[1].body.messages[0].content.length, 1, 'elements-only: no image sent');
    assert.doesNotMatch(svc.logs(), /hello/, 'typed text never logged');
    assert.match(svc.logs(), /brain \{"event":"step"/);

    // waiting_user -> answer cancel; one task per device; stop.
    const ask = await postJSON(`${svc.agentURL}/v1/brain/tasks`, { goal: 'wait for me', target_app: APP }, headers);
    assert.equal(ask.status, 200);
    let st = (await cli(svc, ['brain', 'status', ask.json.task_id, '--wait'])).json;
    assert.equal(st.state, 'waiting_user');
    assert.equal(st.question.text, 'Which?');
    const busy = await postJSON(`${svc.agentURL}/v1/brain/tasks`, { goal: 'x', target_app: APP }, headers);
    assert.equal(busy.status, 409);
    assert.equal(busy.json.error, 'device_busy');
    const ans = await cli(svc, ['brain', 'answer', ask.json.task_id, 'cancel']);
    assert.equal(ans.code, 0, ans.stderr);
    st = (await cli(svc, ['brain', 'status', ask.json.task_id, '--wait'])).json;
    assert.equal(st.state, 'cancelled');

    // stop while the model is thinking: zero input.
    gate = new Promise(r => { release = r; });
    const before = device.requests.filter(r => ['ax_type', 'act_window'].includes(r.actions[0].type)).length;
    const slow = await postJSON(`${svc.agentURL}/v1/brain/tasks`, { goal: 'type hello again', target_app: APP }, headers);
    for (let i = 0; i < 100 && core.seen.length < 4; i++) await sleep(20);
    const stopped = await cli(svc, ['brain', 'stop', slow.json.task_id]);
    assert.equal(stopped.json.state, 'cancelled');
    release();
    await sleep(100);
    assert.equal(device.requests.filter(r => ['ax_type', 'act_window'].includes(r.actions[0].type)).length, before);
    gate = null;

    const unknown = await cli(svc, ['brain', 'status', 'nope']);
    assert.notEqual(unknown.code, 0);
  } finally {
    release?.();
    device.close();
    await svc.stop();
    fs.rmSync(svc.dir, { recursive: true, force: true });
  }
});

test('brain e2e: without a configured model only the fast path runs; others fail with model_unavailable', async () => {
  const svc = await startService({ COMPUTER_REMOTE_BRAIN_MODEL: '' });
  const device = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await device.pair((await cli(svc, ['pair-code'])).json.code);
    assert.ok((await device.connect({ capabilities: CAPS })).authOK);
    await sleep(30);
    const state = simApp(device);
    const fast = await cli(svc, ['brain', 'start', '--goal', 'press escape', '--app', APP, '--wait']);
    assert.equal(fast.json.state, 'passed', JSON.stringify(fast.json));
    assert.equal(fast.json.counters.model_calls, 0);
    assert.equal(fast.json.ledger[0].gate.verdict, 'allow');
    assert.deepEqual(state.pressed, [{ type: 'press', key: 'escape' }]);
    const slow = await cli(svc, ['brain', 'start', '--goal', 'reply to the latest email', '--app', APP, '--wait']);
    assert.equal(slow.json.state, 'failed');
    assert.equal(slow.json.reason, 'model_unavailable');
  } finally {
    device.close();
    await svc.stop();
    fs.rmSync(svc.dir, { recursive: true, force: true });
  }
});

test('Stop during the final window observation prevents key dispatch', async () => {
  const { BrainTask } = await import('../src/lib/brain/task.js');
  const { createLaneDevice } = await import('../src/lib/brain/lane-device.js');
  const target = { bundle_id: APP, pid: 42, window_id: 7 };
  const mock = {};
  const state = simApp(mock);
  let task, stopping;
  const execute = async ({ params }) => {
    if (params.actions[0].type === 'observe_window') stopping = task.stop();
    return { status_code: 200, body: mock.respond(params) };
  };
  const device = createLaneDevice({ execute, device: 'mock', target });
  task = new BrainTask({ id: 'stop-test', goal: 'press escape', target, deviceId: 'mock', device });
  const result = await task.start();
  await stopping;
  assert.equal(result.state, 'cancelled');
  assert.equal(result.counters.dispatched, 0);
  assert.deepEqual(state.pressed, []);
});
