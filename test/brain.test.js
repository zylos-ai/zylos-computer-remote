import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BrainTask, DEFAULT_LIMITS } from '../src/lib/brain/task.js';
import { createScriptedModel, createCoreModel, coreModelConfig, INFER_PATH } from '../src/lib/brain/model.js';
import { makeMapping, imageToWindow } from '../src/lib/brain/coords.js';
import { parsePlan } from '../src/lib/brain/plan.js';
import { ruleCheck, riskWord } from '../src/lib/brain/gate.js';
import { matchFastPath } from '../src/lib/brain/fast-path.js';
import { classifyReceipt, createLaneDevice } from '../src/lib/brain/lane-device.js';
import { createBrainService } from '../src/lib/brain/service.js';

const TARGET = { bundle_id: 'test.app' };
const baseNodes = () => [
  { role: 'AXWindow', title: 'Test' },
  { role: 'AXTextField', title: 'Message', value: '' },
  { role: 'AXButton', title: 'Send' },
  { role: 'AXButton', title: 'Search' },
  { role: 'AXSecureTextField', title: 'Secret', is_secure: true },
];

class FakeDevice {
  constructor({ nodes = baseNodes(), image = null, target = { bundle_id: 'test.app', pid: 42, window_id: 7 }, now = Date.now } = {}) {
    this.nodes = nodes; this.image = image; this.target = target; this.now = now;
    this.acts = []; this.observes = []; this.snap = 0;
    this.receipt = null; // (step, dev) => receipt | Promise | undefined
  }
  async observe({ image }) {
    this.observes.push({ image });
    const obs = { at: this.now(), snapshot_id: ++this.snap, target: { ...this.target }, nodes: structuredClone(this.nodes) };
    if (image && this.image) {
      obs.image = { b64: this.image.b64 ?? 'eA==', mime: 'image/png', width: this.image.width, height: this.image.height };
      obs.observation_id = `obs-${this.snap}`;
      obs.mapping = makeMapping({ image_width: this.image.width, image_height: this.image.height, screenshot_scale: this.image.scale ?? 1 });
    }
    return obs;
  }
  async act(step) {
    this.acts.push(step);
    if (this.receipt) { const r = await this.receipt(step, this); if (r) return r; }
    if (step.kind === 'element') {
      const n = this.nodes[step.element];
      if (step.op === 'type') n.value = (n.value || '') + step.text;
      if (step.op === 'set_value') n.value = step.value;
      if (step.op === 'press' && n.title === 'Search') this.nodes.push({ role: 'AXStaticText', value: 'Results' });
    }
    return { delivery: 'delivered', executed: 1 };
  }
}

const instantSleep = (log = []) => async (ms, signal) => { log.push(ms); if (signal?.aborted) throw Object.assign(new Error('a'), { name: 'AbortError' }); };
function makeTask({ device = new FakeDevice(), model = null, goal = 'type hello into message and press return', mode = 'background', limits = {}, sleep, now } = {}) {
  const task = new BrainTask({ id: 't1', goal, target: TARGET, mode, device, model, limits, sleep: sleep || instantSleep(), ...(now ? { now } : {}) });
  return { task, device, model };
}
const delivered = (dev) => dev.acts.length;
const until = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timeout'); await new Promise(r => setTimeout(r, 5)); } };

const HELLO_PLAN = { actions: [{ type: 'type', element: 1, text: 'hello' }, { type: 'key', key: 'return' }],
  expected_result: 'message field shows hello', verify: { name: 'Message', value_equals: 'hello' } };

// ---------------------------------------------------------------- acceptance

test('element path: type hello + return in ONE model call, value read back, local verification passes', async () => {
  const model = createScriptedModel([HELLO_PLAN]);
  const { task, device } = makeTask({ model });
  const v = await task.start();
  assert.equal(v.state, 'passed', JSON.stringify(v));
  assert.equal(v.reason, 'goal_verified');
  assert.deepEqual(v.goal_verified, { by: 'local_ax', check: 'ax_verified' });
  assert.equal(model.calls.length, 1);
  assert.equal(model.calls[0].image, false, 'usable AX list => elements-only, no image');
  assert.deepEqual(device.acts.map(a => a.kind), ['element', 'key']);
  assert.equal(device.nodes[1].value, 'hello');
  assert.equal(v.ledger[0].local, 'value_read_back');
  assert.equal(v.ledger[0].delivery, 'delivered');
  assert.equal(v.ledger[0].changed, true);
  // Evidence and telemetry never carry typed text.
  assert.doesNotMatch(JSON.stringify(v), /hello/);
  assert.equal(v.ledger[0].action.text_len, 5);
  assert.ok(Number.isFinite(v.ledger[0].timings_ms.dispatch) && Number.isFinite(v.ledger[0].timings_ms.verify));
  assert.ok(Number.isFinite(v.rounds[0].infer_ms) && Number.isFinite(v.rounds[0].observe_ms));
});

test('malformed / oversized model output: zero dispatch, bounded by no-progress budget', async () => {
  const model = createScriptedModel(['not json {', 'x'.repeat(20000)]);
  const { task, device } = makeTask({ model, limits: { maxNoProgress: 2 } });
  const v = await task.start();
  assert.equal(v.state, 'budget_exhausted');
  assert.equal(v.reason, 'no_progress');
  assert.equal(delivered(device), 0);
  assert.equal(model.calls.length, 2);
  assert.match(model.calls[1].expected, /rejected: plan is not valid JSON/);
});

