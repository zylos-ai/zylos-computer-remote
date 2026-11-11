import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { validateFileRequest, createFileRequests } from '../src/lib/file-transfer.js';
import { pullFile } from '../scripts/file-pull.js';
import { startService, cli, postJSON, SimDevice, sleep } from './helpers.js';
const pause = { generation: 0, epoch: 'test-epoch', reason: null, emergency_stop: false };

function mockRequest(bytes, alter = x => x) {
  const calls = [];
  return { calls, async request(p) {
    calls.push(p);
    if (p.op === 'stat') return { status: 'ok', source_id: 'source-1', name: 'payload.bin', size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), chunk_bytes: 65536 };
    if (p.op === 'close') return { status: 'ok' };
    const part = bytes.subarray(p.offset, p.offset + 65536);
    return alter({ status: 'ok', source_id: 'source-1', offset: p.offset, bytes: part.length, data_base64: part.toString('base64'), eof: p.offset + part.length === bytes.length });
  } };
}

test('validated API rejects ungranted path addressing and oversized control requests', () => {
  for (const body of [null, { op: 'delete', root_id: 'r' }, { op: 'stat', root_id: 'r', relative_path: '../secret' }, { op: 'stat', root_id: 'r', relative_path: '/secret' }, { op: 'stat', root_id: 'r', relative_path: 'a\\b' }, { op: 'read', root_id: 'r', source_id: 's', offset: -1 }, { op: 'list', root_id: 'r', limit: 201 }, { op: 'roots', path: '/tmp' }]) assert.throws(() => validateFileRequest(body));
  assert.deepEqual(validateFileRequest({ op: 'stat', root_id: 'r', relative_path: 'nested/report.csv', device: 'd' }), { op: 'stat', root_id: 'r', relative_path: 'nested/report.csv' });
});

test('response type correlation prevents file/result and action/result cross-completion', async () => {
  const sent = [];
  const hub = new Hub({ callTimeoutMs: 2000 }, { info() {} });
  const conn = new DeviceConn({ readyState: 1, send: data => sent.push(JSON.parse(data)) }, 'd');
  conn.capabilities = ['file_transfer_v1']; hub.register(conn);
  const pending = hub.dispatch('d', { call_id: 'file', session_id: 's', op: 'roots' }, 'file.request');
  assert.equal(hub.deliver(conn, { call_id: 'file', status: 'ok' }), false);
  assert.equal(hub.deliver(conn, { call_id: 'file', status: 'ok' }, 'file.result'), true);
  assert.equal((await pending).result.status, 'ok');
  const action = hub.dispatch('d', { call_id: 'action', actions: [] });
  assert.equal(hub.deliver(conn, { call_id: 'action', status: 'ok' }, 'file.result'), false);
  assert.equal(hub.deliver(conn, { call_id: 'action', status: 'ok' }), true);
  await action;
  assert.equal(sent[0].type, 'file.request');
});

