import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { validateFileRequest, validateRootRequestResult, createFileRequests } from '../src/lib/file-transfer.js';
import { parseArgs, rootRequestParams } from '../scripts/computer.js';
import { startService, cli, SimDevice, sleep } from './helpers.js';

const requestId = '615112b9-48c1-4cea-b131-40f8b8af3d65';
const rootId = 'dd61bdbb-7fdf-4740-b8f7-cb40dd38e097';
const pause = { generation: 0, epoch: 'test-epoch', reason: null, emergency_stop: false };
const pending = () => ({ status: 'ok', request_id: requestId, state: 'pending', expires_at: Date.now() + 60_000, poll_after_ms: 1000, automatic_replay_allowed: false });
const approved = () => ({ status: 'ok', request_id: requestId, state: 'approved', root: { root_id: rootId, name: 'Invoices', permissions: ['read'] }, automatic_replay_allowed: false });

test('root request schema requires explicit UUID and bounded plain reason, never paths or write authority', () => {
  assert.deepEqual(validateFileRequest({ op: 'request_root', request_id: requestId, reason: 'Read reimbursement invoices', device: 'mac' }), { op: 'request_root', request_id: requestId, reason: 'Read reimbursement invoices' });
  for (const reason of ['', ' ', ' leading', 'trailing ', 'a'.repeat(301), 'a\nb', 'a\u0085b', 'a\u202eb', 'a\u2066b']) {
    assert.throws(() => validateFileRequest({ op: 'request_root', request_id: requestId, reason }));
  }
  for (const op of ['request_root', 'request_status', 'request_cancel']) {
    const body = { op, request_id: requestId, ...(op === 'request_root' ? { reason: 'Read invoices' } : {}) };
    for (const fields of [{ root_id: rootId }, { path: '/secret' }, { relative_path: 'secret' }, { suggested_path: '/secret' }, { writable: true }, { reason: op === 'request_root' ? undefined : 'extra' }]) {
      if (op === 'request_root' && Object.hasOwn(fields, 'reason')) continue;
      assert.throws(() => validateFileRequest({ ...body, ...fields }));
    }
    assert.throws(() => validateFileRequest({ ...body, request_id: 'not-a-uuid' }));
  }
});

test('new CLI commands reject extra flags, duplicate options, missing values and positional ambiguity before transport', () => {
  const initial = ['files', 'request-root', '--reason', 'Read invoices', '--request-id', requestId, '--device', 'mac'];
  assert.deepEqual(rootRequestParams(parseArgs(initial)), { op: 'request_root', request_id: requestId, reason: 'Read invoices' });
  assert.deepEqual(rootRequestParams(parseArgs(['files', 'request-status', requestId])), { op: 'request_status', request_id: requestId });
  assert.deepEqual(rootRequestParams(parseArgs(['files', 'request-cancel', requestId])), { op: 'request_cancel', request_id: requestId });
  for (const args of [
    [...initial, '--root', rootId], [...initial, '--path', '/secret'], [...initial, '--unknown'], [...initial, 'extra'],
    [...initial, '--reason', 'other'], [...initial, '--device', 'other'], [...initial, '-d', 'other'],
    ['files', 'request-root', '--reason', 'Read invoices'], ['files', 'request-root', '--request-id'],
    ['files', 'request-status', requestId, '--reason', 'extra'], ['files', 'request-cancel', requestId, '--request-id', requestId],
    ['files', 'request-status', requestId, '--device'],
    ['files', '--device', 'one', 'request-status', requestId, '--device', 'two'],
  ]) assert.throws(() => rootRequestParams(parseArgs(args)), undefined, args.join(' '));
  assert.equal(rootRequestParams(parseArgs(['files', 'roots'])), null);
});

test('approval response validation permits only typed status and opaque grant metadata', () => {
  assert.deepEqual(validateRootRequestResult(pending(), requestId).state, 'pending');
  assert.deepEqual(validateRootRequestResult(approved(), requestId), approved());
  const writable = approved(); writable.root.permissions.push('write');
  assert.deepEqual(validateRootRequestResult(writable, requestId).root.permissions, ['read', 'write']);
  const wire = { ...approved(), v: 1, id: crypto.randomUUID(), type: 'file.result', call_id: crypto.randomUUID() };
  assert.deepEqual(validateRootRequestResult(wire, requestId), approved());
  for (const state of ['denied', 'cancelled', 'expired', 'failed']) assert.equal(validateRootRequestResult({ status: 'ok', request_id: requestId, state, reason_code: 'owner_denied', automatic_replay_allowed: false }, requestId).state, state);
  for (const value of [
    { ...pending(), expires_at: NaN }, { ...pending(), poll_after_ms: 0 }, { ...pending(), automatic_replay_allowed: true },
    { ...approved(), request_id: crypto.randomUUID() }, { ...approved(), path: '/private' }, { ...approved(), principal: 'private' },
    { ...approved(), root: { ...approved().root, path: '/private' } }, { ...approved(), root: { ...approved().root, permissions: ['write'] } },
    { ...approved(), root: { ...approved().root, name: 'bad\nname' } }, { ...approved(), reason: 'private reason' },
    { ...approved(), root: { ...approved().root, name: '/private/path' } },
    { status: 'ok', request_id: requestId, state: 'failed', reason_code: '/private/error', automatic_replay_allowed: false },
  ]) assert.throws(() => validateRootRequestResult(value, requestId));
});