test('cross-window / unauthorized proposals: zero dispatch', async () => {
  for (const bad of [
    { actions: [{ type: 'press', element: 3, window_id: 9 }], expected_result: 'x' },
    { actions: [{ type: 'press', element: 3, bundle_id: 'other.app' }], expected_result: 'x' },
    { actions: [{ type: 'key', key: 'cmd+q' }], expected_result: 'x' },
    { actions: [{ type: 'shell', cmd: 'rm -rf /' }], expected_result: 'x' },
    { actions: [{ type: 'click', x: 1, y: 1 }], expected_result: 'no image was sent' },
    { actions: [{ type: 'press', element: 99 }], expected_result: 'x' },
  ]) {
    const model = createScriptedModel([bad, bad]);
    const { task, device } = makeTask({ model, limits: { maxNoProgress: 2 } });
    const v = await task.start();
    assert.equal(delivered(device), 0, JSON.stringify(bad));
    assert.equal(v.state, 'budget_exhausted');
  }
  // Element that belongs to another app's window -> gate deny.
  const dev = new FakeDevice();
  dev.nodes[3] = { role: 'AXButton', title: 'Search', bundle_id: 'other.app' };
  const model = createScriptedModel([{ actions: [{ type: 'press', element: 3 }], expected_result: 'x' }, { actions: [{ type: 'press', element: 3 }], expected_result: 'x' }]);
  const { task } = makeTask({ device: dev, model });
  const v = await task.start();
  assert.equal(delivered(dev), 0);
  assert.equal(v.ledger[0].gate.reason, 'cross_window');
  // The window changes identity while the model thinks: the Mac refuses the
  // stale ref (nothing sent), the re-observation sees another window -> blocked.
  const moved = new FakeDevice();
  moved.receipt = (step, d) => d.target.pid !== 42 ? { delivery: 'stale', executed: 0, error_code: 'stale_ref' } : undefined;
  const m2 = createScriptedModel([() => { moved.target = { bundle_id: 'test.app', pid: 99, window_id: 7 }; return HELLO_PLAN; }]);
  const r2 = await makeTask({ device: moved, model: m2 }).task.start();
  assert.equal(r2.state, 'blocked');
  assert.equal(r2.reason, 'window_changed');
  assert.equal(r2.counters.dispatched, 0);
  assert.equal(r2.ledger[0].delivery, 'stale');
});

test('stale observation: a pixel action after its observation was consumed is refused locally', async () => {
  const dev = new FakeDevice({ nodes: [{ role: 'AXWindow', title: 'Canvas' }], image: { width: 200, height: 100, scale: 1 } });
  dev.receipt = (step, d) => { if (step.kind === 'pointer') d.nodes.push({ role: 'AXStaticText', value: `clicked ${d.acts.length}` }); };
  const model = createScriptedModel([{ actions: [{ type: 'click', x: 10, y: 10 }, { type: 'click', x: 20, y: 20 }], expected_result: 'x' }, { done: true }]);
  const { task } = makeTask({ device: dev, model, goal: 'click the two dots' });
  const v = await task.start();
  assert.equal(dev.acts.length, 1, 'second click must not be sent on a consumed observation');
  assert.equal(v.ledger[1].gate.reason, 'stale_observation');
  assert.equal(v.ledger[1].delivery, 'not_sent');
  assert.equal(model.calls[0].image, true, 'no usable AX => screenshot sent');
  assert.equal(v.state, 'passed');
});

test('slow pixel plans use a fresh id only if the image and AX still match', async () => {
  for (const change of [null, 'image', 'ax']) {
    let time = 0;
    const now = () => time;
    const device = new FakeDevice({ now, nodes: [{ role: 'AXWindow', title: 'Canvas' }],
      image: { width: 200, height: 100, scale: 1 } });
    const model = createScriptedModel([() => {
      time += 20_000;
      if (change === 'image') device.image.b64 = 'eQ==';
      if (change === 'ax') device.nodes.push({ role: 'AXStaticText', value: 'Canvas updated' });
      return { actions: [{ type: 'click', x: 10, y: 10 }], expected_result: 'point clicked' };
    }, { done: true }]);
    const { task } = makeTask({ device, model, now, goal: 'click a dot on the canvas' });
    const view = await task.start();
    assert.equal(view.state, 'passed');
    assert.equal(device.acts.length, change ? 0 : 1, change ?? 'unchanged');
    if (change) {
      assert.equal(view.ledger[0].gate.reason, 'stale_observation');
      assert.match(model.calls[1].expected, /replan on the new observation/);
      assert.equal(model.calls[1].image, true);
    } else {
      assert.equal(device.acts[0].observation_id, 'obs-3');
      assert.equal(view.ledger[0].delivery, 'delivered');
    }
  }
});

test('a slow plan cannot reuse its pixel point after earlier input even when the scene is unchanged', async () => {
  let time = 0;
  const now = () => time;
  const device = new FakeDevice({ now, nodes: [{ role: 'AXWindow', title: 'Canvas' }],
    image: { width: 200, height: 100, scale: 1 } });
  const model = createScriptedModel([() => {
    time += 20_000;
    return { actions: [{ type: 'key', key: 'escape' }, { type: 'click', x: 10, y: 10 }],
      expected_result: 'dismiss and click a dot' };
  }, { done: true }]);
  const { task } = makeTask({ device, model, now, goal: 'dismiss the overlay and click a dot' });
  const view = await task.start();
  assert.deepEqual(device.acts, [{ kind: 'key', key: 'escape' }]);
  assert.equal(view.ledger[1].gate.reason, 'stale_observation');
  assert.equal(view.ledger[1].delivery, 'not_sent');
  assert.equal(model.calls[1].image, true, 'the next plan receives a newly captured frame');
});

