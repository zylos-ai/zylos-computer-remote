// OPENM-1843 round 2 (pairs with Desktop fix/1843-retest-7224).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { startService, cli, SimDevice, sleep } from './helpers.js';
import { renderAxCompact, ElementIndex } from '../src/lib/compact-observe.js';
import { mapResultStatus, untargetedTypeAfterWrite } from '../src/lib/agent-lane.js';
import { interpretExecute } from '../src/lib/actions.js';
import { CliTiming, validateTimingRecord, summarizeTiming } from '../scripts/cli-timing.js';
import { summarize, rotatedLogs } from '../scripts/failure-report.js';

// BFS transport order: the window's button comes after the menu item, at the same depth.
const menuTree = (annotated) => ({ snapshot_id: 5, target: { bundle_id: 'com.apple.TextEdit' }, complete: true, nodes: [
  { ref: 'a', role: 'AXApplication', title: 'TextEdit', depth: 0 },
  { ref: 'w', role: 'AXWindow', title: 'Untitled', depth: 1, ...(annotated ? { parent_index: 0, window_index: 1 } : {}) },
  { ref: 'm', role: 'AXMenuBar', title: 'Menu', depth: 1, ...(annotated ? { parent_index: 0 } : {}) },
  { ref: 'b', role: 'AXButton', title: 'Save', depth: 2, ...(annotated ? { parent_index: 1, window_index: 1 } : {}) },
  { ref: 'f', role: 'AXMenuBarItem', title: 'File', depth: 2, ...(annotated ? { parent_index: 2 } : {}) },
  { ref: 'g', role: 'AXGroup', depth: 2, ...(annotated ? { parent_index: 1, window_index: 1 } : {}) },
  { ref: 'c', role: 'AXCheckBox', title: 'Wrap', depth: 3, ...(annotated ? { parent_index: 5, window_index: 1 } : {}) },
] });

test('AX tree: legacy depth puts the window button under the menu; parent_index/window_index fixes it with original numbers', () => {
  const legacy = renderAxCompact(menuTree(false)).split('\n');
  // Reproduction: [4] File (menu) is listed after [3] Save at the same depth, so it reads as a window child.
  assert.ok(legacy.indexOf('    [4] MenuBarItem "File"') > legacy.indexOf('    [3] Button "Save"'));
  assert.ok(legacy.indexOf('    [4] MenuBarItem "File"') > legacy.indexOf('  [1] Window "Untitled"'));
  const tree = renderAxCompact(menuTree(true)).split('\n');
  assert.deepEqual(tree.slice(1), [
    '[0] Application "TextEdit"',
    '  [2] MenuBar "Menu"',
    '    [4] MenuBarItem "File"',
    '  [1] Window "Untitled"',
    '    [3] Button "Save"',
    '    [6] CheckBox "Wrap"', // elided [5] group does not add indentation
  ]);
});

test('AX tree: windows are grouped and bad parent indexes fall back to roots', () => {
  const nodes = [
    { ref: 'w1', role: 'AXWindow', title: 'One', window_index: 0 },
    { ref: 'w2', role: 'AXWindow', title: 'Two', window_index: 1 },
    { ref: 'x', role: 'AXButton', title: 'In two', parent_index: 1, window_index: 1 },
    { ref: 'y', role: 'AXButton', title: 'In one', parent_index: 0, window_index: 0 },
    { ref: 'z', role: 'AXButton', title: 'Forward ref', parent_index: 9 },
  ];
  const lines = renderAxCompact({ nodes }).split('\n').slice(1);
  assert.deepEqual(lines, ['[4] Button "Forward ref"', '[0] Window "One"', '  [3] Button "In one"', '[1] Window "Two"', '  [2] Button "In two"']);
});

test('AX tree: truncation shows the reason and limits Desktop reported', () => {
  const head = renderAxCompact({ snapshot_id: 1, complete: false, incomplete_reason: 'node_limit', nodes_pending: 12,
    limits: { max_depth: 12, max_nodes: 84 }, nodes: [] });
  assert.match(head, /nodes=0 \(truncated: reason=node_limit nodes_pending=12 max_nodes=84 max_depth=12\)$/);
  assert.match(renderAxCompact({ complete: false, nodes: [] }), / \(truncated\)$/);
  assert.match(renderAxCompact({ complete: false, incomplete_reason: 'time_budget', nodes: [] }), /truncated: reason=time_budget/);
});

