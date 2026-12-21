import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { normalizeAction, buildBatchParams, interpretExecute } from '../src/lib/actions.js';
import { parseDevicePublicKey, verifyDeviceSignature, normalizePairingCode, newPairingCode } from '../src/lib/crypto.js';
import { validateActions, hasProxyHeaders, mapResultStatus } from '../src/lib/agent-lane.js';
import { safeAuthorization } from '../src/lib/device-lane.js';
import { actParams } from '../scripts/computer.js';

test('normalizeAction maps Claude computer-tool shapes', () => {
  assert.deepEqual(normalizeAction({ action: 'right_click', coordinate: [1, 2] }), { type: 'click', x: 1, y: 2, button: 'right' });
  assert.deepEqual(normalizeAction({ action: 'left_click_drag', start_coordinate: [1, 2], coordinate: [3, 4] }), { type: 'drag', path: [{ x: 1, y: 2 }, { x: 3, y: 4 }] });
  assert.deepEqual(normalizeAction({ type: 'keypress', keys: ['Command', 'Option', 'Escape'] }), { type: 'keypress', keys: ['cmd', 'alt', 'esc'] });
  assert.deepEqual(normalizeAction({ type: 'focus_app', bundle_id: 'com.tinyspeck.slackmacgap' }), { type: 'focus_app', bundle_id: 'com.tinyspeck.slackmacgap' });
  assert.deepEqual(normalizeAction({ type: 'ax_click', coordinate: [4, 5] }), { type: 'ax_click', x: 4, y: 5 });
  assert.deepEqual(normalizeAction({ type: 'ax_action', ref: 'ax:1:2', ax_action: 'focus' }), { type: 'ax_action', ref: 'ax:1:2', action: 'focus' });
  assert.deepEqual(normalizeAction({ type: 'ax_action', ref: 'ax:1:2', action: 'focus' }), { type: 'ax_action', ref: 'ax:1:2', action: 'focus' });
  assert.deepEqual(normalizeAction({ type: 'ax_set_value', ref: 'ax:1:2', value: 'v' }), { type: 'ax_set_value', ref: 'ax:1:2', value: 'v' });
  assert.deepEqual(normalizeAction({ type: 'ax_type', text: 't' }), { type: 'ax_type', text: 't' });
  assert.deepEqual(normalizeAction({
    type: 'type', text: 'replacement', mode: 'replace', delivery_mode: 'auto',
    bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001,
    expect: { match: { role: 'AXTextArea', focused: true }, value_equals: 'replacement' },
  }), {
    type: 'type', text: 'replacement', mode: 'replace', delivery_mode: 'auto',
    bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001,
    expect: { match: { role: 'AXTextArea', focused: true }, value_equals: 'replacement' },
  });
  assert.throws(() => normalizeAction({ type: 'type', text: 'x', delivery_mode: 'background' }), /auto\|foreground/);
  assert.deepEqual(normalizeAction({
    type: 'ax_snapshot', bundle_id: 'com.apple.finder', pid: 501,
    window_id: 'axw:501:0', max_depth: 2, max_nodes: 16,
  }), {
    type: 'ax_snapshot', bundle_id: 'com.apple.finder', pid: 501,
    window_id: 'axw:501:0', max_depth: 2, max_nodes: 16,
  });
  assert.throws(() => normalizeAction({ type: 'ax_snapshot', pid: 0 }), /positive integer/);
  assert.throws(() => normalizeAction({ type: 'ax_snapshot', window_id: 7001 }), /AX window id/);
  assert.deepEqual(normalizeAction({ type: 'list_windows', bundle_id: 'com.apple.finder' }), {
    type: 'list_windows', bundle_id: 'com.apple.finder',
  });
  assert.throws(() => normalizeAction({ type: 'list_windows', bundle_id: '' }), /non-empty string/);
  assert.deepEqual(normalizeAction({
    type: 'wait', ms: 0, bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 'axw:501:0', poll_ms: 25,
    until: { match: { role: 'AXTextArea' }, value_equals: 'ready' },
  }), {
    type: 'wait', ms: 0, bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 'axw:501:0', poll_ms: 50,
    until: { match: { role: 'AXTextArea' }, value_equals: 'ready' },
  });
  assert.throws(() => normalizeAction({ type: 'wait', ms: 0, until: { match: { value: 'secret' } } }), /unsupported field value/);
  assert.deepEqual(normalizeAction({
    type: 'background_click', coordinate: [10.4, 20.6], bundle_id: 'com.apple.TextEdit',
    pid: 501, window_id: 7001, button: 'right',
  }), {
    type: 'background_click', x: 10, y: 21, bundle_id: 'com.apple.TextEdit',
    pid: 501, window_id: 7001, button: 'right',
  });
  assert.deepEqual(normalizeAction({
    type: 'background_double_click', x: 4, y: 5, pid: 501, window_id: 7001,
  }), {
    type: 'background_double_click', x: 4, y: 5, pid: 501, window_id: 7001, button: 'left',
  });
  assert.deepEqual(normalizeAction({ type: 'background_scroll', x: 4, y: 5, scroll_y: 3, pid: 501, window_id: 7001 }), { type: 'background_scroll', x: 4, y: 5, pid: 501, window_id: 7001, scroll_x: 0, scroll_y: 3 });
  assert.deepEqual(normalizeAction({
    type: 'background_scroll', x: 4, y: 5, scroll_y: 3, pid: 501, window_id: 7001,
    expect: { match: { role: 'AXScrollBar', enabled: true }, value_equals: '', timeout_ms: 750, poll_ms: 25 },
  }), {
    type: 'background_scroll', x: 4, y: 5, pid: 501, window_id: 7001, scroll_x: 0, scroll_y: 3,
    expect: { match: { role: 'AXScrollBar', enabled: true }, value_equals: '', timeout_ms: 750, poll_ms: 50 },
  });
  assert.deepEqual(normalizeAction({ type: 'background_move', x: 4, y: 5, pid: 501, window_id: 7001 }), { type: 'background_move', x: 4, y: 5, pid: 501, window_id: 7001 });
  assert.deepEqual(normalizeAction({ type: 'background_drag', path: [{ x: 1, y: 2 }, { x: 3, y: 4 }], pid: 501, window_id: 7001 }), { type: 'background_drag', path: [{ x: 1, y: 2 }, { x: 3, y: 4 }], pid: 501, window_id: 7001, button: 'left' });
  assert.deepEqual(normalizeAction({ type: 'background_keypress', keys: 'cmd+s', bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001 }), { type: 'background_keypress', bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001, keys: ['cmd', 's'] });
  assert.throws(() => normalizeAction({ type: 'background_type', text: 'x', pid: 501, window_id: 7001, expect: { match: { value: 'secret' } } }), /unsupported field value/);
  assert.deepEqual(normalizeAction({
    type: 'background_scroll', x: 4, y: 5, scroll_y: -3, pid: 501, window_id: 7001,
    expect: { match: { role: 'AXScrollBar', numeric_value_not: 0.25 } },
  }).expect.match, { role: 'AXScrollBar', numeric_value_not: 0.25 });
  assert.deepEqual(normalizeAction({ type: 'background_type', text: 'x', bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001 }), { type: 'background_type', bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001, text: 'x' });
  assert.deepEqual(normalizeAction({
    type: 'background_click', x: 1, y: 2, bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001,
    expect: { match: { role: 'AXCheckBox', enabled: true, focused: false, selected: true, expanded: true, checked: true } },
  }).expect.match, { role: 'AXCheckBox', enabled: true, focused: false, selected: true, expanded: true, checked: true });
  assert.throws(() => normalizeAction({ type: 'background_click', x: 1, y: 2, pid: 501 }), /positive CGWindowID/);
  assert.throws(() => normalizeAction({ type: 'background_click', x: 1, y: 2, pid: 501, window_id: 1, button: 'primary' }), /left\|right\|middle/);
  assert.throws(() => buildBatchParams({
    actions: [{ type: 'background_click', x: 1, y: 2, pid: 501, window_id: 1 }],
  }), /bundle_id or target_app/);
  assert.equal(buildBatchParams({
    target_app: 'com.apple.TextEdit',
    actions: [{ type: 'background_click', x: 1, y: 2, pid: 501, window_id: 1 }],
  }).actions[0].type, 'background_click');
  assert.throws(() => normalizeAction({ type: 'click' }), /needs x,y/);
  assert.throws(() => normalizeAction({ type: 'wait', ms: 6000 }), /0\.\.5000/);
  assert.throws(() => normalizeAction({ type: 'type', text: '' }), /non-empty/);
  assert.throws(() => normalizeAction({ type: 'zoom' }), /unsupported/);
  assert.throws(() => buildBatchParams({ actions: [] }), /non-empty/);
});