test('a slow key plan checks a newly focused irreversible control before activation', async () => {
  let time = 0;
  const now = () => time;
  const device = new FakeDevice({ now, nodes: [
    { role: 'AXButton', title: 'Search', focused: true },
    { role: 'AXButton', title: 'Delete' },
  ] });
  const model = createScriptedModel([() => {
    device.nodes[0].focused = false;
    device.nodes[1].focused = true;
    time += 20_000;
    return { actions: [{ type: 'key', key: 'return' }], expected_result: 'search opened' };
  }, { done: true }]);
  const { task } = makeTask({ device, model, now, goal: 'open the search form' });
  const done = task.start();
  try {
    await until(() => task.state !== 'running');
    assert.equal(task.state, 'waiting_user');
    assert.equal(task.view().question.reason, 'risk_word_target:delete');
    assert.equal(delivered(device), 0);
    task.answer({ decision: 'cancel' });
    assert.equal((await done).reason, 'user_cancelled');
  } finally {
    await task.stop();
  }
});

test('approval to activate a focused control does not authorize a different control', async () => {
  const device = new FakeDevice({ nodes: [
    { role: 'AXButton', title: 'Delete', focused: true },
    { role: 'AXButton', title: 'Cancel' },
  ] });
  const model = createScriptedModel([
    { actions: [{ type: 'key', key: 'return' }], expected_result: 'item removed' },
    { done: true },
  ]);
  const { task } = makeTask({ device, model, goal: 'remove the selected item' });
  const done = task.start();
  try {
    await until(() => task.state !== 'running');
    assert.equal(task.state, 'waiting_user');
    assert.equal(task.view().question.reason, 'risk_word_target:delete');
    task.answer({ decision: 'approve' });
    device.nodes[0].focused = false;
    device.nodes[1].focused = true;
    await done;
    assert.equal(delivered(device), 0);
    assert.match(model.calls[1].expected, /focused control changed after confirmation/);
  } finally {
    await task.stop();
  }
});

test('pixel approval clicks once on matching fresh evidence and never on changed evidence', async t => {
  for (const change of ['unchanged', 'image', 'other node', 'swapped buttons', 'mapping', 'frame', 'missing image', 'reused id', 'window', 'stop']) {
    await t.test(change, async () => {
      const device = new FakeDevice({
        nodes: [
          { ref: 'ax:1:0', parent_ref: 'ax:1:root', role: 'AXButton', title: 'Delete', frame: { x: 5, y: 5, width: 30, height: 30 } },
          { role: 'AXStaticText', value: 'Item A' },
          { role: 'AXButton', title: 'Archive', frame: { x: 45, y: 5, width: 30, height: 30 } },
        ],
        image: { width: 200, height: 100 },
      });
      const model = createScriptedModel([
        { need_image: true },
        { actions: [{ type: 'click', x: 10, y: 10 }, { type: 'key', key: 'escape' }], expected_result: 'item removed' },
        { done: true },
      ]);
      const { task } = makeTask({ device, model, goal: 'remove the selected fixture item' });
      const done = task.start();
      try {
        await until(() => task.state !== 'running');
        assert.equal(task.state, 'waiting_user');
        assert.equal(task.view().question.reason, 'risk_word_target:delete');
        assert.equal(delivered(device), 0);
        device.nodes[0].ref = 'ax:2:0';
        if (change === 'unchanged') device.nodes[0].parent_ref = 'ax:2:root';
        if (change === 'image') device.image.b64 = 'eQ==';
        if (change === 'other node') device.nodes[1].value = 'Item B';
        if (change === 'swapped buttons') {
          device.nodes[0].title = 'Archive';
          device.nodes[2].title = 'Delete';
        }
        if (change === 'mapping') device.image.scale = 2;
        if (change === 'frame') device.nodes[0].frame.x = 6;
        if (change === 'missing image') device.image = null;
        if (change === 'reused id') device.snap--;
        if (change === 'window') device.target.window_id++;
        if (change === 'stop') {
          const observe = device.observe.bind(device);
          device.observe = async options => {
            void task.stop();
            return observe(options);
          };
        }
        task.answer({ decision: 'approve' });
        const result = await done;
        if (change === 'unchanged' || change === 'image') {
          assert.deepEqual(device.acts, [{ kind: 'pointer', op: 'click', x: 10, y: 10, observation_id: 'obs-3' }]);
          assert.equal(result.ledger.at(-1).gate.reason, 'approved:risk_word_target:delete');
          assert.equal(result.ledger.at(-1).delivery, 'delivered');
        } else {
          assert.equal(delivered(device), 0);
          if (change === 'window') assert.equal(result.reason, 'window_changed');
          else if (change === 'stop') assert.equal(result.state, 'cancelled');
          else assert.match(model.calls[2].expected, /after confirmation \(nothing sent\)/);
        }
      } finally {
        await task.stop();
      }
    });
  }
});