test('pull streams binary data, verifies hash, uses private no-overwrite destination', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'file-pull-test-'));
  const bytes = crypto.randomBytes(170000); const source = mockRequest(bytes); const output = path.join(dir, 'received.bin');
  try {
    const result = await pullFile({ request: source.request, rootId: 'root-1', relativePath: 'nested/payload.bin', output });
    assert.equal(result.integrity_verified, true); assert.deepEqual(await fs.readFile(output), bytes);
    assert.equal((await fs.stat(output)).mode & 0o777, 0o600);
    assert.deepEqual(source.calls.filter(p => p.op === 'read').map(p => p.offset), [0, 65536, 131072]);
    assert.equal(source.calls.at(-1).op, 'close');
    await assert.rejects(pullFile({ request: source.request, rootId: 'root-1', relativePath: 'x', output }), { code: 'destination_exists' });
    assert.deepEqual(await fs.readdir(dir), ['received.bin']);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('corrupt, reordered, empty non-final and noncanonical chunks never publish or replay', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'file-bad-test-'));
  try {
    const bytes = crypto.randomBytes(70000);
    const corruptions = [c => ({ ...c, offset: 1 }), c => ({ ...c, bytes: 0, data_base64: '' }), c => ({ ...c, data_base64: c.data_base64 + '\n' }), c => ({ ...c, data_base64: Buffer.alloc(c.bytes).toString('base64') })];
    for (const [i, alter] of corruptions.entries()) {
      const source = mockRequest(bytes, alter); const output = path.join(dir, `bad-${i}`);
      await assert.rejects(pullFile({ request: source.request, rootId: 'r', relativePath: 'x', output }));
      assert.equal(source.calls.at(-1).op, 'close');
      await assert.rejects(fs.stat(output), { code: 'ENOENT' });
      const offsets = source.calls.filter(p => p.op === 'read').map(p => p.offset);
      assert.equal(new Set(offsets).size, offsets.length);
    }
    assert.deepEqual(await fs.readdir(dir), []);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('server binding refuses wrong device root session, unknown pause and replacement', async () => {
  let current;
  const hub = { live: () => current, session: () => ({ id: 'session-1' }), dispatch: async (_d, req) => ({ result: req.op === 'stat' ? { status: 'ok', source_id: 'source', name: 'a', size: 2, sha256: 'a'.repeat(64), chunk_bytes: 65536 } : { status: 'ok' } }) };
  const api = createFileRequests({ resolveDevice: device => ({ device_id: device || 'd' }), hub });
  current = { capabilities: ['file_transfer_v1'], state: 'idle' };
  assert.equal((await api({ op: 'roots' })).body.error.code, 'client_not_ready');
  current.pause = pause;
  assert.equal((await api({ op: 'stat', root_id: 'r', relative_path: 'a' })).status_code, 200);
  assert.equal((await api({ op: 'read', root_id: 'other', source_id: 'source', offset: 0 })).body.error.code, 'file_source_expired');
  assert.equal((await api({ device: 'other', op: 'read', root_id: 'r', source_id: 'source', offset: 0 })).body.error.code, 'file_source_expired');
  current = { ...current };
  assert.equal((await api({ op: 'read', root_id: 'r', source_id: 'source', offset: 0 })).body.error.code, 'file_source_expired');
});

test('real authenticated gateway and CLI pull from client file protocol, preserving auth/proxy gates', async () => {
  const svc = await startService(); const dev = new SimDevice({ baseURL: svc.deviceURL });
  const content = crypto.randomBytes(155000); const sha = crypto.createHash('sha256').update(content).digest('hex'); let fileRequests = [];
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect({ capabilities: ['file_transfer_v1'] });
    dev.send('status', { state: 'idle', pause });
    dev.ws.on('message', raw => {
      const m = JSON.parse(raw); if (m.type !== 'file.request') return;
      fileRequests.push(m); let result;
      if (m.op === 'roots') result = { roots: [{ root_id: 'root-1', name: 'Downloads' }] };
      else if (m.op === 'list') result = { entries: [{ name: 'report.bin', type: 'file', size: content.length }] };
      else if (m.op === 'stat') result = { source_id: 'source-1', name: 'report.bin', size: content.length, sha256: sha, chunk_bytes: 65536 };
      else if (m.op === 'read') { const part = content.subarray(m.offset, m.offset + 65536); result = { source_id: m.source_id, offset: m.offset, bytes: part.length, data_base64: part.toString('base64'), eof: m.offset + part.length === content.length }; }
      else result = {};
      dev.send('file.result', { call_id: m.call_id, status: 'ok', ...result });
    });
    await sleep(30);
    const unauthorized = await postJSON(`${svc.agentURL}/v1/files`, { op: 'roots' }); assert.equal(unauthorized.status, 401);
    const proxied = await postJSON(`${svc.agentURL}/v1/files`, { op: 'roots' }, { 'X-Computer-Remote-Token': svc.token(), 'X-Forwarded-For': '127.0.0.1' }); assert.equal(proxied.status, 403);
    assert.equal((await cli(svc, ['files', 'roots'])).json.roots[0].root_id, 'root-1');
    const output = path.join(svc.dir, 'download.bin');
    const pulled = await cli(svc, ['files', 'pull', 'report.bin', '--root', 'root-1', '--output', output]);
    assert.equal(pulled.code, 0, pulled.stderr); assert.equal(pulled.json.integrity_verified, true); assert.deepEqual(await fs.readFile(output), content);
    assert.equal(pulled.stdout.includes(content.toString('base64')), false);
    assert.match(pulled.stderr, /File transfer/); assert.equal(fileRequests.at(-1).op, 'close');
    dev.send('status', { state: 'paused', pause: { ...pause, reason: 'user_pause', generation: 1 } }); await sleep(30);
    const blocked = await cli(svc, ['files', 'roots']); assert.equal(blocked.json.code, 'client_not_ready'); assert.match(blocked.stderr, /idle and unpaused/);
  } finally { dev.close(); await svc.stop(); }
});
