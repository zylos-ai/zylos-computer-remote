import test from 'node:test';
import assert from 'node:assert/strict';
import { accountDeviceView, safeAccountIdentity, safeAccountSession } from '../src/lib/account-session.js';
import { startService, SimDevice, cli, sleep } from './helpers.js';
import { mapResultStatus, preconditionRetryable } from '../src/lib/agent-lane.js';

const now = Date.now();
const account = { macos_user: 'fixture-user', macos_uid: 501 };
const sample = { ...account, console_user: 'fixture-user', console_uid: 501,
  is_console_user: true, account_session_checked_at: new Date(now).toISOString() };

test('account metadata validates identity, consistency and freshness without authorizing GUI work', () => {
  assert.deepEqual(safeAccountIdentity({ macos_user: 'bad/path', macos_uid: -1 }), { macos_user: null, macos_uid: null });
  assert.equal(safeAccountSession({ ...sample, console_uid: 502 }).is_console_user, null);
  assert.equal(safeAccountSession({ ...sample, console_uid: 502, console_user: null, is_console_user: false }).is_console_user, false);
  assert.equal(accountDeviceView(account, { accountSession: sample }, now).is_console_user, true);
  for (const time of [now + 30001, now - 5001]) {
    const view = accountDeviceView(account, { accountSession: sample }, time);
    assert.equal(view.is_console_user, null);
    assert.equal(view.console_uid, null);
  }
  assert.equal(accountDeviceView(account, null).is_console_user, null);
  assert.equal(mapResultStatus('error', 'session_not_on_console'), 409);
  assert.equal(mapResultStatus('error', 'console_session_unknown'), 409);
});

test('paired account-capable device publishes live account identity, legacy stays unknown', async () => {
  const service = await startService();
  const dev = new SimDevice({ baseURL: service.deviceURL });
  try {
    await dev.pair((await cli(service, ['pair-code'])).json.code);
    await dev.connect({ capabilities: ['account_session_v1'] });
    dev.send('status', { state: 'idle', ...sample, account_session_checked_at: new Date().toISOString() });
    await sleep(50);
    const get = async () => (await cli(service, ['devices'])).json.devices[0];
    assert.equal((await get()).is_console_user, true);
    assert.equal((await get()).macos_uid, 501);
    dev.send('status', { state: 'idle', ...sample, console_uid: 502, console_user: null,
      is_console_user: false, account_session_checked_at: new Date().toISOString() });
    await sleep(50);
    assert.equal((await get()).is_console_user, false);
    dev.ws.close();
    await dev.closed;
    await dev.connect({ capabilities: [] });
    dev.send('status', { state: 'idle', ...sample });
    await sleep(50);
    assert.equal((await get()).is_console_user, null);
    assert.equal((await get()).console_uid, null);
  } finally {
    dev.ws?.close();
    await service.stop();
  }
});

test('account refusals and explicit continuation blocks never advertise retry', async () => {
  const service = await startService();
  const dev = new SimDevice({ baseURL: service.deviceURL });
  try {
    await dev.pair((await cli(service, ['pair-code'])).json.code);
    await dev.connect({ capabilities: ['account_session_v1', 'background_preferred_policy_v1'] });
    for (const code of ['session_not_on_console', 'console_session_unknown']) {
      const body = { status: 'error', executed: 0, error: { code, message: 'Console unavailable' },
        task_continuation: { task_continuation_allowed: false, next_step: 'wait_for_console_session' } };
      assert.equal(preconditionRetryable({ ...body, task_continuation: undefined }), false);
      dev.respond = () => ({ ...body, retryable: true });
      const response = await cli(service, ['act', JSON.stringify([{ type: 'click', x: 1, y: 1 }]), '--no-screenshot']);
      assert.equal(response.json.status_code, 409);
      assert.equal(response.json.retryable, undefined);
      assert.equal(response.json.task_continuation.next_step, 'wait_for_console_session');
    }
    assert.equal(preconditionRetryable({ executed: 0, error: { code: 'stale_ref' },
      task_continuation: { task_continuation_allowed: false } }), false);
  } finally {
    dev.close();
    await service.stop();
  }
});