test('batch precheck: untargeted auto type after a write is found; indexed, ref, window and foreground typing stay allowed', () => {
  assert.equal(untargetedTypeAfterWrite([{ type: 'keypress', keys: ['cmd', 'n'] }, { type: 'type', text: 'x' }]), 1);
  assert.equal(untargetedTypeAfterWrite([{ type: 'click', x: 1, y: 1 }, { type: 'type', text: 'x', delivery_mode: 'auto' }]), 1);
  assert.equal(untargetedTypeAfterWrite([{ type: 'type', text: 'x' }]), -1);
  assert.equal(untargetedTypeAfterWrite([{ type: 'screenshot' }, { type: 'ax_snapshot' }, { type: 'type', text: 'x' }]), -1);
  for (const ok of [{ element: 3 }, { ref: 'ax:1:3' }, { window_id: 42 }, { delivery_mode: 'foreground' }]) {
    assert.equal(untargetedTypeAfterWrite([{ type: 'click', x: 1, y: 1 }, { type: 'type', text: 'x', ...ok }]), -1, JSON.stringify(ok));
  }
  assert.equal(untargetedTypeAfterWrite([{ type: 'click', x: 1, y: 1 }, { type: 'type', text: 'x', window_id: 0 }]), 1);
});

test('status codes: Mac precondition 409, malformed request 422, real execution failure 500', () => {
  assert.equal(mapResultStatus('error', 'stale_ref'), 409);
  assert.equal(mapResultStatus('error', 'stale_target'), 409);
  assert.equal(mapResultStatus('error', 'bad_request'), 422);
  assert.equal(mapResultStatus('error', 'action_failed'), 500);
  assert.equal(mapResultStatus('error'), 500);
  assert.equal(mapResultStatus('paused', 'stale_ref'), 423);
});

test('stale index error says it is a local rejection and asks to observe again', () => {
  const index = new ElementIndex(), conn = {};
  index.record('d', conn, 's', { ax_snapshot: { snapshot_id: 1, nodes: [{ ref: 'r', role: 'AXButton' }] } });
  assert.throws(() => index.resolve([{ type: 'click', element: 0, snapshot_id: 0 }], 'd', conn, 's'),
    e => e.code === 'stale_element_index' && e.status === 409 && /Rejected locally/.test(e.message) && /Observe again/.test(e.message) && /nothing was sent to the Mac/.test(e.message));
});

async function paired(caps = ['background_preferred_policy_v1', 'semantic_snapshot', 'snapshot_refs']) {
  const svc = await startService();
  const device = new SimDevice({ baseURL: svc.deviceURL });
  assert.equal((await device.pair((await cli(svc, ['pair-code'])).json.code)).status, 200);
  assert.ok((await device.connect({ capabilities: caps })).authOK);
  await sleep(30);
  return { svc, device };
}

const snap = id => ({ snapshot_id: id, target: { bundle_id: 'com.apple.TextEdit', pid: 7 }, complete: true, nodes: [
  { ref: `ax:${id}:0`, role: 'AXWindow', title: 'Doc' }, { ref: `ax:${id}:1`, role: 'AXTextArea', parent_index: 0, window_index: 0 }] });

test('gateway: whole batch refused before dispatch (zero steps); indexed typing still dispatches', async () => {
  const { svc, device } = await paired();
  try {
    device.respond = req => ({ status: 'ok', executed: req.actions.length, ...(req.actions.some(a => a.type === 'ax_snapshot') ? { ax_snapshot: snap(1) } : {}) });
    const refused = await cli(svc, ['act', '[{"type":"keypress","keys":"cmd+n"},{"type":"type","text":"hello"}]', '--no-screenshot']);
    assert.notEqual(refused.code, 0);
    assert.equal(refused.json.status_code, 422);
    assert.equal(refused.json.error.code, 'batch_target_required');
    assert.equal(refused.json.executed, 0);
    assert.equal(refused.json.failure_origin, 'gateway_precheck');
    assert.equal(refused.json.rejected_locally, true);
    assert.match(refused.json.error.message, /split the batch/);
    assert.equal(device.requests.length, 0);
    assert.equal((await cli(svc, ['act', '[{"type":"ax_snapshot"}]', '--observe', 'ax'])).code, 0);
    const indexed = await cli(svc, ['act', '[{"type":"click","element":1},{"type":"type","element":1,"text":"hello"}]', '--no-screenshot']);
    assert.equal(indexed.code, 0, indexed.stderr);
    assert.equal(device.requests.at(-1).actions[1].type, 'ax_type');
  } finally { device.close(); await svc.stop(); }
});

