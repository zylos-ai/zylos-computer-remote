import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createFileRequests, validateFileRequest } from '../src/lib/file-transfer.js';
import { pushFile } from '../scripts/file-push.js';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { buildBatchParams, interpretExecute } from '../src/lib/actions.js';
import { resultDiagnostic, safePhaseTiming, safeNativeOutcomes } from '../src/lib/diagnostics.js';
import { startService, cli, postJSON, SimDevice, sleep } from './helpers.js';
const pause = { generation: 0, epoch: 'epoch', reason: null, emergency_stop: false };
const bytes = crypto.randomBytes(135001);
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
function uploadAPI() {
  let current = { capabilities: ['file_transfer_v1', 'file_transfer_write_v1'], state: 'idle', pause };
  let session = 'session'; let resultOverride; let dispatchOverride;
  const calls = [];
  const hub = { live: () => current, session: () => ({ id: session }), async dispatch(_d, p) {
    calls.push(p); if (dispatchOverride) return dispatchOverride(p);
    const result = p.op === 'upload_begin' ? { upload_id: 'upload', chunk_bytes: 65536 }
      : p.op === 'upload_chunk' ? { upload_id: p.upload_id, offset: p.offset, bytes: Buffer.from(p.data_base64, 'base64').length }
      : p.op === 'upload_commit' ? { upload_id: p.upload_id, size: 3, sha256: hash(Buffer.from('abc')), committed: true } : {};
    return { result: { status: 'ok', ...result, ...resultOverride } };
  } };
  const request = createFileRequests({ resolveDevice: d => ({ device_id: d || 'd' }), hub });
  return { request, calls, setConnection(v) { current = v; }, get current() { return current; }, setSession(v) { session = v; }, setResult(v) { resultOverride = v; }, setDispatch(v) { dispatchOverride = v; } };
}
const begin = { op: 'upload_begin', root_id: 'r', relative_path: 'new.bin', size: 3, sha256: hash(Buffer.from('abc')) };
const chunk = { op: 'upload_chunk', root_id: 'r', upload_id: 'upload', offset: 0, data_base64: Buffer.from('abc').toString('base64') };
const commit = { op: 'upload_commit', root_id: 'r', upload_id: 'upload' };

test('upload validates canonical bounded data and destinations before dispatch', () => {
  for (const p of [{ ...begin, overwrite: true }, { ...begin, relative_path: '../a' }, { ...begin, relative_path: 'a//b' }, { ...begin, relative_path: '/tmp/a' }, { ...begin, size: 104857601 }, { ...begin, sha256: 'z'.repeat(64) }, { ...chunk, data_base64: 'YWJj\n' }, { ...chunk, data_base64: '' }, { ...chunk, data_base64: Buffer.alloc(65537).toString('base64') }, { ...chunk, offset: -1 }, { ...commit, upload_id: '../x' }]) assert.throws(() => validateFileRequest(p));
  assert.deepEqual(validateFileRequest(begin), begin);
});

test('upload explicit write capability gate is enforced by API and hub reconnect boundary', async () => {
  const api = uploadAPI(); api.setConnection({ ...api.current, capabilities: ['file_transfer_v1'] });
  assert.equal((await api.request(begin)).status_code, 426); assert.equal(api.calls.length, 0);
  const hub = new Hub({ callTimeoutMs: 20 }, { info() {} });
  const conn = new DeviceConn({ readyState: 1, send() { throw new Error('must not send'); } }, 'd');
  conn.capabilities = ['file_transfer_v1']; hub.register(conn);
  assert.equal((await hub.dispatch('d', { call_id: 'x', ...begin }, 'file.request')).dispatch_state, 'not_sent');
});

