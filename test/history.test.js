import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeHistoryDetails } from '../src/lib/client-history-detail.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { OperationHistory, historyRecord, validateHistoryQuery, HISTORY_LIMITS } from '../src/lib/history.js';
import { createFeedbackProvenance } from '../src/lib/effect-feedback.js';
import { startService, cli, postJSON, SimDevice, sleep } from './helpers.js';
const device = 'ec07be16-41bf-462c-a5e0-d12b7e6e1919';
const other = '784ce814-94a6-44e8-8d1c-b21aa2e68b53';
const now = Date.now();
const root = () => fs.mkdtempSync(path.join(os.tmpdir(),'history-test-'));
const record = (d = device, stamp = now) => historyRecord({ deviceId: d, now: stamp, app: 'com.tencent.xinWeChat', policy: 'background_preferred', actions: [{ type: 'type', delivery_mode: 'foreground', text: 'SECRET' }], result: { call_id: crypto.randomUUID(), session_id: crypto.randomUUID(), status: 'ok', executed: 1, action_results: [{ type: 'type', route: 'foreground', mechanism: 'CGEventUnicode', execution: { delivery_state: 'sent', events_posted: 4, cleanup: { completed: true } } }] } });

test('semantic addressed scope indexes only the app and never supplies effect provenance or private metadata', () => {
  for (const type of ['ax_action','ax_set_value']) {
    const action = { type, ref: 'PRIVATE_REF', value: 'PRIVATE_VALUE', action: 'press' };
    const result = { status: 'ok', executed: 1, call_id: crypto.randomUUID(), session_id: crypto.randomUUID(),
      action_results: [{ type, mechanism: type === 'ax_action' ? 'press' : 'AXValue',
        addressed_scope: { version: 1, kind: 'validated_exact_semantic_ref', bundle_id: 'com.google.Chrome',
          pid: 123, window_id: 456, process_start_identity: 'PRIVATE_BIRTH' } }] };
    const context = createFeedbackProvenance().context([action], result, crypto.randomUUID(), now);
    assert.equal(context, undefined);
    const stored = historyRecord({ deviceId: device, actions: [action], result, verificationContext: context, now });
    assert.deepEqual(stored.app_bundles, ['com.google.Chrome']);
    assert.equal(stored.effect_verified, false);
    assert.equal(stored.automatic_replay_allowed, false);
    assert.equal(stored.verification_context, undefined);
    assert.doesNotMatch(JSON.stringify(stored), /PRIVATE_|addressed_scope|window_id|process_start_identity/);
  }
});

test('history preserves actual explicit AX method metadata while effect remains unreviewed', () => {
  for (const [type, mechanism, expected] of [['ax_action','press','AXPress'],['ax_set_value','AXValue','AXValue']]) {
    const stored = historyRecord({ deviceId: device, actions: [{ type, ref: 'PRIVATE_REF', value: 'PRIVATE_VALUE' }],
      result: { status: 'ok', executed: 1, action_results: [{ type, action: 'press', route: 'semantic', mechanism,
        transaction: { ax_actions_attempted: 1, events_posted: 0 },
        execution: { delivery_state: 'sent', events_posted: 0, cleanup: { completed: true } } }] }, now });
    assert.equal(stored.receipts[0].route, 'accessibility');
    assert.equal(stored.receipts[0].mechanism, expected);
    assert.equal(stored.effect_verified, false);
    assert.equal(stored.verification_context, undefined);
    assert.doesNotMatch(JSON.stringify(stored), /PRIVATE_/);
  }
});

test('malformed semantic scopes and post-action snapshots never create app indexing', () => {
  const original = { version: 1, kind: 'validated_exact_semantic_ref', bundle_id: 'com.google.Chrome',
    pid: 123, window_id: 456, process_start_identity: 'birth-original' };
  for (const change of [
    s => { s.version = 2; }, s => { s.kind = 'post_snapshot'; }, s => { s.bundle_id = '/private/path'; },
    s => { s.pid = 0; }, s => { s.window_id = -1; }, s => { delete s.process_start_identity; },
    s => { s.process_start_identity = ''; }, s => { s.label = 'PRIVATE_VALUE'; },
  ]) {
    const scope = { ...original }; change(scope);
    const stored = historyRecord({ deviceId: device, actions: [{ type: 'ax_action', ref: 'PRIVATE_REF' }],
      result: { status: 'ok', post_ax_snapshot: { target: original },
        action_results: [{ type: 'ax_action', addressed_scope: scope }] }, now });
    assert.deepEqual(stored.app_bundles, []);
  }
});