test('gateway: stale index is a local 409, never a Mac failure, and is not replayed', async () => {
  const { svc, device } = await paired();
  try {
    device.respond = () => ({ status: 'ok', executed: 1, ax_snapshot: snap(3) });
    await cli(svc, ['act', '[{"type":"ax_snapshot"}]', '--observe', 'ax']);
    const before = device.requests.length;
    const stale = await cli(svc, ['act', '[{"type":"click","element":1,"snapshot_id":2}]', '--no-screenshot']);
    assert.equal(stale.json.status_code, 409);
    assert.equal(stale.json.error.code, 'stale_element_index');
    assert.equal(stale.json.failure_origin, 'gateway_precheck');
    assert.equal(stale.json.automatic_replay_allowed, false);
    assert.match(stale.json.error.message, /Rejected locally/);
    assert.match(stale.json.agent_instruction, /not a Mac failure/);
    await sleep(50);
    assert.equal(device.requests.length, before);
  } finally { device.close(); await svc.stop(); }
});

test('gateway: Mac stale_ref is 409 mac_precondition; Mac action failure stays 500 mac_execution', async () => {
  const { svc, device } = await paired();
  try {
    device.respond = () => ({ status: 'error', executed: 0, error: { code: 'stale_ref', message: 'gone' } });
    const pre = await cli(svc, ['act', '[{"type":"click","x":1,"y":1}]', '--no-screenshot']);
    assert.equal(pre.json.status_code, 409);
    assert.equal(pre.json.failure_origin, 'mac_precondition');
    assert.equal(pre.json.retryable, true);
    device.respond = () => ({ status: 'error', executed: 0, error: { code: 'action_failed', message: 'boom' } });
    const real = await cli(svc, ['act', '[{"type":"click","x":1,"y":1}]', '--no-screenshot']);
    assert.equal(real.json.status_code, 500);
    assert.equal(real.json.failure_origin, 'mac_execution');
    assert.equal(real.json.retryable, undefined);
  } finally { device.close(); await svc.stop(); }
});

test('timing: per-step keyboard_timing_ms is surfaced and carried into CLI timing records and summaries', () => {
  const kt = { plan: 2, focus_preparation: 10, guarded_delivery: 30, cleanup: 3, total: 45 };
  const out = interpretExecute({ status_code: 200, body: { status: 'ok', executed: 2, action_results: [
    { type: 'click', transaction: {} }, { type: 'type', transaction: { keyboard_timing_ms: { ...kt, text: 'PRIVATE' } } }] } }, { save: () => 'x' });
  assert.deepEqual(out.keyboard_timing_ms, [{ step: 1, type: 'type', ...kt }]);
  let t = 0;
  const timer = new CliTiming({ now: () => t++, wall: () => 1000 + t, id: randomUUID() });
  const workflow = randomUUID();
  const record = timer.record('act', workflow, 'success', null, out.keyboard_timing_ms);
  assert.deepEqual(record.keyboard_timing_ms, [{ step: 1, ...kt }]);
  validateTimingRecord(record);
  assert.throws(() => validateTimingRecord({ ...record, keyboard_timing_ms: [{ step: 1, text: 'x' }] }));
  const plain = new CliTiming({ now: () => t++, wall: () => 2000 + t, id: randomUUID() }).record('act', workflow, 'success');
  assert.equal(Object.hasOwn(plain, 'keyboard_timing_ms'), false);
  const summary = summarizeTiming([record, plain]);
  assert.equal(summary.keyboard_steps, 1);
  assert.deepEqual(summary.keyboard_phase_sum_ms, kt);
});