test('the lane distinguishes an AX snapshot id from an explicit CGWindowID mismatch', async () => {
  const target = { bundle_id: TARGET.bundle_id, pid: 42, window_id: 7 };
  const actions = [];
  let cgWindowId = 7;
  const device = createLaneDevice({ device: 'fixture', target, execute: async ({ params }) => {
    const [{ type }] = params.actions;
    actions.push(type);
    const response = type === 'get_window' ? { window_handle: { handle: 'wh-1', target } } : {
      ax_snapshot: { target: { ...target, window_id: 'axw:42:0', cg_window_id: cgWindowId }, nodes: baseNodes() },
    };
    return { status_code: 200, body: { ...response, status: 'ok' } };
  } });
  assert.equal((await device.observe({ image: false })).target.window_id, 7);
  cgWindowId = 8;
  const { task } = makeTask({ device, model: createScriptedModel([HELLO_PLAN]) });
  const result = await task.start();
  assert.equal(result.state, 'blocked');
  assert.equal(result.reason, 'observe_failed:window_changed');
  assert.deepEqual(actions, ['ax_snapshot', 'get_window', 'ax_snapshot']);
});

test('unavailable screenshots are reported to the model and consume the no-progress budget', async () => {
  const model = createScriptedModel(Array.from({ length: 3 }, () => ({ need_image: true })));
  const { task, device } = makeTask({ model, goal: 'inspect the window' });

  const result = await task.start();

  assert.equal(result.state, 'budget_exhausted');
  assert.equal(result.reason, 'no_progress');
  assert.equal(result.counters.model_calls, 3);
  assert.equal(result.counters.dispatched, 0);
  assert.equal(device.observes.filter(observation => observation.image).length, 3);
  assert.equal(model.calls[0].expected, null);
  for (const call of model.calls.slice(1)) {
    assert.equal(call.image, false);
    assert.match(call.expected, /screenshot is unavailable/);
  }
});

test('dry_run: plan shown with gate preview, zero input', async () => {
  const model = createScriptedModel([{ ...HELLO_PLAN, actions: [...HELLO_PLAN.actions, { type: 'press', element: 2 }] }]);
  const { task, device } = makeTask({ model, mode: 'dry_run' });
  const v = await task.start();
  assert.equal(v.state, 'planned');
  assert.equal(v.reason, 'dry_run_no_input');
  assert.equal(delivered(device), 0);
  assert.equal(v.proposal.actions.length, 3);
  assert.equal(v.proposal.actions[0].text, 'hello', 'proposal is shown to the caller');
  assert.equal(v.proposal.actions[2].gate.verdict, 'ask_user');
});

test('3-step plan, step 2 hits the gate: step 3 never runs, task waits for the user; cancel => cancelled', async () => {
  const model = createScriptedModel([{ actions: [{ type: 'type', element: 1, text: 'hi' }, { type: 'press', element: 2 }, { type: 'press', element: 3 }], expected_result: 'x' }]);
  const { task, device } = makeTask({ model });
  const done = task.start();
  await until(() => task.state === 'waiting_user');
  assert.equal(device.acts.length, 1);
  assert.equal(task.view().question.reason, 'risk_word_target:send');
  assert.deepEqual(task.view().question.element, { role: 'AXButton', name: 'Send' });
  task.answer({ decision: 'cancel' });
  const v = await done;
  assert.equal(v.state, 'cancelled');
  assert.equal(v.reason, 'user_cancelled');
  assert.equal(device.acts.length, 1, 'step 3 dropped');
});

test('ask_user approve: re-observe first, then only the approved step runs, then back to the model', async () => {
  const model = createScriptedModel([{ actions: [{ type: 'press', element: 2 }, { type: 'press', element: 3 }], expected_result: 'sent' }, { done: true }]);
  const { task, device } = makeTask({ model, goal: 'send the message' });
  device.receipt = (step, d) => { if (step.kind === 'element') d.nodes.push({ role: 'AXStaticText', value: 'sent' }); };
  const done = task.start();
  await until(() => task.state === 'waiting_user');
  const observesBefore = device.observes.length;
  task.answer({ decision: 'approve', note: 'ok' });
  const v = await done;
  assert.ok(device.observes.length > observesBefore);
  assert.deepEqual(device.acts.map(a => a.element), [2]);
  assert.equal(v.ledger.at(-1).gate.reason, 'approved:risk_word_target:send');
  assert.equal(v.state, 'passed');
  assert.equal(model.calls.length, 2);
});

test('ask_user timeout => user_timeout, zero input', async () => {
  const model = createScriptedModel([{ ask_user: 'Which chat?' }]);
  const { task, device } = makeTask({ model, limits: { userTimeoutMs: 30 } });
  const v = await task.start();
  assert.equal(v.state, 'user_timeout');
  assert.equal(delivered(device), 0);
  // Gate-triggered question also times out without input.
  const m2 = createScriptedModel([{ actions: [{ type: 'type', element: 4, text: 'please send' }], expected_result: 'x' }]);
  const r2 = makeTask({ model: m2, limits: { userTimeoutMs: 30 } });
  const v2 = await r2.task.start();
  assert.equal(v2.state, 'user_timeout');
  assert.equal(v2.ledger[0].gate.reason, 'risk_word_text:send');
  // Default: no user-wait timeout at all.
  assert.equal(DEFAULT_LIMITS.userTimeoutMs, null);
  assert.equal(delivered(r2.device), 0);
});