test('upload orders chunks and binds device root session socket; commits once', async () => {
  const api = uploadAPI(); assert.equal((await api.request(begin)).status_code, 200);
  for (const p of [{ ...chunk, device: 'other' }, { ...chunk, root_id: 'other' }, { ...chunk, offset: 1 }, { ...chunk, data_base64: Buffer.from('abcd').toString('base64') }]) assert.notEqual((await api.request(p)).status_code, 200);
  assert.equal(api.calls.length, 1);
  assert.equal((await api.request(commit)).body.error.code, 'file_upload_incomplete');
  assert.equal((await api.request(chunk)).status_code, 200);
  assert.equal((await api.request(chunk)).body.error.code, 'file_offset_mismatch');
  assert.equal((await api.request(commit)).status_code, 200);
  assert.equal((await api.request(commit)).body.error.code, 'file_upload_expired');
  await api.request(begin); api.setSession('new');
  assert.equal((await api.request(chunk)).body.error.code, 'file_upload_expired');
  api.setSession('session'); api.setConnection({ ...api.current });
  assert.equal((await api.request(chunk)).body.error.code, 'file_upload_expired');
});

test('lost or malformed upload acknowledgement never permits mutation replay', async () => {
  for (const mode of ['timeout', 'invalid']) {
    const api = uploadAPI(); await api.request(begin);
    if (mode === 'timeout') api.setDispatch(() => ({ error: 'device_timeout', dispatch_state: 'sent' }));
    else api.setResult({ bytes: 1 });
    assert.notEqual((await api.request(chunk)).status_code, 200);
    const sent = api.calls.length;
    assert.equal((await api.request(chunk)).body.error.code, 'file_upload_uncertain');
    assert.equal((await api.request(commit)).body.error.code, 'file_upload_uncertain');
    assert.equal(api.calls.length, sent);
  }
});

test('CLI uploader streams chunks, detects changed source, and never retries a failed chunk', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'push-unit-'));
  const source = path.join(dir, 'source.bin'); await fs.writeFile(source, bytes);
  const calls = []; let joined = Buffer.alloc(0);
  const request = async p => { calls.push(p);
    if (p.op === 'upload_begin') return { status: 'ok', upload_id: 'u', chunk_bytes: 65536 };
    if (p.op === 'upload_chunk') { const b = Buffer.from(p.data_base64, 'base64'); joined = Buffer.concat([joined, b]); return { status: 'ok', upload_id: 'u', offset: p.offset, bytes: b.length }; }
    return { status: 'ok', upload_id: 'u', size: bytes.length, sha256: hash(bytes), committed: true };
  };
  try {
    const result = await pushFile({ request, rootId: 'r', relativePath: 'new.bin', source });
    assert.deepEqual(joined, bytes); assert.equal(result.integrity_verified, true); assert.equal(result.overwrite, false);
    assert.equal(calls.at(-1).op, 'upload_commit');
    assert.deepEqual(calls.filter(c => c.op === 'upload_chunk').map(c => c.offset), [0, 65536, 131072]);
    calls.length = 0;
    await assert.rejects(pushFile({ request: async p => { calls.push(p); if (p.op === 'upload_chunk') throw new Error('lost reply'); return request(p); }, rootId: 'r', relativePath: 'other.bin', source }), /lost reply/);
    assert.equal(calls.filter(c => c.op === 'upload_chunk').length, 1); assert.equal(calls.at(-1).op, 'upload_abort');
    calls.length = 0;
    await assert.rejects(pushFile({ request: async p => { const r = await request(p); if (p.op === 'upload_chunk') await fs.writeFile(source, Buffer.alloc(bytes.length)); return r; }, rootId: 'r', relativePath: 'third.bin', source }), { code: 'file_source_changed' });
    assert.equal(calls.some(c => c.op === 'upload_commit'), false);
    const link = path.join(dir, 'link'); await fs.symlink(source, link);
    await assert.rejects(pushFile({ request, rootId: 'r', relativePath: 'link.bin', source: link }));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('explicit authorization wait is bounded, capability gated and not silently dropped', async () => {
  assert.equal(buildBatchParams({ actions: [{ type: 'screenshot' }], authorization_wait_ms: 0 }).authorization_wait_ms, 0);
  for (const v of [-1, 60001, 1.2, '1000']) assert.throws(() => buildBatchParams({ actions: [{ type: 'screenshot' }], authorization_wait_ms: v }));
  const svc = await startService(), dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code); await dev.connect();
    const denied = await cli(svc, ['act', JSON.stringify({ actions: [{ type: 'screenshot' }], authorization_wait_ms: 0 })]);
    assert.equal(denied.json.error.code, 'capability_unavailable'); assert.equal(dev.requests.length, 0);
    dev.close(); await dev.closed; await dev.connect({ capabilities: ['background_preferred_policy_v1', 'authorization_probe_v1'] });
    const allowed = await cli(svc, ['act', JSON.stringify({ actions: [{ type: 'screenshot' }], authorization_wait_ms: 321 })]);
    assert.equal(allowed.json.ok, true); assert.equal(dev.requests.at(-1).authorization_wait_ms, 321);
    assert.ok(allowed.json.gateway_timing_ms.dispatch_roundtrip >= 0);
    assert.ok(allowed.json.gateway_timing_ms.total >= allowed.json.gateway_timing_ms.dispatch_roundtrip);
  } finally { dev.close(); await svc.stop(); }
});

