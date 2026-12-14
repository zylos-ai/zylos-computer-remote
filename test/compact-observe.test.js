import test from 'node:test';
import assert from 'node:assert/strict';
import { startService, cli, SimDevice, sleep } from './helpers.js';
import { renderAxCompact, diffAx, ElementIndex, validateScreenshotOptions } from '../src/lib/compact-observe.js';
import { buildBatchParams } from '../src/lib/actions.js';
import { applyObserveOptions } from '../scripts/computer.js';

const snap = (id, extra = []) => ({ snapshot_id: id, target: { bundle_id: 'com.tencent.xinWeChat', pid: 7 }, complete: true, nodes: [
  { ref: `ax:${id}:0`, role: 'AXWindow', title: 'WeChat', depth: 0 },
  { ref: `ax:${id}:1`, role: 'AXGroup', depth: 1 },
  { ref: `ax:${id}:2`, role: 'AXTextArea', value: 'draft', focused: true, depth: 2 },
  { ref: `ax:${id}:3`, role: 'AXButton', title: 'Send', enabled: id < 2, depth: 2 },
  ...extra,
] });

test('compact text numbers nodes by snapshot position and elides empty containers', () => {
  const text = renderAxCompact(snap(1));
  assert.match(text, /^# ax snapshot 1 app=com\.tencent\.xinWeChat nodes=4/);
  assert.match(text, /\n\[0\] Window "WeChat"/);
  assert.doesNotMatch(text, /\[1\]/);
  assert.match(text, /\n {4}\[2\] TextArea ="draft" \(focused\)/);
  assert.match(text, /\[3\] Button "Send"$/);
  const secure = renderAxCompact({ nodes: [{ ref: 'r', role: 'AXTextField', value: 'hunter2', is_secure: true }] });
  assert.doesNotMatch(secure, /hunter2/);
});

test('diff reports appeared/disappeared/changed nodes only', () => {
  const d = diffAx(snap(1).nodes, snap(2, [{ ref: 'x', role: 'AXStaticText', value: 'Sent', depth: 2 }]).nodes);
  assert.equal(d.unchanged, false);
  assert.ok(d.lines.some(l => l.startsWith('+ [3] Button "Send" (disabled)')));
  assert.ok(d.lines.some(l => l.startsWith('+ [4] StaticText ="Sent"')));
  assert.ok(d.lines.some(l => l.startsWith('- Button "Send"')));
  assert.equal(diffAx(snap(1).nodes, snap(1).nodes).unchanged, true);
});

test('element index resolves within the same connection+session and refuses stale scopes', () => {
  const idx = new ElementIndex(); const conn = {};
  assert.throws(() => idx.resolve([{ type: 'click', element: 3 }], 'd', conn, 's'), e => e.code === 'stale_element_index');
  idx.record('d', conn, 's', { ax_snapshot: snap(1) });
  assert.deepEqual(idx.resolve([{ type: 'click', element: 3 }, { type: 'type', element: 2, text: 'hi' }, { type: 'keypress', keys: ['enter'] }], 'd', conn, 's'),
    [{ type: 'ax_action', ref: 'ax:1:3', action: 'press' }, { type: 'ax_type', ref: 'ax:1:2', text: 'hi' }, { type: 'keypress', keys: ['enter'] }]);
  assert.throws(() => idx.resolve([{ type: 'click', element: 9 }], 'd', conn, 's'), e => e.code === 'stale_element_index');
  assert.throws(() => idx.resolve([{ type: 'click', element: 3, snapshot_id: 0 }], 'd', conn, 's'), e => e.code === 'stale_element_index');
  assert.throws(() => idx.resolve([{ type: 'click', element: 3 }], 'd', conn, 'other-session'), e => e.code === 'stale_element_index');
  assert.throws(() => idx.resolve([{ type: 'click', element: 3 }], 'd', {}, 's'), e => e.code === 'stale_element_index');
  assert.throws(() => idx.resolve([{ type: 'scroll', element: 3 }], 'd', conn, 's'));
  // post_ax_snapshot (taken after the batch) wins over an in-batch ax_snapshot.
  idx.record('d', conn, 's', { ax_snapshot: snap(1), post_ax_snapshot: snap(2) });
  assert.equal(idx.resolve([{ type: 'click', element: 3 }], 'd', conn, 's')[0].ref, 'ax:2:3');
});

test('CLI normalization keeps legacy shapes and passes new options through', () => {
  const legacy = buildBatchParams({ actions: [{ action: 'left_click', coordinate: [1, 2] }] });
  assert.deepEqual(legacy, { actions: [{ type: 'click', x: 1, y: 2, button: 'left' }] });
  const p = applyObserveOptions({ actions: [{ action: 'left_click', element: 3 }, { type: 'type', element: 2, text: 'x' }] }, { observe: 'ax', shotEdge: 960, jpeg: 60 });
  const out = buildBatchParams(p);
  assert.deepEqual(out.actions, [{ type: 'click', element: 3 }, { type: 'type', element: 2, text: 'x' }]);
  assert.equal(out.screenshot_after, false);
  assert.equal(out.post_state, 'ax');
  assert.equal(out.compact, true);
  assert.deepEqual(out.screenshot_options, { max_edge: 960, format: 'jpeg', quality: 60 });
  assert.throws(() => buildBatchParams({ actions: [{ type: 'click', element: -1 }] }));
  assert.throws(() => buildBatchParams({ actions: [{ type: 'drag', element: 1 }] }));
  assert.equal(validateScreenshotOptions({ max_edge: 100 }) !== null, true);
});

test('gateway: compact ax observe, element click by index, automatic post-state, screenshot_options gating', async () => {
  const svc = await startService();
  const device = new SimDevice({ baseURL: svc.deviceURL });
  try {
    const code = (await cli(svc, ['pair-code'])).json.code;
    assert.equal((await device.pair(code)).status, 200);
    assert.ok((await device.connect({ capabilities: ['background_preferred_policy_v1', 'semantic_snapshot', 'snapshot_refs', 'screenshot_options_v1'] })).authOK);
    await sleep(30);
    let n = 0;
    device.respond = req => {
      const out = { status: 'ok', executed: req.actions.length };
      if (req.actions.some(a => a.type === 'ax_snapshot')) out.ax_snapshot = snap(++n);
      if (req.actions.some(a => a.type === 'ax_type')) out.post_ax_snapshot = snap(++n);
      if (req.screenshot_after || req.actions.some(a => a.type === 'screenshot')) out.screenshot = device.defaultResult(req).screenshot;
      return out;
    };
    // 1) observe-only: compact AX text, no image.
    const first = await cli(svc, ['act', '[{"type":"ax_snapshot"}]', '--observe', 'ax']);
    assert.equal(first.code, 0, JSON.stringify(first.json));
    assert.match(first.json.ax_text, /\[3\] Button "Send"/);
    assert.equal(first.json.ax_snapshot, undefined);
    assert.equal(first.json.ax_changes, null);
    assert.equal(first.json.screenshot, undefined);
    assert.equal(device.requests.at(-1).actions.length, 1, 'no extra snapshot appended after an explicit one');
    // 2) batch by element index + automatic post-state snapshot.
    const second = await cli(svc, ['act', '[{"type":"type","element":2,"text":"hello"},{"type":"click","element":3}]', '--observe', 'ax', '--shot-edge', '960', '--jpeg=60']);
    assert.equal(second.code, 0, JSON.stringify(second.json));
    const sent = device.requests.at(-1);
    assert.deepEqual(sent.actions.slice(0, 2), [{ type: 'ax_type', ref: 'ax:1:2', text: 'hello' }, { type: 'ax_action', ref: 'ax:1:3', action: 'press' }]);
    assert.equal(sent.actions.length, 2, 'reuse Desktop semantic post-state without a second AX walk');
    assert.deepEqual(sent.screenshot_options, { max_edge: 960, format: 'jpeg', quality: 60 });
    assert.equal(second.json.executed, 2);
    assert.equal(second.json.screenshot_options_applied, false, 'AX-only call has no raster');
    assert.ok(second.json.ax_changes.lines.some(l => l.includes('Button "Send" (disabled)')));
    // 3) stale index is refused before reaching the Mac.
    const before = device.requests.length;
    const stale = await cli(svc, ['act', '[{"type":"click","element":42}]', '--no-screenshot']);
    assert.notEqual(stale.code, 0);
    assert.equal(device.requests.length, before);
    // 4) legacy call is untouched: full snapshot JSON, screenshot, no options.
    const legacy = await cli(svc, ['act', '[{"type":"ax_snapshot"}]']);
    assert.equal(legacy.code, 0);
    assert.ok(legacy.json.ax_snapshot.nodes.length === 4);
    assert.ok(legacy.json.screenshot.path);
    assert.equal(device.requests.at(-1).screenshot_options, undefined);
    const scaled = await cli(svc, ['screenshot', '--shot-edge', '800']);
    assert.equal(scaled.json.screenshot_options_applied, true);
    const fallback = await cli(svc, ['screenshot', '--jpeg']);
    assert.equal(fallback.json.screenshot_options_applied, false, 'PNG fallback is not JPEG');
  } finally { device.close(); await svc.stop(); }
});

test('gateway drops screenshot_options for clients without screenshot_options_v1', async () => {
  const svc = await startService();
  const device = new SimDevice({ baseURL: svc.deviceURL });
  try {
    const code = (await cli(svc, ['pair-code'])).json.code;
    await device.pair(code); await device.connect(); await sleep(30);
    const r = await cli(svc, ['screenshot', '--shot-edge', '800', '--jpeg']);
    assert.equal(r.code, 0, JSON.stringify(r.json));
    assert.equal(device.requests.at(-1).screenshot_options, undefined);
    assert.equal(r.json.screenshot_options_applied, false);
    assert.ok(r.json.screenshot.path);
  } finally { device.close(); await svc.stop(); }
});

test('indexed actions keep focus and verification, reject ambiguous targeting and invalid snapshot IDs', () => {
  const index = new ElementIndex(), connection = {};
  index.record('d', connection, 'session', { ax_snapshot: snap(7) });
  const expect = { match: { role: 'AXTextArea', focused: true } };
  const params = buildBatchParams({ actions: [{ type: 'ax_action', action: 'focus', element: 2, snapshot_id: 7, expect }] });
  assert.deepEqual(index.resolve(params.actions, 'd', connection, 'session'), [
    { type: 'ax_action', ref: 'ax:7:2', action: 'focus', expect },
  ]);
  for (const extra of [{ snapshot_id: '7' }, { ref: 'other' }, { x: 3 }, { button: 'right' }, { ax_read_only: true }]) {
    const actions = [{ type: 'click', element: 3, ...extra }];
    assert.throws(() => index.resolve(actions, 'd', connection, 'session'));
    assert.throws(() => buildBatchParams({ actions }));
  }
});

test('no prior target text, secure values or diagnostic refs leak into compact actions', () => {
  const index = new ElementIndex(), connection = {};
  index.record('d', connection, 'session', { ax_snapshot: snap(1) });
  const snapshot = snap(2, [{ ref: 'secret', is_secure: true, title: 'private', value: 'private' }]);
  snapshot.target.pid++;
  const recorded = index.record('d', connection, 'session', { ax_snapshot: snapshot });
  assert.equal(recorded.changes, null);
  assert.doesNotMatch(renderAxCompact(snapshot), /private/);
  const resolve = () => index.resolve([{ type: 'click', element: 4 }], 'd', connection, 'session');
  assert.throws(resolve, { code: 'stale_element_index' });
  snapshot.nodes[4] = { diagnostic_only: true, ref: 'diagnostic:1:4' };
  assert.equal(index.record('d', connection, 'session', { ax_snapshot: snapshot }), null);
  assert.throws(resolve, { code: 'stale_element_index' });
});

test('gateway refuses stale index after idle and never masks a post-observation stop', async () => {
  const svc = await startService({ COMPUTER_REMOTE_SESSION_IDLE_MS: '100' });
  const device = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await device.pair((await cli(svc, ['pair-code'])).json.code);
    await device.connect();
    await sleep(30);
    device.respond = req => req.actions.length === 1
      ? { status: 'ok', executed: 1, ax_snapshot: snap(1) }
      : { status: 'blocked_by_policy', executed: 1, error: { code: 'permission_lost' } };
    const observe = await cli(svc, ['act', '[{"type":"ax_snapshot"}]', '--observe', 'ax']);
    assert.equal(observe.code, 0);
    await sleep(150);
    const stale = await cli(svc, ['act', '[{"type":"click","element":3}]', '--observe', 'ax']);
    assert.notEqual(stale.code, 0);
    assert.equal(device.requests.length, 1);
    const refused = await cli(svc, ['act', '[{"type":"wait","ms":2}]', '--observe', 'ax']);
    assert.equal(device.requests.at(-1).actions[1].type, 'ax_snapshot');
    assert.notEqual(refused.code, 0);
    assert.equal(refused.json.error.code, 'permission_lost');
    assert.equal(refused.json.executed, 1);
  } finally { device.close(); await svc.stop(); }
});