test('preflight capability and dispatch reconnect defense reject before send without changing ordinary file capability', async () => {
  let sends = 0;
  const hub = new Hub({ callTimeoutMs: 100 }, { info() {} });
  const conn = new DeviceConn({ readyState: 1, send: () => sends++ }, 'mac');
  conn.capabilities = ['file_transfer_v1']; conn.state = 'idle'; conn.pause = pause; hub.register(conn);
  const api = createFileRequests({ resolveDevice: () => ({ device_id: 'mac' }), hub });
  assert.equal((await api({ op: 'request_root', request_id: requestId, reason: 'Read invoices' })).status_code, 426);
  for (const op of ['request_root', 'request_status', 'request_cancel']) assert.deepEqual(await hub.dispatch('mac', { op, request_id: requestId, call_id: op }, 'file.request'), { error: 'capability_unavailable', dispatch_state: 'not_sent' });
  assert.equal(sends, 0);
  conn.capabilities.push('file_root_request_v1');
  const replacement = new DeviceConn({ readyState: 1, send: () => sends++ }, 'mac'); replacement.capabilities = ['file_transfer_v1'];
  hub.register(replacement);
  assert.deepEqual(await hub.dispatch('mac', { op: 'request_status', request_id: requestId, call_id: 'replacement' }, 'file.request'), { error: 'capability_unavailable', dispatch_state: 'not_sent' });
  assert.equal(sends, 0);
});

test('API does not forward private success/error payloads and rejects changed connection/pause', async () => {
  let result = pending(), current, replace = false, dispatches = 0;
  const hub = { live: () => current, session: () => ({ id: 'session' }), dispatch: async () => { dispatches++; if (replace) current = { ...current }; return { result }; } };
  current = { capabilities: ['file_transfer_v1', 'file_root_request_v1'], state: 'idle', pause };
  const api = createFileRequests({ resolveDevice: () => ({ device_id: 'mac' }), hub });
  assert.equal((await api({ op: 'request_root', request_id: requestId, reason: 'Read invoices' })).body.state, 'pending');
  result = { ...approved(), path: '/private/path' };
  const unsafe = await api({ op: 'request_status', request_id: requestId });
  assert.equal(unsafe.status_code, 502); assert.equal(JSON.stringify(unsafe).includes('/private'), false);
  result = { status: 'error', error: { code: 'request_rate_limited', message: '/private/path', retry_after_ms: 30_000 }, reason: 'private' };
  const denied = await api({ op: 'request_status', request_id: requestId });
  assert.equal(denied.body.error.code, 'request_rate_limited'); assert.equal(denied.body.error.retry_after_ms, 30_000); assert.equal(JSON.stringify(denied).includes('/private'), false);
  result = approved(); replace = true;
  assert.equal((await api({ op: 'request_status', request_id: requestId })).body.error.code, 'file_connection_changed');
  const prior = dispatches; current.pause = { ...pause, reason: 'local_pause' };
  assert.equal((await api({ op: 'request_cancel', request_id: requestId })).body.error.code, 'client_not_ready'); assert.equal(dispatches, prior);
});

test('authenticated real gateway/CLI sends one async request then explicit status/cancel, without polling or exposing paths', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  const frames = [];
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect({ capabilities: ['file_transfer_v1', 'file_root_request_v1'] });
    dev.send('status', { state: 'idle', pause });
    let terminal = null, protocolError = false;
    dev.ws.on('message', raw => {
      const message = JSON.parse(raw); if (message.type !== 'file.request') return;
      frames.push(message);
      const result = protocolError ? { status: 'error', error: { code: 'request_rate_limited', message: '/private/never-export', retry_after_ms: 1000 } } : message.op === 'request_cancel' ? { status: 'ok', request_id: requestId, state: 'cancelled', reason_code: 'agent_cancelled', automatic_replay_allowed: false } : terminal || pending();
      dev.send('file.result', { ...result, call_id: message.call_id });
    });
    await sleep(30);
    const initial = await cli(svc, ['files', 'request-root', '--reason', 'Read invoices', '--request-id', requestId]);
    assert.equal(initial.code, 0, initial.stderr); assert.equal(initial.json.state, 'pending'); assert.equal(frames.length, 1);
    assert.equal(frames[0].op, 'request_root'); assert.equal(frames[0].request_id, requestId); assert.equal(frames[0].reason, 'Read invoices');
    await sleep(40); assert.equal(frames.length, 1, 'CLI must not poll or replay');
    terminal = approved();
    const status = await cli(svc, ['files', 'request-status', requestId]);
    assert.equal(status.code, 0, status.stderr); assert.deepEqual(status.json.root, approved().root);
    const cancelled = await cli(svc, ['files', 'request-cancel', requestId]);
    assert.equal(cancelled.code, 0, cancelled.stderr); assert.equal(cancelled.json.state, 'cancelled');
    assert.deepEqual(frames.map(x => x.op), ['request_root', 'request_status', 'request_cancel']);
    const bad = await cli(svc, ['files', 'request-root', '--reason', 'Read invoices']);
    assert.equal(bad.code, 1); assert.equal(bad.json.code, 'invalid_file_request'); assert.equal(frames.length, 3);
    const duplicate = await cli(svc, ['files', 'request-status', requestId, '--device', 'one', '--device', 'two']);
    assert.equal(duplicate.code, 1); assert.equal(duplicate.json.code, 'invalid_file_request'); assert.equal(frames.length, 3);
    protocolError = true;
    const refused = await cli(svc, ['files', 'request-root', '--reason', 'Read invoices', '--request-id', requestId]);
    assert.equal(refused.code, 1); assert.equal(refused.json.code, 'request_rate_limited');
    assert.deepEqual(refused.json.recovery, { request_id: requestId, next_step: 'request_status', automatic_replay_allowed: false, retry_after_ms: 1000 });
    assert.equal(refused.stderr.includes('/private/never-export'), false); assert.equal(frames.length, 4);
    await sleep(40); assert.equal(frames.length, 4, 'Refusal must preserve the ID without retrying');
  } finally { dev.close(); await svc.stop(); }
});