test('phase and geometry logs allow only bounded metadata, uncertain guidance forbids repeat', () => {
  assert.deepEqual(safePhaseTiming({ helper_total: 3, total: -1, execution: Infinity, screenshot: 'secret', authorization_wait: 20, secret: 'secret' }), { helper_total: 3, authorization_wait: 20 });
  const result = { status: 'error', phase_timing_ms: { helper_total: 2, total: 4, secret: 'SECRET' }, error: { code: 'delivery_uncertain', details: { geometry: { expected: { x: 0, y: 1, width: 4, title: 'SECRET' }, image_width: 8, path: 'SECRET' } } } };
  assert.doesNotMatch(JSON.stringify(resultDiagnostic(result)), /SECRET/);
  const interpreted = interpretExecute({ status_code: 500, body: result });
  assert.deepEqual(interpreted.phase_timing_ms, { helper_total: 2, total: 4 });
  assert.match(interpreted.agent_instruction, /Do not repeat/);
});

test('real authenticated gateway CLI push carries binary chunks privately and validates client commit', async () => {
  const svc = await startService(), dev = new SimDevice({ baseURL: svc.deviceURL });
  const source = path.join(svc.dir, 'source.bin'); await fs.writeFile(source, bytes);
  let uploaded = Buffer.alloc(0); const calls = [];
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code); await dev.connect({ capabilities: ['file_transfer_v1', 'file_transfer_write_v1'] });
    dev.send('status', { state: 'idle', pause });
    dev.ws.on('message', raw => { const p = JSON.parse(raw); if (p.type !== 'file.request') return; calls.push(p); let r = {};
      if (p.op === 'upload_begin') r = { upload_id: 'up', chunk_bytes: 65536 };
      if (p.op === 'upload_chunk') { const b = Buffer.from(p.data_base64, 'base64'); uploaded = Buffer.concat([uploaded, b]); r = { upload_id: 'up', offset: p.offset, bytes: b.length }; }
      if (p.op === 'upload_commit') r = { upload_id: 'up', size: uploaded.length, sha256: hash(uploaded), committed: true };
      dev.send('file.result', { status: 'ok', call_id: p.call_id, ...r });
    });
    await sleep(20);
    const denied = await postJSON(`${svc.agentURL}/v1/files`, begin); assert.equal(denied.status, 401);
    const result = await cli(svc, ['files', 'push', source, '--root', 'r', '--path', 'nested/new.bin']);
    assert.equal(result.code, 0, result.stderr); assert.equal(result.json.integrity_verified, true); assert.deepEqual(uploaded, bytes);
    assert.equal(result.stdout.includes(bytes.subarray(0, 100).toString('base64')), false);
    assert.equal(calls.at(-1).op, 'upload_commit'); assert.doesNotMatch(svc.logs(), /data_base64/);
    const history=await cli(svc,['history','--device',dev.deviceId,'--action','file_upload']);
    assert.equal(history.json.calls.length,1);assert.deepEqual(history.json.calls[0].actions,[{type:'file_upload',operation:'commit'}]);
    assert.equal(history.json.calls[0].effect_verified,false);assert.doesNotMatch(JSON.stringify(history.json.calls),/new.bin|root_id|upload_id|data_base64|source.bin/);
  } finally { dev.close(); await svc.stop(); }
});


