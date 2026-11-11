import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { resumePrincipal } from '../src/lib/resume-intent.js';
import { createAgentLane } from '../src/lib/agent-lane.js';
import { safePause } from '../src/lib/device-lane.js';
import { issueResumeIntent } from '../scripts/issue-resume-intent.js';
const key = 'a'.repeat(64);
const time = 100000;
const claims = { kind: 'resume', device_id: 'd', user_id: 'owner', session_id: 's',
  pause_generation: 4, pause_epoch: 'epoch', nonce: '0123456789abcdef', issued_at: time - 1, expires_at: time + 1000 };
const signed = (c = claims) => ({ ...c, signature: crypto.createHmac('sha256', key).update(JSON.stringify(c)).digest('hex') });
test('owner-side issuer requires explicit intent and bounded scope; safe status drops unrelated fields', () => {
  assert.throws(() => issueResumeIntent(claims, { key, now: time }));
  assert.throws(() => issueResumeIntent(claims, { userIntent: 'resume', now: time }));
  const intent = issueResumeIntent(claims, { key, now: time, userIntent: 'resume' });
  assert.equal(resumePrincipal(intent, { key, deviceId: 'd', now: time }).user_id, 'owner');
  assert.deepEqual(safePause({ generation: 3, epoch: 'abcd', reason: 'user_takeover', emergency_stop: false,
    typed_text: 'private', user_id: 'do-not-trust' }), { generation: 3, epoch: 'abcd', reason: 'user_takeover', emergency_stop: false });
});
test('Resume derives principal only from authenticated bounded intent', () => {
  assert.deepEqual(resumePrincipal(signed(), { key, deviceId: 'd', now: time }), { authenticated: true, user_id: 'owner', session_id: 's' });
  for (const options of [{ key: null, deviceId: 'd', now: time }, { key, deviceId: 'other', now: time },
    { key, deviceId: 'd', now: time + 1001 }]) assert.throws(() => resumePrincipal(signed(), options));
  assert.throws(() => resumePrincipal({ ...signed(), user_id: 'attacker' }, { key, deviceId: 'd', now: time }));
  assert.throws(() => resumePrincipal(signed({ ...claims, expires_at: time + 60001 }), { key, deviceId: 'd', now: time }));
});
test('separate control message forwards signed intent without granting action-body authority', async (t) => {
  const sent = [];
  const { server } = createAgentLane({ cfg: { resumeIntentKey: key }, store: { get: () => ({ device_id: 'd' }) },
    hub: { dispatch: async (...args) => { sent.push(args); return { result: { status: 'ok', executed: 0 } }; } },
    token: 'local', now: () => time, log: { info() {}, error() {} } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = (params) => fetch('http://127.0.0.1:' + server.address().port + '/v1/execute', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-computer-remote-token': 'local' },
    body: JSON.stringify({ device: 'd', action: 'computer.resume', params }),
  });
  const ok = await post({ intent: signed(), principal: { authenticated: true, user_id: 'attacker' } });
  assert.equal(ok.status, 200); assert.equal(sent.length, 1);
  assert.equal(sent[0][2], 'control.resume');
  assert.equal(sent[0][1].principal.user_id, 'owner');
  const denied = await post({ intent: { ...signed(), user_id: 'attacker' }, authenticated: true });
  assert.equal(denied.status, 403); assert.equal(sent.length, 1);
});