test('history reconstructs strict non-content schema and never grants effect/replay authority', () => {
  const secret = 'SECRET_PATH_TEXT_KEY_URL_TOKEN';
  const r = historyRecord({ deviceId: device, now, app: 'com.tencent.xinWeChat', policy: 'background_only',
    actions: [{ type: 'act_window', handle: secret, observation_id: secret, action: { type: 'paste', text: secret, x: 45, y: 90 } }, { type: 'keypress', keys: [secret] }],
    result: { status: 'error', effect_verified: true, automatic_replay_allowed: true, call_id: crypto.randomUUID(), session_id: crypto.randomUUID(),
      error: { code: 'delivery_uncertain', message: secret, details: { path: secret, geometry: { x: 10 } } }, task_hint: secret,
      action_results: [{ type: 'act_window', route: secret, mechanism: secret, text: secret, title: secret, execution: { events_posted: 2, delivery_state: 'uncertain', cleanup: { completed: false } } }],
      screenshot: { b64: secret }, phase_timing_ms: { execution: 5, total: 9, secret }, gateway_timing_ms: { dispatch_roundtrip: 10, secret },
      diagnostics: { client_timing: { received_at: '2026-01-01T00:00:00.000Z', replied_at: '2026-01-01T00:00:00.008Z', duration_ms: 8, secret } } } });
  assert.doesNotMatch(JSON.stringify(r), new RegExp(secret));
  assert.equal(r.effect_verified,false); assert.equal(r.automatic_replay_allowed,false); assert.equal(r.requires_fresh_observation,true);
  assert.equal(r.receipts[0].route,null); assert.equal(r.receipts[0].cleanup_completed,false);
  assert.deepEqual(r.client_timing, { received_at: '2026-01-01T00:00:00.000Z', replied_at: '2026-01-01T00:00:00.008Z', duration_ms: 8 });
  assert.equal(r.actions[0].action,'paste'); assert.deepEqual(r.actions[1],{type:'keypress'}); assert.equal(r.interaction_policy,'background_only');
  const typed = record(); assert.equal(typed.actions[0].delivery_mode,'foreground'); assert.equal(typed.receipts[0].mechanism,'CGEventUnicode');
  assert.equal(typed.client_timing, undefined);
});

test('history remembers explicit bound key route without storing key names or binding tokens', () => {
  const r = historyRecord({ deviceId: device, now, actions: [{ type: 'act_window', handle: 'SECRET_HANDLE', observation_id: 'SECRET_OBSERVATION',
    action: { type: 'press', key: 'SECRET_KEY', delivery_mode: 'foreground' } }], result: { status: 'ok', executed: 1,
      action_results: [{ type: 'act_window', route: 'foreground', mechanism: 'CGEventKey' }] } });
  assert.deepEqual(r.actions, [{ type: 'act_window', action: 'press', delivery_mode: 'foreground' }]);
  assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  assert.equal(r.receipts[0].mechanism, 'CGEventKey');
  assert.equal(r.receipts[0].route, 'foreground');
  assert.equal(r.automatic_replay_allowed, false);
});

test('history validates bounded queries and rejects payload-like unknown fields', () => {
  assert.equal(validateHistoryQuery(new URLSearchParams('limit=100&app=com.tencent.xinWeChat&action=type&status=ok')).limit,100);
  for (const query of ['limit=101','limit=0','limit=-1','limit=NaN','limit=1&limit=2','device=anything','app=/tmp/x','action=SECRET','status=SECRET','text=SECRET','call_id=handle']) assert.throws(() => validateHistoryQuery(new URLSearchParams(query)),{code:'invalid_history_query'});
});