test('chooser validates exact bound action and rejects unsupported clients before dispatch', async () => {
  const action = { type: 'act_window', handle: 'h', observation_id: 'o', action: { type: 'choose_file', root_id: 'r', relative_path: 'incoming/file.txt' } };
  const params = buildBatchParams({ actions: [action] });
  assert.ok(params.required_capabilities.includes('background_window_file_chooser'));
  for (const op of [{ ...action.action, relative_path: '../x' }, { ...action.action, relative_path: '/tmp/x' }, { ...action.action, path: '/tmp/x' }, { ...action.action, root_id: 'a/b' }]) assert.throws(() => buildBatchParams({ actions: [{ ...action, action: op }] }));
  const svc = await startService(), dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code); await dev.connect({ capabilities: ['background_preferred_policy_v1', 'window_actions_v1', 'app_window_handles_v1', 'window_observation_v1'] });
    const health = await cli(svc, ['health']); assert.equal(health.json.ok, true); assert.equal(dev.requests.length, 0);
    const blocked = await cli(svc, ['act', JSON.stringify([action])]); assert.equal(blocked.json.error.code, 'capability_unavailable'); assert.equal(dev.requests.length, 0);
    dev.close(); await dev.closed; await dev.connect({ capabilities: ['background_preferred_policy_v1', 'window_actions_v1', 'app_window_handles_v1', 'window_observation_v1', 'background_window_file_chooser'] });
    const allowed = await cli(svc, ['act', JSON.stringify([action])]); assert.equal(allowed.json.ok, true); assert.deepEqual(dev.requests.at(-1).actions[0], action);
  } finally { dev.close(); await svc.stop(); }
});

test('exact foreground whole-text capability survives Hub reconnect validation', async () => {
  const action = { type: 'type', text: 'private', delivery_mode: 'foreground', window_id: 12, pid: 123 };
  assert.ok(buildBatchParams({ actions: [action] }).required_capabilities.includes('foreground_window_text_v1'));
  const hub = new Hub({ callTimeoutMs: 20 }, { info() {} });
  const conn = new DeviceConn({ readyState: 1, send() { throw new Error('must not send'); } }, 'd');
  conn.capabilities = ['background_preferred_policy_v1']; hub.register(conn);
  const r = await hub.dispatch('d', { call_id: 'x', actions: [action] });
  assert.equal(r.dispatch_state, 'not_sent'); assert.ok(r.missing_capabilities.includes('foreground_window_text_v1'));
});


test('upload capacity includes in-flight reservations and same-upload concurrent writes yield', async () => {
  const api = uploadAPI(); const pending = [];
  api.setDispatch(p => new Promise(resolve => pending.push({ p, resolve })));
  const first = api.request(begin), second = api.request({ ...begin, relative_path: 'two.bin' });
  assert.equal((await api.request({ ...begin, relative_path: 'three.bin' })).body.error.code, 'file_limit');
  assert.equal(pending.length, 2);
  for (const [i, req] of pending.entries()) req.resolve({ result: { status: 'ok', upload_id: i ? 'two' : 'upload', chunk_bytes: 65536 } });
  await Promise.all([first, second]);
  pending.length = 0;
  const writing = api.request(chunk);
  assert.equal((await api.request(chunk)).body.error.code, 'file_upload_busy');
  assert.equal(pending.length, 1);
  pending[0].resolve({ result: { status: 'ok', upload_id: 'upload', offset: 0, bytes: 3 } });
  assert.equal((await writing).status_code, 200);
});