test('model ask_user approve resumes after a fresh observation', async () => {
  const model = createScriptedModel([{ ask_user: 'Type into Message?' }, HELLO_PLAN]);
  const { task, device } = makeTask({ model });
  const done = task.start();
  await until(() => task.state === 'waiting_user');
  const n = device.observes.length;
  task.answer({ decision: 'approve', note: 'yes' });
  const v = await done;
  assert.equal(device.observes.length > n, true);
  assert.match(model.calls[1].expected, /user answered approve: yes/);
  assert.equal(v.state, 'passed');
});

test('element changed before execution: refused as stale, back to the model, no misclick', async () => {
  let t = 1_000_000;
  const now = () => t;
  const device = new FakeDevice();
  device.observe = (orig => async (o) => { const r = await orig(o); r.at = t; return r; })(device.observe.bind(device));
  const model = createScriptedModel([
    () => { device.nodes[3] = { role: 'AXButton', title: 'Delete all' }; t += 10_000; return { actions: [{ type: 'press', element: 3 }], expected_result: 'results' }; },
    { done: true },
  ]);
  const { task } = makeTask({ device, model, goal: 'search', now });
  const v = await task.start();
  assert.equal(device.acts.length, 0);
  assert.equal(v.ledger[0].gate.reason, 'stale_element');
  assert.match(model.calls[1].expected, /changed before execution/);
});

test('stop before the model returns: zero input; late proposal discarded', async () => {
  let release;
  const model = createScriptedModel([(_, { signal }) => new Promise(r => { release = () => r(HELLO_PLAN); signal.addEventListener('abort', () => setTimeout(() => r(HELLO_PLAN), 5)); })]);
  const { task, device } = makeTask({ model });
  task.start();
  await until(() => model.calls.length === 1);
  const v = await task.stop();
  assert.equal(v.state, 'cancelled');
  release?.();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(device.acts.length, 0);
});

test('stop after dispatch: receipt kept, nothing replayed or sent after', async () => {
  let finishAct;
  const model = createScriptedModel([HELLO_PLAN]);
  const { task, device } = makeTask({ model });
  device.receipt = (step) => step.kind === 'element' ? new Promise(r => { finishAct = () => r({ delivery: 'delivered', executed: 1, call_id: 'c1' }); }) : undefined;
  task.start();
  await until(() => device.acts.length === 1);
  const stopping = task.stop();
  finishAct();
  const v = await stopping;
  assert.equal(v.state, 'cancelled');
  assert.equal(device.acts.length, 1);
  assert.equal(v.ledger[0].delivery, 'delivered');
  assert.equal(v.ledger[0].call_id, 'c1');
});

test('receipt timeout / disconnect: blocked, never replayed', async () => {
  for (const r of [{ delivery: 'unknown', error_code: 'device_timeout' }, classifyReceipt({ status_code: 503, body: { error: 'device_offline', dispatch_state: 'sent' } })]) {
    const model = createScriptedModel([HELLO_PLAN, HELLO_PLAN]);
    const { task, device } = makeTask({ model });
    device.receipt = () => r;
    const v = await task.start();
    assert.equal(v.state, 'blocked');
    assert.equal(v.reason, 'receipt_unconfirmed');
    assert.equal(device.acts.length, 1);
    assert.equal(model.calls.length, 1);
  }
  const notSent = classifyReceipt({ status_code: 503, body: { error: 'device_offline', dispatch_state: 'not_sent', executed: 0 } });
  assert.equal(notSent.delivery, 'not_sent');
  const { task, device } = makeTask({ model: createScriptedModel([HELLO_PLAN]) });
  device.receipt = () => notSent;
  const v = await task.start();
  assert.equal(v.state, 'blocked');
  assert.equal(v.reason, 'not_sent:device_offline');
});

test('fast path: no model call, still gate-logged', async () => {
  const device = new FakeDevice();
  const { task } = makeTask({ device, model: null, goal: 'press return' });
  const v = await task.start();
  assert.equal(v.state, 'passed');
  assert.equal(v.reason, 'fast_path_delivered');
  assert.equal(v.counters.model_calls, 0);
  assert.equal(v.ledger[0].source, 'fast_path');
  assert.equal(v.ledger[0].gate.verdict, 'allow');
  assert.deepEqual(device.acts, [{ kind: 'key', key: 'return' }]);
  const zh = await makeTask({ model: null, goal: '向下滚动' }).task.start();
  assert.equal(zh.state, 'passed');
  assert.equal(zh.ledger[0].action.direction, 'down');
  // Non-trivial goal without a model fails clearly.
  const none = await makeTask({ model: null }).task.start();
  assert.equal(none.state, 'failed');
  assert.equal(none.reason, 'model_unavailable');
  assert.equal(matchFastPath('press cmd+q'), null);
  assert.deepEqual(matchFastPath('Press Command+A').actions, [{ type: 'key', key: 'cmd+a' }]);
});