test('private history persists across restart, filters device/app/action/status/reference, and enforces TTL', () => {
  const dir=root(); try {
    const h=new OperationHistory(dir,{now:()=>now}); assert.equal(h.error,null);
    const a=record(); const b=record(other);
    assert.equal(h.append(a),a.history_id); assert.equal(h.append(b),b.history_id);
    assert.equal(fs.statSync(path.join(dir,'operation-history')).mode&0o777,0o700);
    assert.equal(fs.statSync(path.join(dir,'operation-history/calls.json')).mode&0o777,0o600);
    const loaded=new OperationHistory(dir,{now:()=>now}); assert.equal(loaded.error,null);
    const result=loaded.query({device,app:'com.tencent.xinWeChat',action:'type',status:'ok',limit:20}); assert.equal(result.length,1); assert.equal(result[0].history_id,a.history_id);
    assert.equal(loaded.query({device,call_id:a.call_id,limit:20}).length,1);
    assert.equal(loaded.query({device,call_id:b.call_id,limit:20}).length,0);
    assert.equal(loaded.query({device,app:'com.apple.TextEdit',limit:20}).length,0);
    const future=new OperationHistory(dir,{now:()=>now+HISTORY_LIMITS.ttlMs}); assert.equal(future.query({device,limit:20}).length,0);assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'operation-history/calls.json'),'utf8')).calls.length,0);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('bounded retention keeps newest per-device and global calls within a fixed byte budget', () => {
  const dir=root(); try {
    const h=new OperationHistory(dir,{now:()=>now});
    const rows=Array.from({length:1100},(_,i)=>record(device,now-i));
    assert.equal(h._bounded(rows).length,1000);
    const devices=Array.from({length:5},()=>crypto.randomUUID());
    const many=devices.flatMap((d,j)=>Array.from({length:1000},(_,i)=>record(d,now-j*1000-i)));
    const kept=h._bounded(many); assert.ok(kept.length<=4000); assert.ok(Buffer.byteLength(JSON.stringify({version:1,calls:kept}))+1<=HISTORY_LIMITS.bytes);
    assert.equal(kept[0].recorded_at_ms,now); assert.equal(kept.every(r=>r.automatic_replay_allowed===false),true);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('corrupt or content-injected history fails closed without overwriting the file', () => {
  for (const value of ['{bad JSON',JSON.stringify({version:1,calls:[{...record(),text:'SECRET'}]})]) {
    const dir=root();try {
      const folder=path.join(dir,'operation-history');fs.mkdirSync(folder,{mode:0o700});const file=path.join(folder,'calls.json');fs.writeFileSync(file,value,{mode:0o600});
      const h=new OperationHistory(dir,{now:()=>now});assert.equal(h.error,'history_corrupt');assert.equal(h.append(record()),null);assert.throws(()=>h.query({device,limit:20}),{code:'history_corrupt'});assert.equal(fs.readFileSync(file,'utf8'),value);
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
  }
});

test('symlink, hardlink, loose permissions and replaced storage fail without touching unrelated files', () => {
  const dir=root(); const outside=root();try {
    const secret=path.join(outside,'owner-data');fs.writeFileSync(secret,'DO NOT TOUCH',{mode:0o600});
    const folder=path.join(dir,'operation-history');fs.symlinkSync(outside,folder);
    assert.equal(new OperationHistory(dir).error,'history_unsafe_store');assert.equal(fs.readFileSync(secret,'utf8'),'DO NOT TOUCH');fs.unlinkSync(folder);
    fs.mkdirSync(folder,{mode:0o700});const file=path.join(folder,'calls.json');fs.symlinkSync(secret,file);
    assert.equal(new OperationHistory(dir).error,'history_unsafe_store');fs.unlinkSync(file);
    fs.linkSync(secret,file);assert.equal(new OperationHistory(dir).error,'history_unsafe_store');fs.unlinkSync(file);
    fs.writeFileSync(file,JSON.stringify({version:1,calls:[]}),{mode:0o640});assert.equal(new OperationHistory(dir).error,'history_unsafe_store');fs.unlinkSync(file);
    const h=new OperationHistory(dir);const r=record();assert.equal(h.append(r),r.history_id);assert.equal(fs.readFileSync(secret,'utf8'),'DO NOT TOUCH');
  } finally {fs.rmSync(dir,{recursive:true,force:true});fs.rmSync(outside,{recursive:true,force:true});}
});

test('changed managed file or directory invalidates cache and never follows the replacement', () => {
  for(const change of ['file','directory']) {
    const dir=root();try{
      const h=new OperationHistory(dir);const r=record();assert.equal(h.append(r),r.history_id);
      const folder=path.join(dir,'operation-history');const file=path.join(folder,'calls.json');
      if(change==='file'){fs.renameSync(file,path.join(folder,'old-calls.json'));fs.writeFileSync(file,'unrelated replacement',{mode:0o600});}
      else{fs.renameSync(folder,path.join(dir,'old-history'));fs.mkdirSync(folder,{mode:0o700});}
      assert.throws(()=>h.query({device,limit:20}),{code:'history_store_changed'});assert.equal(h.records.length,0);
      assert.equal(h.append(record()),null);
      if(change==='file')assert.equal(fs.readFileSync(file,'utf8'),'unrelated replacement');
    }finally{fs.rmSync(dir,{recursive:true,force:true});}
  }
});

test('authenticated loopback history API/CLI records safe receipts, isolates devices and never dispatches history', async () => {
  assert.doesNotMatch('{"call_id":"a4391e85-ca10-498f-b646-1393fec222e4"}', /"b64"\s*:/);
  assert.match('{"b64":"fixture-payload"}', /"b64"\s*:/);
  const svc=await startService(),dev=new SimDevice({baseURL:svc.deviceURL});
  try{
    await dev.pair((await cli(svc,['pair-code'])).json.code);await dev.connect({capabilities:['background_preferred_policy_v1','window_actions_v1','app_window_handles_v1','window_observation_v1','background_window_type_text']});
    dev.respond=req=>({status:'ok',executed:1,action_results:[{type:req.actions[0].type,target:{bundle_id:'com.tencent.xinWeChat',pid:456,window_id:789},route:'foreground',mechanism:'CGEventUnicode',text:'SECRET',execution:{delivery_state:'sent',events_posted:2,cleanup:{completed:true}}}],phase_timing_ms:{total:8,execution:6}});
    const result=await cli(svc,['act',JSON.stringify({target_app:'com.tencent.xinWeChat',actions:[{type:'type',text:'SECRET_TYPED',delivery_mode:'foreground'}]})]);
    assert.equal(result.json.history.persisted,true);
    const bound=await cli(svc,['act',JSON.stringify([{type:'act_window',handle:'SECRET_HANDLE',observation_id:'SECRET_OBSERVATION',action:{type:'type',text:'SECRET_BOUND_TEXT'}}])]);
    assert.equal(bound.json.history.persisted,true);
    const before=dev.requests.length;
    const unauthorized=await fetch(`${svc.agentURL}/v1/history`);assert.equal(unauthorized.status,401);
    const proxied=await fetch(`${svc.agentURL}/v1/history`,{headers:{'X-Computer-Remote-Token':svc.token(),'X-Forwarded-For':'127.0.0.1'}});assert.equal(proxied.status,403);
    const publicRoute=await fetch(`${svc.deviceURL}/v1/history`);assert.equal(publicRoute.status,404);
    const history=await cli(svc,['history','--device',dev.deviceId,'--app','com.tencent.xinWeChat','--action','type','--status','ok','--limit','10']);
    assert.equal(history.code,0,history.stderr);assert.equal(history.json.calls.length,2);assert.ok(history.json.calls.some(r=>r.history_id===result.json.history.history_id));assert.ok(history.json.calls.some(r=>r.history_id===bound.json.history.history_id));
    assert.equal(history.json.calls.find(r=>r.history_id===result.json.history.history_id).actions[0].delivery_mode,'foreground');assert.equal(history.json.calls[0].effect_verified,false);
    assert.equal(history.json.automatic_replay_allowed,false);assert.equal(history.json.requires_fresh_observation,true);assert.equal(dev.requests.length,before);
    const file=path.join(svc.dir,'operation-history/calls.json');assert.doesNotMatch(fs.readFileSync(file,'utf8'),/SECRET|text|target_app|task_hint|observation_id|handle|"b64"\s*:/);
    const bad=await cli(svc,['history','--limit','100000']);assert.equal(bad.code,1);assert.equal(dev.requests.length,before);
    const missing=await cli(svc,['history','--device',other]);assert.equal(missing.json.code,'unknown_device');
  }finally{dev.close();await svc.stop();}
});


test('history storage failure never retries the device action and exposes no corrupt data', async () => {
  const svc=await startService(),dev=new SimDevice({baseURL:svc.deviceURL});
  try{
    await dev.pair((await cli(svc,['pair-code'])).json.code);await dev.connect();
    const first=await cli(svc,['apps']);assert.equal(first.json.history.persisted,true);
    const file=path.join(svc.dir,'operation-history/calls.json');fs.writeFileSync(file,'CORRUPT_PRIVATE_FILE');
    const before=dev.requests.length;const next=await cli(svc,['apps']);
    assert.equal(next.json.ok,true);assert.equal(next.json.history.persisted,false);assert.equal(dev.requests.length,before+1);
    const read=await cli(svc,['history','--device',dev.deviceId]);assert.equal(read.code,1);assert.equal(read.json.code,'history_store_changed');
    assert.equal(fs.readFileSync(file,'utf8'),'CORRUPT_PRIVATE_FILE');assert.doesNotMatch(read.stdout+read.stderr,/CORRUPT_PRIVATE_FILE/);
  }finally{dev.close();await svc.stop();}
});


test('bound action target metadata supplies application filters without preserving handles or scene data', () => {
  const dir=root();try{
    const h=new OperationHistory(dir);
    for (const result of [
      {action_results:[{type:'act_window',target:{bundle_id:'com.tencent.xinWeChat',pid:123,window_id:456,title:'SECRET'},route:'background',mechanism:'AXPress'}]},
      {window_handle:{handle:'SECRET',target:{bundle_id:'com.tencent.xinWeChat'}}},
      {observation:{observation_id:'SECRET',handle:'SECRET',target:{bundle_id:'com.tencent.xinWeChat'},ax:{title:'SECRET'}}},
    ]){const r=historyRecord({deviceId:device,now,actions:[{type:'act_window',handle:'SECRET',observation_id:'SECRET',action:{type:'click',x:99,y:88}}],result:{status:'ok',...result}});assert.ok(h.append(r));}
    const found=h.query({device,app:'com.tencent.xinWeChat',action:'click',limit:20});assert.equal(found.length,3);assert.doesNotMatch(JSON.stringify(found),/SECRET|handle|observation_id|window_id|pid|title/);
    const invalid=historyRecord({deviceId:device,now,actions:[],result:{status:'ok',observation:{target:{bundle_id:'/tmp/SECRET'}}}});assert.deepEqual(invalid.app_bundles,[]);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});


test('logical failed upload is retained without file authority or payload fields', async () => {
 const svc=await startService(),dev=new SimDevice({baseURL:svc.deviceURL});
 try{
  await dev.pair((await cli(svc,['pair-code'])).json.code);await dev.connect({capabilities:['file_transfer_v1','file_transfer_write_v1']});
  dev.send('status',{state:'idle',pause:{generation:0,epoch:'epoch',reason:null,emergency_stop:false}});
  dev.ws.on('message',raw=>{const m=JSON.parse(raw);if(m.type==='file.request')dev.send('file.result',{call_id:m.call_id,status:'error',error:{code:'root_not_writable',message:'SECRET_PATH'}});});
  await sleep(20);
  const r=await postJSON(`${svc.agentURL}/v1/files`,{device:dev.deviceId,op:'upload_begin',root_id:'root-secret',relative_path:'SECRET_PATH',size:0,sha256:'a'.repeat(64)},{'X-Computer-Remote-Token':svc.token()});assert.equal(r.json.status_code,403);
  const history=await cli(svc,['history','--device',dev.deviceId,'--action','file_upload','--status','error']);assert.equal(history.json.calls.length,1);
  assert.deepEqual(history.json.calls[0].actions,[{type:'file_upload',operation:'begin'}]);assert.equal(history.json.calls[0].error_code,'root_not_writable');assert.doesNotMatch(JSON.stringify(history.json.calls),/SECRET|root-secret|root_id|relative_path|sha256|upload_id/);
 }finally{dev.close();await svc.stop();}
});

test('client history uses an authenticated read only on a compatible online Mac', async () => {
  const svc = await startService();
  const dev = new SimDevice({ baseURL: svc.deviceURL });
  try {
    await dev.pair((await cli(svc, ['pair-code'])).json.code);
    await dev.connect();
    const unsupported = await cli(svc, ['client-history']);
    assert.equal(unsupported.json.code, 'capability_unavailable');
    assert.equal(dev.frames.includes('history.request'), false);
    dev.close();
    await dev.closed;
    const id = '2026-10-10.0.0123456789abcdef0123456789abcdef';
    await dev.connect({ capabilities: ['client_history_v1'] });
    const noDetails = await cli(svc, ['client-history-detail', '--id', id]);
    assert.equal(noDetails.json.code, 'capability_unavailable');
    assert.equal(dev.frames.includes('history.request'), false);
    dev.close();
    await dev.closed;
    await dev.connect({ capabilities: ['client_history_v1', 'client_history_detail_v1'] });
    let allowed = false;
    let detailAllowed = false;
    const received = [];
    const ts = '2026-10-10T12:00:00.000Z';
    const app = 'org.example.Editor';
    dev.ws.on('message', data => {
      const request = JSON.parse(data.toString());
      if (request.type !== 'history.request') return;
      received.push(request);
      const detail = request.history_id !== undefined;
      const row = { id, ts, apps: [app, '/private/path'], actions: [{ type: 'act_window', kind: 'paste', text: 'PRIVATE' }],
        status: 'ok', executed: 1, screenshot: 'PRIVATE' };
      let result;
      if (!(detail ? detailAllowed : allowed)) {
        result = { status: 'error', error: { code: 'history_access_denied', message: 'PRIVATE' } };
      } else if (detail && request.history_id !== id) {
        result = { status: 'error', error: { code: 'history_record_not_found' } };
      } else if (detail) {
        result = { status: 'ok', call: { ...row, details: { duration_ms: 20,
          receipts: [{ route: 'semantic', mechanism: 'AXValue', delivery_state: 'sent', secret: 'PRIVATE' }],
          failure: { code: 'PRIVATE' }, recovery: { disposition: 'observe_again', path: 'PRIVATE' } } } };
      } else {
        result = { status: 'ok', calls: [row] };
      }
      dev.send('history.result', { call_id: request.call_id, ...result });
    });
    const denied = await cli(svc, ['client-history']);
    assert.equal(denied.json.code, 'history_access_denied');
    assert.doesNotMatch(JSON.stringify(denied.json), /PRIVATE/);
    allowed = true;
    const reply = await cli(svc, ['client-history', '--app', app, '--limit', '1']);
    assert.equal(reply.code, 0);
    assert.deepEqual(reply.json.calls, [{ id, ts, apps: [app], actions: [{ type: 'act_window', kind: 'paste' }], status: 'ok', executed: 1 }]);
    assert.equal(reply.json.automatic_replay_allowed, false);
    assert.equal(reply.json.requires_fresh_observation, true);
    assert.equal(received[1].app, app);
    assert.equal(received[1].limit, 1);

    const queryDetails = (ref = id) => cli(svc, ['client-history-detail', '--id', ref]);
    assert.equal((await queryDetails()).json.code, 'history_access_denied');
    allowed = false;
    detailAllowed = true;
    const detail = await queryDetails();
    assert.equal(detail.code, 0);
    assert.equal(detail.json.call.id, id);
    assert.equal(detail.json.call.details.receipts[0].mechanism, 'AXValue');
    assert.equal(detail.json.call.details.failure.code, 'unknown');
    assert.equal(detail.json.call.details.recovery.disposition, 'observe_again');
    assert.doesNotMatch(detail.stdout, /PRIVATE|private\/path/);
    assert.equal((await queryDetails(id.replace(/f$/, '0'))).json.status, 404);
    assert.equal((await queryDetails('../audit')).json.code, 'invalid_client_history_query');
    assert.equal(dev.requests.length, 0);
    assert.equal((await cli(svc, ['history'])).json.calls.length, 0);
    assert.equal((await fetch(svc.agentURL + '/v1/client-history')).status, 401);
    assert.equal(received.length, 5);
  } finally {
    dev.close();
    await svc.stop();
    fs.rmSync(svc.dir, { recursive: true, force: true });
  }
});

test('history detail retains focus handoff and cleanup errors without private messages', () => {
  for (const code of ['focus_handoff_pending', 'background_cleanup_pending']) {
    const details = sanitizeHistoryDetails({ failure: { code, message: 'private window' } });
    assert.equal(details.failure.code, code);
    assert.doesNotMatch(JSON.stringify(details), /private window/);
  }
});