test('canonical client reconciliation and chooser native outcomes survive safe diagnostics', () => {
  const r = resultDiagnostic({ status: 'error', effect_reconciliation: { state: 'requires_observation', read_only: true, requires_fresh_observation: true, automatic_replay_allowed: false, note: 'PRIVATE' } });
  assert.deepEqual(r.effect_reconciliation, { state: 'requires_observation', read_only: true, requires_fresh_observation: true, automatic_replay_allowed: false });
  assert.equal(safeNativeOutcomes([{ native_request_id: 1, method: 'choose_file', state: 'terminal' }])[0].method, 'choose_file');
  assert.equal(safeNativeOutcomes([{ native_request_id: 1, method: 'foreground_type_text', state: 'terminal' }])[0].method, 'foreground_type_text');
  assert.equal(safeNativeOutcomes([{ native_request_id: 1, method: 'foreground_window_key', state: 'terminal' }])[0].method, 'foreground_window_key');
});


test('actual client geometry diagnostics preserve numeric frames and exclude content', () => {
  const raw = { expected_frame: { x: 1, y: 2, width: 300, height: 200, title: 'PRIVATE' }, capture_frame: { x: 1, y: 2, width: 300, height: 200 }, target_frame: { x: 5, y: 6, width: 300, height: 200 }, pixels: { width: 600, height: 400, scale: 2, title: 'PRIVATE' }, framing_verified: false, path: 'PRIVATE' };
  const d = resultDiagnostic({ status: 'error', error: { code: 'capture_geometry_mismatch', details: { geometry: raw } } });
  assert.deepEqual(d.geometry.expected_frame, { x: 1, y: 2, width: 300, height: 200 });
  assert.deepEqual(d.geometry.pixels, { width: 600, height: 400, scale: 2 });
  assert.equal(d.geometry.framing_verified, false);
  assert.equal(d.geometry.target_frame.x, 5);
  assert.doesNotMatch(JSON.stringify(d), /PRIVATE/);
});


test('server and CLI require an explicit committed acknowledgement, never hash metadata alone', async () => {
  for(const committed of [undefined,false]){
    const api=uploadAPI();await api.request(begin);await api.request(chunk);api.setResult({committed});
    assert.equal((await api.request(commit)).body.error.code,'invalid_file_result');
    assert.equal((await api.request(commit)).body.error.code,'file_upload_uncertain');
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'push-commit-'));const source=path.join(dir,'source');await fs.writeFile(source,'abc');
    const calls=[];try{
      await assert.rejects(pushFile({source,rootId:'r',relativePath:'new.txt',request:async p=>{calls.push(p.op);
        if(p.op==='upload_begin')return {status:'ok',upload_id:'up',chunk_bytes:65536};
        if(p.op==='upload_chunk')return {status:'ok',upload_id:'up',offset:0,bytes:3};
        return {status:'ok',upload_id:'up',size:3,sha256:hash(Buffer.from('abc')),committed};
      }}),{code:'file_commit_uncertain'});assert.equal(calls.filter(c=>c==='upload_commit').length,1);
    }finally{await fs.rm(dir,{recursive:true,force:true});}
  }
});


test('explicit file navigation refusal remains identifiable without leaking path or input', () => {
  const diagnostic = resultDiagnostic({ status: 'error', error: { code: 'file_chooser_foreground_navigation_required', message: '/private/owner/path sensitive' }, action_results: [{ type: 'act_window', execution: { delivery_state: 'not_sent', events_posted: 0, cleanup: { completed: true } } }] });
  assert.equal(diagnostic.error_code, 'file_chooser_foreground_navigation_required');
  assert.equal(JSON.stringify(diagnostic).includes('/private/owner/path'), false);
});


test('exact navigation confirmation refusal remains identifiable without leaking path', () => {
  const diagnostic = resultDiagnostic({ status: 'error', error: { code: 'file_chooser_foreground_confirmation_required', message: '/private/owner/path sensitive' } });
  assert.equal(diagnostic.error_code, 'file_chooser_foreground_confirmation_required');
  assert.equal(JSON.stringify(diagnostic).includes('/private/owner/path'), false);
});