test('gateway: a timed-out indexed write requires a fresh snapshot before more indexed input', async () => {
  const svc = await startService({ COMPUTER_REMOTE_CALL_TIMEOUT_MS: '500' });
  const device = new SimDevice({ baseURL: svc.deviceURL });
  try {
    const code = (await cli(svc, ['pair-code'])).json.code;
    assert.equal((await device.pair(code)).status, 200);
    assert.ok((await device.connect({ capabilities: ['background_preferred_policy_v1', 'semantic_snapshot', 'snapshot_refs'] })).authOK);
    let version = 0;
    device.respond = req => req.actions[0].type === 'ax_snapshot'
      ? { status: 'ok', executed: 1, ax_snapshot: snap(++version) }
      : null;
    const observe = () => cli(svc, ['act', '[{"type":"ax_snapshot"}]', '--observe', 'ax']);
    const write = () => cli(svc, ['act', '[{"type":"type","element":2,"text":"once"}]', '--no-screenshot']);
    assert.equal((await observe()).json.element_snapshot_id, 1);
    const timeout = await write();
    assert.equal(timeout.json.status, 'device_timeout');
    assert.equal(timeout.json.requires_observation, true);
    assert.equal(timeout.json.automatic_replay_allowed, false);
    const sent = device.requests.at(-1);
    assert.equal(sent.actions[0].ref, 'ax:1:2');
    device.send('action.result', { call_id: sent.call_id, status: 'ok', executed: 1, post_ax_snapshot: snap(99) });
    const stale = await write();
    assert.equal(stale.json.status, 'stale_element_index');
    assert.equal(device.requests.length, 2, 'no second dispatch, even after a late reply');
    assert.equal((await observe()).json.element_snapshot_id, 2);
  } finally { device.close(); await svc.stop(); }
});