test('failure report: reads rotated logs, dedupes by call, lists unmatched separately', async () => {
  const start = '2026-12-07', end = '2026-12-14', version = '0.1.18';
  const stamp = Date.parse(start + 'T00:00:00+08:00');
  const row = (status, code) => ({ recorded_at_ms: stamp, call_id: randomUUID(), status, error_code: code, actions: [{ type: 'click' }] });
  const calls = [row('ok'), row('error', 'stale_ref'), row('error', 'action_failed'), row('ok')];
  calls.push({ ...calls[1], recorded_at_ms: stamp + 5 }); // duplicate retained record
  const line = (c, v = version) => 'x diagnostic ' + JSON.stringify({ event: 'execute_result', call_id: c.call_id, client_version: v });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-report-'));
  try {
    const log = path.join(dir, 'out.log');
    fs.writeFileSync(log, [line(calls[0]), line(calls[1])].join('\n'));
    fs.writeFileSync(path.join(dir, 'out.log.1'), [line(calls[1]), line(calls[3], '0.1.17')].join('\n'));
    fs.writeFileSync(path.join(dir, 'out__2026-12-08_00-00-00.log.gz'), zlib.gzipSync(line(calls[3])));
    fs.writeFileSync(path.join(dir, 'other.log'), line(calls[2]));
    const files = rotatedLogs(log);
    assert.equal(files.length, 3);
    assert.ok(!files.some(f => f.endsWith('other.log')));
    const lines = (async function* () {
      for (const f of files) {
        const raw = fs.readFileSync(f);
        yield* (f.endsWith('.gz') ? zlib.gunzipSync(raw) : raw).toString().split('\n');
      }
    })();
    const r = await summarize(calls, lines, start, end, version);
    assert.equal(r.retained, 4);
    assert.equal(r.duplicateRecords, 1);
    assert.equal(r.matched, 2);
    assert.equal(r.counts.error, 1);
    assert.equal(r.reasons['error/stale_ref/click'], 1);
    assert.equal(r.unattributed, 2);
    assert.deepEqual(r.unmatched, { no_result: 1, conflicting_versions: 1, unknown_version: 0,
      reasons: { 'error/action_failed/click': 1, 'ok/unspecified/click': 1 } });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// --- momo review of #19 ---
test('retryable is withheld after partial execution, uncertain delivery or retry_input:false', async () => {
  const { svc, device } = await paired();
  const act = () => cli(svc, ['act', '[{"type":"click","x":1,"y":1},{"type":"click","x":2,"y":2}]', '--no-screenshot']);
  try {
    device.respond = () => ({ status: 'error', executed: 1, retry_input: false, error: { code: 'stale_target', message: 'gone' },
      action_results: [{ type: 'click', execution: { delivery_state: 'sent' } }, { type: 'click', retry_input: false }] });
    const partial = await act();
    assert.equal(partial.json.status_code, 409);
    assert.equal(partial.json.failure_origin, 'mac_precondition');
    assert.equal(partial.json.retryable, undefined);
    device.respond = () => ({ status: 'error', executed: 0, retry_input: false, error: { code: 'stale_target' } });
    assert.equal((await act()).json.retryable, undefined);
    device.respond = () => ({ status: 'error', executed: 0, error: { code: 'stale_target' }, execution: { delivery_state: 'uncertain' } });
    assert.equal((await act()).json.retryable, undefined);
    device.respond = () => ({ status: 'error', executed: 0, error: { code: 'stale_target' }, action_results: [{ type: 'click', delivery_state: 'partial' }] });
    assert.equal((await act()).json.retryable, undefined);
    device.respond = () => ({ status: 'error', executed: 0, error: { code: 'stale_target' }, execution: { delivery_state: 'not_sent' } });
    assert.equal((await act()).json.retryable, true);
  } finally { device.close(); await svc.stop(); }
});

test('malformed Mac response is 502 mac_response_invalid, not a request error; pause/stop is 423 user_control', async () => {
  const strictCaps = ['background_preferred_policy_v1', 'app_window_handles_v1', 'window_observation_v1', 'strict_ax_observation_v1'];
  const { svc, device } = await paired(strictCaps);
  try {
    device.respond = () => ({ status: 'ok', executed: 1, window_handle: { handle: 'h' } }); // missing strict read-only flags
    const bind = { type: 'get_window', bundle_id: 'org.openmax.fixture', pid: 123, window_id: 456, ax_read_only: true };
    const bad = await cli(svc, ['act', JSON.stringify([bind]), '--no-screenshot']);
    assert.equal(bad.json.status_code, 502, bad.stdout + bad.stderr);
    assert.equal(bad.json.failure_origin, 'mac_response_invalid');
    assert.equal(bad.json.retryable, undefined);
    for (const [status, code] of [['paused', 'paused'], ['paused', 'emergency_stop'], ['error', 'emergency_stop']]) {
      device.respond = () => ({ status, executed: 0, error: { code } });
      const r = await cli(svc, ['act', '[{"type":"click","x":1,"y":1}]', '--no-screenshot']);
      assert.equal(r.json.status_code, 423, code);
      assert.equal(r.json.failure_origin, 'user_control');
      assert.equal(r.json.retryable, undefined);
    }
  } finally { device.close(); await svc.stop(); }
});

test('Desktop not-sent codes map to 409; action_failed stays 500', () => {
  assert.equal(mapResultStatus('error', 'foreground_target_changed'), 409);
  assert.equal(mapResultStatus('error', 'target_identity_required'), 409);
  assert.equal(mapResultStatus('error', 'action_failed'), 500);
});

// --- momo review round 2 of #19 ---
test('not_sent with unresolved cleanup/restoration is not retryable; clean not_sent still is', async () => {
  const { svc, device } = await paired();
  const act = () => cli(svc, ['act', '[{"type":"click","x":1,"y":1}]', '--no-screenshot']);
  const reply = step => () => ({ status: 'error', executed: 0, error: { code: 'foreground_resource_busy' },
    action_results: [{ type: 'click', execution: { delivery_state: 'not_sent', events_posted: 0, ...step } }] });
  try {
    device.respond = reply({ cleanup: { attempted: true, completed: false } });
    const dirty = await act();
    assert.equal(dirty.json.status_code, 409);
    assert.equal(dirty.json.retryable, undefined);
    device.respond = () => ({ status: 'error', executed: 0, error: { code: 'foreground_resource_busy' }, execution: { delivery_state: 'not_sent', cleanup: { attempted: true, completed: false } } });
    assert.equal((await act()).json.retryable, undefined);
    device.respond = () => ({ status: 'error', executed: 0, error: { code: 'foreground_resource_busy' },
      action_results: [{ type: 'click', execution: { delivery_state: 'not_sent' }, transaction: { restoration: { pending: true } } }] });
    assert.equal((await act()).json.retryable, undefined);
    for (const code of ['focus_handoff_pending', 'background_cleanup_pending']) {
      device.respond = () => ({ status: 'error', executed: 0, error: { code },
        execution: { delivery_state: 'not_sent', cleanup: { attempted: true, completed: false } } });
      const pending = await act();
      assert.equal(pending.json.error.code, code);
      assert.equal(pending.json.retryable, undefined);
    }
    device.respond = reply({ cleanup: { attempted: false, completed: true } });
    assert.equal((await act()).json.retryable, true);
  } finally { device.close(); await svc.stop(); }
});

test('upstream retryable:true is stripped; the gateway decides', async () => {
  const { svc, device } = await paired();
  const act = () => cli(svc, ['act', '[{"type":"click","x":1,"y":1},{"type":"click","x":2,"y":2}]', '--no-screenshot']);
  try {
    device.respond = () => ({ status: 'error', executed: 1, retry_input: false, retryable: true, error: { code: 'stale_target' } });
    const partial = await act();
    assert.equal(partial.json.retryable, undefined);
    assert.equal(partial.json.retry_input, false);
    for (const [status, code] of [['paused', 'paused'], ['paused', 'emergency_stop']]) {
      device.respond = () => ({ status, executed: 0, retryable: true, error: { code } });
      const r = await act();
      assert.equal(r.json.status_code, 423);
      assert.equal(r.json.retryable, undefined);
    }
  } finally { device.close(); await svc.stop(); }
});

test('bare cancel is its own origin (499), not user control or Mac failure; explicit pause evidence stays 423', async () => {
  const { svc, device } = await paired();
  const act = () => cli(svc, ['act', '[{"type":"click","x":1,"y":1}]', '--no-screenshot']);
  try {
    for (const [status, code] of [['paused', 'cancelled'], ['error', 'cancelled'], ['error', 'cancelled_after_delivery']]) {
      device.respond = () => ({ status, executed: code === 'cancelled' ? 0 : 1, retryable: true, error: { code },
        effect_reconciliation: { state: 'pending' } });
      const r = await act();
      assert.equal(r.json.status_code, 499, `${status}/${code}`);
      assert.equal(r.json.failure_origin, 'cancelled');
      assert.equal(r.json.retryable, undefined);
      assert.equal(r.json.requires_observation, true);
      assert.equal(r.json.automatic_replay_allowed, false);
      assert.deepEqual(r.json.effect_reconciliation, { state: 'pending' });
      assert.match(r.json.agent_instruction, /verify the effect/);
    }
    device.respond = () => ({ status: 'paused', executed: 0, error: { code: 'cancelled' }, client_state: { paused: false, stopped: true } });
    const stopped = await act();
    assert.equal(stopped.json.status_code, 423);
    assert.equal(stopped.json.failure_origin, 'user_control');
  } finally { device.close(); await svc.stop(); }
});

// --- momo review round 3 of #19: full executionReceipt sweep ---
test('pending/unknown background tail and other in-progress receipt evidence are never retryable', async () => {
  const { svc, device } = await paired();
  const act = () => cli(svc, ['act', '[{"type":"click","x":1,"y":1}]', '--no-screenshot']);
  const stepWith = (execution, extra = {}) => () => ({ status: 'error', executed: 0, error: { code: 'foreground_resource_busy' },
    action_results: [{ type: 'click', execution: { delivery_state: 'not_sent', ...execution }, ...extra }] });
  const cases = {
    repro: stepWith({ cleanup: { attempted: false, completed: null }, background_tail: { pending: true, restoration_verified: false } }),
    tail_unknown: stepWith({ cleanup: { attempted: false, completed: true }, background_tail: { pending: null, state: 'unknown', restoration_verified: false } }),
    tx_tail: stepWith({ cleanup: { attempted: false, completed: true } }, { transaction: { background_tail: { pending: true } } }),
    top_tail: () => ({ status: 'error', executed: 0, error: { code: 'foreground_resource_busy' },
      execution: { delivery_state: 'not_sent', cleanup: { attempted: false, completed: true }, background_tail: { pending: false, restoration_verified: false } } }),
    cleanup_null: stepWith({ cleanup: { attempted: false, completed: null } }),
    cleanup_recheck: stepWith({ cleanup: { attempted: false, completed: true }, cleanup_recheck: { version: 1, state: 'awaiting_observation' } }),
    key_pairs: stepWith({ cleanup: { attempted: false, completed: true }, native_key_pairs: { release_unresolved: true } }),
    events: stepWith({ cleanup: { attempted: false, completed: true }, events_posted_minimum: 1 }),
    continuation: stepWith({ cleanup: { attempted: false, completed: true }, continuation: { disposition: 'stop_and_report', task_continuation_allowed: false } }),
    focus_guard: stepWith({ cleanup: { attempted: false, completed: true } }, { transaction: { cua_focus_protection: { selected: true, worker_done: false } } }),
    restoration: stepWith({ cleanup: { attempted: false, completed: true } }, { transaction: { restoration: { attempted: true, succeeded: false } } }),
  };
  try {
    for (const [name, respond] of Object.entries(cases)) {
      device.respond = respond;
      const r = await act();
      assert.equal(r.json.status_code, 409, name);
      assert.equal(r.json.retryable, undefined, name);
    }
    for (const clean of [
      { cleanup: { attempted: false, completed: true } },
      { cleanup: { attempted: false, completed: null, requirement: 'not_required' } },
      { cleanup: { attempted: false, completed: true }, background_tail: { pending: false, state: 'not_pending', restoration_verified: true } },
    ]) {
      device.respond = stepWith(clean);
      assert.equal((await act()).json.retryable, true, JSON.stringify(clean));
    }
  } finally { device.close(); await svc.stop(); }
});

test('focus protection: any worker_error or unconfirmed restoration/pending flags block retryable', async () => {
  const { svc, device } = await paired();
  const act = () => cli(svc, ['act', '[{"type":"click","x":1,"y":1}]', '--no-screenshot']);
  const guard = g => () => ({ status: 'error', executed: 0, error: { code: 'foreground_resource_busy' },
    action_results: [{ type: 'click', execution: { delivery_state: 'not_sent', cleanup: { attempted: false, completed: true } }, transaction: { cua_focus_protection: g } }] });
  const clean = { selected: true, worker_done: true, finish_wait_timed_out: false, worker_error: null,
    owner_restoration_verified: true, tail_pending: false, theft_cleanup_pending: false };
  try {
    for (const g of [{ worker_error: 'BoundaryDenied' }, { ...clean, worker_error: 'BoundaryDenied' },
      { ...clean, owner_restoration_verified: undefined }, { ...clean, tail_pending: undefined }, { ...clean, theft_cleanup_pending: true }]) {
      device.respond = guard(g);
      assert.equal((await act()).json.retryable, undefined, JSON.stringify(g));
    }
    device.respond = guard(clean);
    assert.equal((await act()).json.retryable, true);
  } finally { device.close(); await svc.stop(); }
});