test('budgets: model-call cap, time cap; 429 backoff re-observes before retrying', async () => {
  const typeA = { actions: [{ type: 'type', element: 1, text: 'a' }], expected_result: 'more a' };
  const model = createScriptedModel(Array(20).fill(typeA));
  const { task } = makeTask({ model, limits: { maxModelCalls: 8, maxNoProgress: 99 } });
  const v = await task.start();
  assert.equal(v.state, 'budget_exhausted');
  assert.equal(v.reason, 'model_call_budget');
  assert.equal(model.calls.length, 8);

  let t = 0;
  const slow = createScriptedModel([() => { t += 200_000; return typeA; }]);
  const r = await makeTask({ model: slow, now: () => t, limits: { maxDurationMs: 180_000 } }).task.start();
  assert.equal(r.state, 'budget_exhausted');
  assert.equal(r.reason, 'time_budget');

  const sleeps = [];
  const limited = createScriptedModel([Object.assign(new Error('429'), { status: 429 }), HELLO_PLAN]);
  const { task: t3, device: d3 } = makeTask({ model: limited, sleep: instantSleep(sleeps) });
  const v3 = await t3.start();
  assert.equal(v3.state, 'passed');
  assert.deepEqual(sleeps, [1000]);
  assert.ok(d3.observes.length >= 2, 're-observed before retry');
  const always = createScriptedModel(Array(5).fill(Object.assign(new Error('429'), { status: 429 })));
  const v4 = await makeTask({ model: always }).task.start();
  assert.equal(v4.reason, 'model_rate_limited');
});

// ---------------------------------------------------------------- units

test('coordinate mapping: 1x, 2x Retina, downscaled image, out-of-bounds rejection', () => {
  const one = makeMapping({ image_width: 800, image_height: 600, screenshot_scale: 1 });
  assert.deepEqual(imageToWindow(100, 50, one), { x: 100, y: 50 });
  const two = makeMapping({ image_width: 1600, image_height: 1200, screenshot_scale: 2 });
  assert.deepEqual(imageToWindow(100, 50, two), { x: 50, y: 25 });
  const desk = makeMapping({ image_width: 1600, image_height: 1200, image_to_window: { x_scale: 0.5, y_scale: 0.5 }, window_width: 800, window_height: 600 });
  assert.deepEqual(imageToWindow(1599, 1199, desk), { x: 799.5, y: 599.5 });
  // Captured at 2x 2560x1600, downscaled to 1280x800 for the model: 1 model px = 1 window pt.
  const down = makeMapping({ image_width: 1280, image_height: 800, capture_width: 2560, capture_height: 1600, screenshot_scale: 2 });
  assert.deepEqual(imageToWindow(640, 400, down), { x: 640, y: 400 });
  for (const [x, y] of [[-1, 0], [1280, 0], [0, 800], [NaN, 1]]) assert.throws(() => imageToWindow(x, y, down), { code: 'out_of_bounds' });
  const small = makeMapping({ image_width: 100, image_height: 100, screenshot_scale: 1, window_width: 50, window_height: 50 });
  assert.throws(() => imageToWindow(60, 10, small), { code: 'out_of_bounds' });
  assert.throws(() => imageToWindow(1, 1, null), { code: 'no_mapping' });
  assert.equal(makeMapping({ image_width: 10, image_height: 10 }), null, 'no scale facts => no mapping (never guessed)');
});

test('plan validation: strict schema, limits and allowlist', () => {
  const ctx = { elementCount: 5, image: null };
  assert.equal(parsePlan(HELLO_PLAN, ctx).ok, true);
  assert.equal(parsePlan('```json\n' + JSON.stringify(HELLO_PLAN) + '\n```', ctx).ok, true);
  assert.equal(parsePlan({ actions: Array(4).fill({ type: 'press', element: 1 }), expected_result: 'x' }, ctx).ok, false);
  assert.equal(parsePlan({ actions: [{ type: 'press', element: 1 }] }, ctx).ok, false, 'expected_result required');
  assert.equal(parsePlan({ actions: [{ type: 'press', element: 1 }], expected_result: 'x', target: 'y' }, ctx).ok, false);
  assert.equal(parsePlan({ done: true, actions: [{ type: 'press', element: 1 }] }, ctx).ok, false);
  assert.equal(parsePlan({ actions: [{ type: 'wait', ms: 99999 }], expected_result: 'x' }, ctx).ok, false);
  assert.equal(parsePlan({ actions: [{ type: 'click', x: 5, y: 5 }], expected_result: 'x' }, { ...ctx, image: { width: 10, height: 10 } }).ok, true);
  assert.equal(parsePlan({ actions: [{ type: 'click', x: 50, y: 5 }], expected_result: 'x' }, { ...ctx, image: { width: 10, height: 10 } }).ok, false);
  assert.equal(parsePlan('[]', ctx).ok, false);
  assert.equal(parsePlan({}, ctx).ok, false);
});

