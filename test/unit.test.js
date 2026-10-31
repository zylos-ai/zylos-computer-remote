import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { normalizeAction, buildBatchParams, interpretExecute } from '../src/lib/actions.js';
import { parseDevicePublicKey, verifyDeviceSignature, normalizePairingCode, newPairingCode } from '../src/lib/crypto.js';
import { validateActions, hasProxyHeaders, mapResultStatus } from '../src/lib/agent-lane.js';
import { actParams } from '../scripts/computer.js';

test('normalizeAction maps Claude computer-tool shapes', () => {
  assert.deepEqual(normalizeAction({ action: 'right_click', coordinate: [1, 2] }), { type: 'click', x: 1, y: 2, button: 'right' });
  assert.deepEqual(normalizeAction({ action: 'left_click_drag', start_coordinate: [1, 2], coordinate: [3, 4] }), { type: 'drag', path: [{ x: 1, y: 2 }, { x: 3, y: 4 }] });
  assert.deepEqual(normalizeAction({ type: 'keypress', keys: ['Command', 'Option', 'Escape'] }), { type: 'keypress', keys: ['cmd', 'alt', 'esc'] });
  assert.deepEqual(normalizeAction({ type: 'focus_app', bundle_id: 'com.tinyspeck.slackmacgap' }), { type: 'focus_app', bundle_id: 'com.tinyspeck.slackmacgap' });
  assert.throws(() => normalizeAction({ type: 'click' }), /needs x,y/);
  assert.throws(() => normalizeAction({ type: 'wait', ms: 6000 }), /0\.\.5000/);
  assert.throws(() => normalizeAction({ type: 'type', text: '' }), /non-empty/);
  assert.throws(() => normalizeAction({ type: 'zoom' }), /unsupported/);
  assert.throws(() => buildBatchParams({ actions: [] }), /non-empty/);
});

test('actParams accepts a bare array or an object, CLI flags fill in', () => {
  assert.deepEqual(actParams('[{"type":"screenshot"}]', { app: 'com.apple.Notes', noShot: true }), {
    device: undefined, params: { actions: [{ type: 'screenshot' }], target_app: 'com.apple.Notes', screenshot_after: false },
  });
  assert.equal(actParams('{"device":"d1","actions":[{"type":"screenshot"}]}', {}).device, 'd1');
  assert.throws(() => actParams('nope', {}), /invalid JSON/);
});

test('interpretExecute never returns base64 and adds guidance on failure', () => {
  const saved = [];
  const out = interpretExecute({ status_code: 200, body: { call_id: 'c', status: 'ok', executed: 1, screenshot: { mime: 'image/png', b64: 'QUJD', width: 3, height: 4, scale: 2 } } }, { save: (s) => { saved.push(s.b64); return '/tmp/x.png'; } });
  assert.deepEqual(out.screenshot, { path: '/tmp/x.png', width: 3, height: 4, scale: 2, mime: 'image/png' });
  assert.ok(!JSON.stringify(out).includes('QUJD'));
  const off = interpretExecute({ status_code: 503, body: { error: 'device_offline' } });
  assert.equal(off.ok, false);
  assert.match(off.agent_instruction, /offline/);
});

test('server-side validation + status mapping', () => {
  assert.equal(validateActions([{ type: 'click', x: 1, y: 1 }], 10), '');
  assert.match(validateActions([{ type: 'wait' }], 10), /ms must be/);
  assert.match(validateActions(new Array(11).fill({ type: 'screenshot' }), 10), /at most 10/);
  assert.deepEqual(['ok', 'needs_app_grant', 'blocked_by_policy', 'paused', 'weird'].map(mapResultStatus), [200, 403, 403, 500, 500]);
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