test('batch target_app rejects values that could become bogus permission targets', () => {
  for (const target_app of [{ bundle_id: 'test.app' }, [], 1, true, false, null, '', '  ']) {
    assert.throws(() => buildBatchParams({ target_app, actions: [{ type: 'ax_inspect' }] }), /target_app must be a non-empty string/);
  }
  assert.equal(buildBatchParams({ target_app: 'test.app', actions: [{ type: 'ax_inspect' }] }).target_app, 'test.app');
  assert.equal(Object.hasOwn(buildBatchParams({ actions: [{ type: 'ax_inspect' }] }), 'target_app'), false);
});

test('actParams accepts a bare array or an object, CLI flags fill in', () => {
  assert.deepEqual(actParams('[{"type":"screenshot"}]', { app: 'com.apple.Notes', noShot: true }), {
    device: undefined, params: { actions: [{ type: 'screenshot' }], interaction_policy: 'background_preferred', target_app: 'com.apple.Notes', screenshot_after: false },
  });
  assert.equal(actParams('{"device":"d1","actions":[{"type":"screenshot"}]}', {}).device, 'd1');
  assert.throws(() => actParams('nope', {}), /invalid JSON/);
});

test('interpretExecute never returns base64 and adds guidance on failure', () => {
  const saved = [];
  const out = interpretExecute({ status_code: 200, body: { call_id: 'c', status: 'ok', executed: 1, screenshot: { mime: 'image/png', b64: 'QUJD', width: 3, height: 4, scale: 2 } } }, { save: (s) => { saved.push(s.b64); return '/tmp/x.png'; } });
  assert.deepEqual(out.screenshot, { path: '/tmp/x.png', width: 3, height: 4, scale: 2, mime: 'image/png' });
  assert.ok(!JSON.stringify(out).includes('QUJD'));
  const semantic = interpretExecute({ status_code: 200, body: {
    status: 'ok',
    windows: [{ window_id: 'axw:501:0' }],
    window_discovery: { source: 'core_graphics', ax_windows: { status: 'error', ax_error: -25204 } },
    elements: [{ ref: 'ax:1:2' }],
    ax_snapshot: { snapshot_id: 1 },
    post_ax_snapshot: { snapshot_id: 2 },
    postcondition_error: { code: 'snapshot_timeout' },
    action_results: [{ delivery: 'delivered_unverified' }],
    verifications: [{ action: 'background_scroll', status: 'verified' }],
  } });
  assert.equal(semantic.windows[0].window_id, 'axw:501:0');
  assert.equal(semantic.window_discovery.ax_windows.ax_error, -25204);
  assert.equal(semantic.elements[0].ref, 'ax:1:2');
  assert.equal(semantic.ax_snapshot.snapshot_id, 1);
  assert.equal(semantic.post_ax_snapshot.snapshot_id, 2);
  assert.equal(semantic.postcondition_error.code, 'snapshot_timeout');
  assert.equal(semantic.action_results[0].delivery, 'delivered_unverified');
  assert.equal(semantic.verifications[0].status, 'verified');
  const off = interpretExecute({ status_code: 503, body: { error: 'device_offline' } });
  assert.equal(off.ok, false);
  assert.match(off.agent_instruction, /offline/);
});