test('action gate confirms irreversible targets before focused-control activation', () => {
  const tgt = { bundle_id: 'a' }, obsTarget = { bundle_id: 'a' };
  const check = (action, node) => ruleCheck({ action, node, target: tgt, obsTarget });
  assert.equal(check({ type: 'press', element: 0 }, { role: 'AXButton', title: 'Search' }).verdict, 'allow');
  for (const title of ['Send', 'Submit order', 'Delete', 'Remove', 'Pay now', 'Purchase', 'Buy', 'Checkout', 'Transfer', '发送', '提交', '删除', '支付', '购买', '付款', '转账'])
    assert.equal(check({ type: 'press', element: 0 }, { role: 'AXButton', title }).verdict, 'ask_user', title);
  // No longer asked: login / password words, secure fields, newlines.
  for (const title of ['Sign in', 'Login', '登录'])
    assert.equal(check({ type: 'press', element: 0 }, { role: 'AXButton', title }).verdict, 'allow', title);
  assert.equal(check({ type: 'type', element: 0, text: 'a\nb' }, { role: 'AXTextField', title: 'Note' }).verdict, 'allow');
  assert.equal(check({ type: 'type', element: 0, text: 'x' }, { role: 'AXTextField', is_secure: true }).verdict, 'allow');
  assert.equal(check({ type: 'type', element: 0, text: 'send it' }, { role: 'AXTextField', title: 'Note' }).reason, 'risk_word_text:send');
  const focused = { role: 'AXButton', title: 'Delete', focused: true };
  for (const key of ['return', 'space']) {
    assert.equal(check({ type: 'key', key }, focused).reason, 'risk_word_target:delete');
  }
  assert.equal(check({ type: 'key', key: 'tab' }, focused).verdict, 'allow');
  assert.equal(check({ type: 'key', key: 'cmd+q' }, null).verdict, 'deny');
  assert.equal(check({ type: 'exec' }, null).verdict, 'deny');
  assert.equal(ruleCheck({ action: { type: 'key', key: 'return' }, target: tgt, obsTarget: { bundle_id: 'b' } }).reason, 'cross_window');
  assert.equal(riskWord('Sender name'), null, 'word boundary');

});

test('lane receipt classification', () => {
  assert.equal(classifyReceipt({ status_code: 200, body: { status: 'ok', executed: 1 } }).delivery, 'delivered');
  assert.equal(classifyReceipt({ status_code: 409, body: { error: 'stale_element_index', executed: 0, rejected_locally: true, dispatch_state: 'not_sent' } }).delivery, 'stale');
  assert.equal(classifyReceipt({ status_code: 504, body: { error: 'device_timeout', dispatch_state: 'sent' } }).delivery, 'unknown');
  assert.equal(classifyReceipt({ status_code: 429, body: { error: 'rate_limited' } }).delivery, 'rate_limited');
  assert.equal(classifyReceipt({ status_code: 409, body: { status: 'error', executed: 0, error: { code: 'stale_observation' } } }).delivery, 'stale');
  assert.equal(classifyReceipt({ status_code: 500, body: { status: 'error', executed: 1, error: { code: 'x' } } }).delivery, 'unknown');
});

test('service: one task per device, stop/answer validation, model_unavailable', async () => {
  const dev = new FakeDevice();
  let release;
  const model = createScriptedModel([() => new Promise(r => { release = () => r(HELLO_PLAN); })]);
  const svc = createBrainService({ resolveDevice: () => ({ device_id: 'd1' }), execute: null, model, deviceFactory: () => dev });
  const a = svc.start({ goal: 'type hello', target_app: 'test.app' });
  assert.equal(a.state, 'running');
  assert.throws(() => svc.start({ goal: 'x', target_app: 'test.app' }), { code: 'device_busy' });
  assert.throws(() => svc.start({ goal: 'x' }), { code: 'invalid_target' });
  assert.throws(() => svc.answer(a.task_id, { decision: 'approve' }), { code: 'not_waiting' });
  await until(() => model.calls.length === 1);
  release();
  await svc.task(a.task_id).done;
  assert.equal(svc.get(a.task_id).state, 'passed');
  assert.throws(() => svc.get('nope'), { code: 'unknown_task' });
});

// ---------------------------------------------------------------- Core adapter

test('Core infer adapter identifies the component over the Dashboard socket', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-'));
  fs.mkdirSync(path.join(root, 'sock'));
  const socketPath = path.join(root, 'sock', 'dashboard.sock');
  const seen = [];
  let mode = 'ok';
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    seen.push({ url: req.url, headers: req.headers, body: JSON.parse(body) });
    if (mode === '429') { res.writeHead(429, { 'Retry-After': '2' }); return res.end('{}'); }
    if (mode === '401') { res.writeHead(401); return res.end('{}'); }
    if (mode === 'garbage') { res.writeHead(200); return res.end('<html>'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // Core 1.3.0 real shape: {ok, text, json, backend, latency_ms, usage}
    if (mode === 'notok') return res.end(JSON.stringify({ ok: false, error: 'x' }));
    res.end(JSON.stringify(mode === 'json' ? { ok: true, text: JSON.stringify(HELLO_PLAN), json: HELLO_PLAN, backend: 'b', latency_ms: 20045 } : { ok: true, text: JSON.stringify(HELLO_PLAN) }));
  });
  await new Promise(r => server.listen(socketPath, r));
  try {
    const cfg = coreModelConfig({ ZYLOS_DIR: root, COMPUTER_REMOTE_BRAIN_MODEL: 'vision-1', COMPUTER_REMOTE_BRAIN_PROVIDER: 'prov', COMPUTER_REMOTE_BRAIN_EFFORT: 'low' });
    assert.equal(coreModelConfig({}), null);
    assert.equal(coreModelConfig({ ZYLOS_DIR: root, COMPUTER_REMOTE_BRAIN_MODEL: 'codex/gpt-6.3-astra' }).provider, 'core');
    const m = createCoreModel(cfg);
    const out = await m.plan({ goal: 'g', elements_text: '[1] TextField "Message"', image: { mime: 'image/png', b64: 'eA==' }, history: [], expected: null });
    assert.deepEqual(JSON.parse(out), HELLO_PLAN);
    const req = seen[0];
    assert.equal(req.url, INFER_PATH);
    assert.equal(req.headers['x-zylos-component'], 'computer-remote');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.body.provider, 'prov'); assert.equal(req.body.model, 'vision-1'); assert.equal(req.body.effort, 'low');
    assert.equal(req.body.response_format, 'json');
    assert.equal(req.body.timeout_ms, cfg.timeoutMs);
    assert.deepEqual(req.body.messages[0].content[1], { type: 'image_base64', media_type: 'image/png', data: 'eA==' });
    assert.match(req.body.system, /ONE JSON object/);
    mode = 'notok'; await assert.rejects(m.plan({ goal: 'g', elements_text: '', history: [] }), { code: 'model_error' });
    mode = 'json'; assert.deepEqual(await m.plan({ goal: 'g', elements_text: '', history: [] }), HELLO_PLAN);
    mode = '429'; await assert.rejects(m.plan({ goal: 'g', elements_text: '', history: [] }), e => e.status === 429 && e.retryAfterMs === 2000);
    mode = '401'; await assert.rejects(m.plan({ goal: 'g', elements_text: '', history: [] }), { code: 'model_unauthorized' });
    mode = 'garbage'; await assert.rejects(m.plan({ goal: 'g', elements_text: '', history: [] }), { code: 'model_bad_response' });
    // Abort propagates.
    const ac = new AbortController(); ac.abort();
    await assert.rejects(m.plan({ goal: 'g', elements_text: '', history: [] }, { signal: ac.signal }), { name: 'AbortError' });
    // End-to-end through a task: Core output -> validated plan -> dispatch.
    mode = 'ok';
    const { task, device } = makeTask({ model: m });
    const v = await task.start();
    assert.equal(v.state, 'passed');
    assert.equal(device.acts.length, 2);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- per-dispatch identity checks

for (const missing of ['pid', 'window_id']) {
  test(`observation without ${missing}: paused, zero dispatch (background and dry_run)`, async () => {
    for (const mode of ['background', 'dry_run']) {
      const target = { bundle_id: 'test.app', pid: 42, window_id: 7 }; delete target[missing];
      const device = new FakeDevice({ target });
      const model = createScriptedModel([HELLO_PLAN]);
      const { task } = makeTask({ model, device, mode });
      const v = await task.start();
      assert.equal(v.state, 'blocked', `${mode}: ${JSON.stringify(v)}`);
      assert.equal(v.reason, 'window_identity_missing');
      assert.equal(delivered(device), 0);
    }
  });
}

test('window identity lost mid-plan: step 2 is not dispatched', async () => {
  const device = new FakeDevice();
  device.receipt = (step, d) => { if (step.kind === 'element') { delete d.target.window_id; return { delivery: 'delivered', executed: 1, post: { at: Date.now(), snapshot_id: 99, target: { ...d.target }, nodes: structuredClone(d.nodes) } }; } };
  const model = createScriptedModel([HELLO_PLAN]);
  const { task } = makeTask({ model, device });
  const v = await task.start();
  assert.equal(v.reason, 'window_identity_missing', JSON.stringify(v));
  assert.equal(delivered(device), 1, 'only the first step went out');
});

test('device mismatch on the observation: blocked, zero dispatch', async () => {
  const device = new FakeDevice();
  const orig = device.observe.bind(device);
  device.observe = async (o) => ({ ...(await orig(o)), device_id: 'other-mac' });
  const model = createScriptedModel([HELLO_PLAN]);
  const task = new BrainTask({ id: 't1', goal: 'type hello into message and press return', target: TARGET, mode: 'background', device, model, deviceId: 'my-mac', sleep: instantSleep() });
  const v = await task.start();
  assert.equal(v.reason, 'device_changed');
  assert.equal(delivered(device), 0);
});

// ---------------------------------------------------------------- text read-back and scroll coordinates

test('field exposes no AX value (TextEdit AXTextArea): text typed once, return still sent, no retype', async () => {
  const nodes = baseNodes(); nodes[1] = { role: 'AXTextArea', title: 'Message' }; // no value field at all
  const device = new FakeDevice({ nodes });
  const origAct = device.act.bind(device);
  device.act = async (step) => { const r = await origAct(step); delete device.nodes[1].value; return r; };
  const model = createScriptedModel([HELLO_PLAN, { done: true, actions: [], expected_result: 'done' }]);
  const { task } = makeTask({ model, device });
  const v = await task.start();
  assert.deepEqual(device.acts.map(a => a.kind), ['element', 'key'], JSON.stringify(v.ledger));
  assert.equal(device.acts.filter(a => a.op === 'type').length, 1, 'never typed twice');
  assert.equal(v.ledger[0].local, 'value_unverifiable');
  assert.match(model.calls[1]?.note ?? JSON.stringify(model.calls[1] ?? {}), /do NOT type it again/);
});

test('scroll direction: down/right positive, up/left negative (matches act_window and real Mac)', () => {
  const { task } = makeTask();
  const step = (direction) => task.toDeviceStep({ type: 'scroll', direction, amount: 1 }, { observation_id: null }, {});
  assert.ok(step('down').delta_y > 0);
  assert.ok(step('up').delta_y < 0);
  assert.ok(step('right').delta_x > 0);
  assert.ok(step('left').delta_x < 0);
});