test('server-side validation + status mapping', () => {
  assert.equal(validateActions([{ type: 'click', x: 1, y: 1 }], 10), '');
  assert.equal(validateActions([{ type: 'ax_action', ref: 'ax:1:2', action: 'press' }], 10), '');
  assert.equal(validateActions([{ type: 'type', text: 'x', mode: 'replace', delivery_mode: 'auto', pid: 501, window_id: 7001 }], 10), '');
  assert.match(validateActions([{ type: 'type', text: 'x', mode: 'overwrite' }], 10), /insert\|replace/);
  assert.match(validateActions([{ type: 'ax_action' }], 10), /ref is required/);
  assert.equal(validateActions([{ type: 'background_click', x: 1, y: 2, pid: 501, window_id: 7001, button: 'left' }], 10, 'com.apple.TextEdit'), '');
  assert.equal(validateActions([{ type: 'background_double_click', x: 1, y: 2, bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001 }], 10), '');
  assert.equal(validateActions([{ type: 'background_scroll', x: 1, y: 2, scroll_x: 0, scroll_y: 3, bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001 }], 10), '');
  assert.equal(validateActions([{ type: 'background_move', x: 1, y: 2, bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001 }], 10), '');
  assert.equal(validateActions([{ type: 'background_drag', path: [{ x: 1, y: 2 }, { x: 3, y: 4 }], bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001 }], 10), '');
  assert.equal(validateActions([{ type: 'background_keypress', keys: ['cmd', 's'], bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001 }], 10), '');
  assert.equal(validateActions([{
    type: 'background_scroll', x: 1, y: 2, scroll_x: 0, scroll_y: 3,
    bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001,
    expect: { match: { role: 'AXScrollBar', numeric_value_not: 0.25 }, timeout_ms: 500, poll_ms: 50 },
  }], 10), '');
  assert.match(validateActions([{
    type: 'background_type', text: 'x', bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001,
    expect: { match: { value: 'secret' } },
  }], 10), /unsupported field value/);
  assert.equal(validateActions([{ type: 'background_type', text: 'x', bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 7001 }], 10), '');
  assert.match(validateActions([{ type: 'background_click', x: 1, y: 2, pid: 501, window_id: 0 }], 10), /positive CGWindowID/);
  assert.match(validateActions([{ type: 'background_click', x: 1, y: 2, pid: 0, window_id: 7001 }], 10), /positive integer/);
  assert.match(validateActions([{ type: 'background_click', x: 1, y: Number.NaN, pid: 501, window_id: 7001 }], 10), /finite x\/y/);
  assert.match(validateActions([{ type: 'background_click', x: 1, y: 2, pid: 501, window_id: 7001 }], 10), /bundle_id or target_app/);
  assert.equal(validateActions([{ type: 'ax_snapshot', bundle_id: 'com.apple.finder', pid: 501, window_id: 'axw:501:0' }], 10), '');
  assert.equal(validateActions([{ type: 'list_windows', bundle_id: 'com.apple.finder' }], 10), '');
  assert.match(validateActions([{ type: 'list_windows', bundle_id: '' }], 10), /non-empty string/);
  assert.match(validateActions([{ type: 'ax_snapshot', pid: 0 }], 10), /positive integer/);
  assert.match(validateActions([{ type: 'ax_snapshot', window_id: 7001 }], 10), /AX window id/);
  assert.equal(validateActions([{
    type: 'wait', ms: 0, bundle_id: 'com.apple.TextEdit', pid: 501, window_id: 'axw:501:0', poll_ms: 50,
    until: { match: { role: 'AXTextArea' }, value_equals: 'ready' },
  }], 10), '');
  assert.match(validateActions([{ type: 'wait', ms: 0, until: { match: { value: 'secret' } } }], 10), /until\.match has unsupported field value/);
  assert.match(validateActions([{ type: 'wait' }], 10), /ms must be/);
  assert.match(validateActions(new Array(11).fill({ type: 'screenshot' }), 10), /at most 10/);
  assert.deepEqual(['ok', 'needs_app_grant', 'blocked_by_policy', 'paused', 'weird'].map(mapResultStatus), [200, 403, 403, 423, 500]);
  assert.equal(hasProxyHeaders({ 'x-forwarded-proto': 'https' }), true);
  assert.equal(hasProxyHeaders({ host: 'x', 'content-type': 'a' }), false);
});

test('keys/signatures: SPKI or raw point; DER or raw r||s; url-safe base64', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const point = parseDevicePublicKey(spki.toString('base64'));
  assert.equal(point.length, 65);
  assert.deepEqual(parseDevicePublicKey(spki.subarray(-65).toString('base64url')), point);
  const msg = 'nonce|dev|123';
  for (const enc of ['der', 'ieee-p1363']) {
    const sig = crypto.sign('sha256', Buffer.from(msg), { key: privateKey, dsaEncoding: enc });
    assert.equal(verifyDeviceSignature(point, msg, sig.toString('base64')), true, enc);
    assert.equal(verifyDeviceSignature(point, msg + 'x', sig.toString('base64')), false, enc);
  }
  const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey.export({ format: 'der', type: 'spki' });
  assert.equal(parseDevicePublicKey(p384.toString('base64')), null);
  assert.equal(parseDevicePublicKey('not base64!'), null);
  assert.equal(verifyDeviceSignature(point, msg, '%%%'), false);
});

test('pairing codes', () => {
  assert.match(newPairingCode(), /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(normalizePairingCode('abcd-efgh '), 'ABCDEFGH');
});

test('authorization status is reduced to privacy-safe metadata', () => {
  assert.deepEqual(safeAuthorization({
    revision: 7,
    credential: 'ready',
    grants_revision: 6,
    grants: { 'com.example.Secret': 'always' },
    session_grants: [['private-session', ['com.example.Secret']]],
    typed_text: 'never expose this',
  }), { revision: 7, grants_revision: 6, credential: 'ready' });
  assert.deepEqual(safeAuthorization({ revision: -1, credential: 'secret-value', grants_revision: 1.5 }), {});
  assert.deepEqual(safeAuthorization(null), {});
});


test('explicit AX inspection reaches bounded native depth/node budgets while default stays small', () => {
  const target = { type:'ax_snapshot',bundle_id:'owned.test',pid:42,window_id:'axw:42:0' };
  const deep = normalizeAction({ ...target,max_depth:25,max_nodes:1024,timeout_ms:2500 });
  assert.equal(deep.max_depth,25); assert.equal(deep.max_nodes,1024); assert.equal(deep.timeout_ms,2500);
  const capped = normalizeAction({ ...target,max_depth:999,max_nodes:99999,timeout_ms:99999 });
  assert.equal(capped.max_depth,32); assert.equal(capped.max_nodes,1024); assert.equal(capped.timeout_ms,8000);
  const small = normalizeAction(target); assert.equal(small.max_depth,5); assert.equal(small.max_nodes,128);
  assert.equal(normalizeAction({ ...target,max_depth:-1,max_nodes:-1 }).max_depth,0);
  assert.equal(normalizeAction({ ...target,max_depth:-1,max_nodes:-1 }).max_nodes,1);
  assert.throws(() => normalizeAction({ ...target,window_id:209819 }),/AX window id/);
});


test('CLI exposes validated focus-tail snapshots without private fields', () => {
  const body = { status: 'ok', executed: 1 };
  const read = snapshot => interpretExecute({ status_code: 200,
    body: { ...body, focus_tail_feedback: snapshot } }).focus_tail_feedback;
  assert.deepEqual(read({ version: 1, sequence: 2, state: 'clear', private: 'ignored' }),
    { version: 1, sequence: 2, state: 'clear' });
  assert.equal(read({ version: 1, sequence: 2, state: 'pending' }), undefined);
  assert.equal(read({ version: 1, sequence: 0, state: 'clear' }), undefined);
  const pending = {
    state: 'awaiting_focus_tail', delivery_state: 'sent', error_code: null,
    mutation_blocked: false, automatic_replay_allowed: false, protection_lineage: 8,
    cleanup: { completed: null, tail_pending: true, target_cleanup_completed: true },
  };
  const pendingSnapshot = { version: 1, sequence: 3, state: 'pending' };
  const fromOutcome = (outcome, snapshot) => interpretExecute({ status_code: 200,
    body: { ...body, native_outcomes: [outcome], focus_tail_feedback: snapshot } });
  assert.deepEqual(fromOutcome(pending, pendingSnapshot).focus_tail_feedback, pendingSnapshot);
  const unresolved = {
    ...pending, state: 'cleanup_unverified', owner_tail_disposition: 'unresolved', mutation_blocked: true,
    target_process_changed: true,
    cleanup: { ...pending.cleanup, tail_pending: false, owner_restoration_verified: false },
  };
  const result = fromOutcome(unresolved, { version: 1, sequence: 4, state: 'clear' });
  assert.equal(result.focus_tail_feedback, undefined);
  assert.equal(result.native_outcomes[0].owner_tail_disposition, 'unresolved');
  assert.equal(result.native_outcomes[0].target_process_changed, true);
  assert.deepEqual(result.native_outcomes[0].cleanup, unresolved.cleanup);
  const released = {
    ...unresolved, state: 'tail_authority_released', owner_tail_disposition: 'revoked_clean',
    mutation_blocked: false,
  };
  const releasedResult = fromOutcome(released, { version: 1, sequence: 5, state: 'uncertain' });
  assert.equal(releasedResult.native_outcomes[0].state, released.state);
  assert.equal(releasedResult.native_outcomes[0].owner_tail_disposition, 'revoked_clean');
  assert.equal(releasedResult.native_outcomes[0].target_process_changed, true);
  assert.equal(releasedResult.native_outcomes[0].mutation_blocked, false);
  assert.deepEqual(releasedResult.native_outcomes[0].cleanup, released.cleanup);
  assert.equal(releasedResult.focus_tail_feedback.state, 'uncertain');
  assert.equal(fromOutcome(released, { version: 1, sequence: 6, state: 'clear' }).focus_tail_feedback, undefined);
  const advisory = fromOutcome({ ...released, target_process_changed: undefined,
    owner_restoration_unverified: true }, { version: 1, sequence: 7, state: 'uncertain' });
  assert.equal(advisory.native_outcomes[0].owner_restoration_unverified, true);
  assert.equal(advisory.native_outcomes[0].mutation_blocked, false);
  assert.equal(advisory.focus_tail_feedback.state, 'uncertain');
  const invalid = fromOutcome({ ...unresolved, owner_tail_disposition: 'private data' });
  assert.equal(invalid.native_outcomes[0].owner_tail_disposition, null);
});
