import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { createFeedbackProvenance, feedbackReady } from '../src/lib/effect-feedback.js';
import { createFileRequests } from '../src/lib/file-transfer.js';
import { startService, SimDevice, cli, postJSON, sleep } from './helpers.js';
const pause = { generation: 0, epoch: 'review-epoch', reason: null, emergency_stop: false };
const target = { bundle_id: 'example.fixture', pid: 123, window_id: 456 }, handle='review-binding';
const action = [{type:'act_window',handle,observation_id:'review-observation',action:{type:'click',x:1,y:2}}];
const observe = [{type:'observe_window',handle}];
const mutation = () => ({status:'ok',executed:1,action_results:[{type:'act_window',handle,target,execution:{delivery_state:'sent',cleanup:{completed:true}}}]});
const observation = () => ({status:'ok',executed:1,observation:{handle,target,visual_actionable:true,screenshot:{b64:'FIXTURE_PIXELS'},ax:{complete:true,target,nodes:[{ref:'fixture-ref',role:'AXWindow'}]},content_freshness:{status:'unverified'},capture_metadata:{on_current_space:true}}});
function readyConnection() {
 const conn=new DeviceConn({readyState:1,send(){}},'fixture-device'); conn.pause={...pause};conn.state='idle';
 conn.capabilities=['background_preferred_policy_v1','app_window_handles_v1','window_actions_v1','window_observation_v1','background_window_click','file_transfer_v1','file_transfer_write_v1'];return conn;
}

test('feedback readiness requires idle, an actual empty pending map and no sticky uncertain mutation',()=>{
 const c=readyConnection();assert.equal(feedbackReady(c),true);
 c.state='running';assert.equal(feedbackReady(c),false);c.state='idle';
 c.pending.set('pending',()=>{});assert.equal(feedbackReady(c),false);c.pending.clear();
 c.pending=undefined;assert.equal(feedbackReady(c),false);c.pending=new Map();
 c.effectFeedbackUncertain=true;assert.equal(feedbackReady(c),false);
 assert.equal(c.pause.reason,null);assert.equal(c.pause.emergency_stop,false);
});

test('empty/error/incomplete/foreign AX and unknown Space do not provide verification provenance',()=>{
 const p=createFeedbackProvenance(),c=readyConnection(),scope=p.scope(c);
 for(const mode of ['empty','array','error','incomplete','foreign','diagnostic','unknown_space']) {
  const r=observation();
  if(mode!=='unknown_space') { r.observation.visual_actionable=false;r.observation.screenshot=null; }
  if(mode==='empty')r.observation.ax={};if(mode==='array')r.observation.ax=[];
  if(mode==='error')r.observation.ax_error='observation_timeout';
  if(mode==='incomplete')r.observation.ax.complete=false;
  if(mode==='foreign')r.observation.ax.target={...target,pid:999};
  if(mode==='diagnostic')r.observation.ax.nodes[0].diagnostic_only=true;
  if(mode==='unknown_space'){r.observation.ax=null;delete r.observation.capture_metadata;}
  assert.equal(p.context(observe,r,scope,1000).usable,false,mode);
 }
 assert.equal(p.context(observe,observation(),scope,1000).usable,true);
 const axOnly=observation();axOnly.observation.screenshot=null;axOnly.observation.visual_actionable=false;
 assert.deepEqual(p.context(observe,axOnly,scope,1000).methods,['accessibility']);
});

test('uncertain mutating timeout and late result never regain feedback readiness through idle; readonly timeout is distinct',async()=>{
 for(const kind of ['action','upload_begin','upload_chunk','upload_commit','readonly']) {
  const hub=new Hub({callTimeoutMs:8},{info(){}}),c=readyConnection();hub.register(c);
  const call=crypto.randomUUID(),file=kind.startsWith('upload_');
  const pending=hub.dispatch(c.deviceId,{call_id:call,...(file?{op:kind}:{actions:kind==='readonly'?observe:action})},file?'file.request':'action.request');
  assert.equal(feedbackReady(c),false);
  const timedout=await pending;assert.equal(timedout.error,'device_timeout');assert.equal(c.pending.size,0);
  assert.equal(c.effectFeedbackUncertain===true,kind!=='readonly',kind);
  assert.equal(hub.deliver(c,{call_id:call,status:'ok',execution:{delivery_state:'sent',cleanup:{completed:true}}},file?'file.result':'action.result'),false);
  c.state='idle';c.pause={...pause};assert.equal(feedbackReady(c),kind==='readonly');
 }
 const hub=new Hub({callTimeoutMs:100},{info(){}}),c=readyConnection();hub.register(c);
 const pending=hub.dispatch(c.deviceId,{call_id:'uncertain-action',actions:action});
 hub.deliver(c,{call_id:'uncertain-action',status:'ok',execution:{delivery_state:'sent',cleanup:{completed:null}}});await pending;
 assert.equal(feedbackReady(c),false);
 assert.deepEqual(c.pause,pause,'feedback marker does not change any controls');
 const readConn=readyConnection();hub.register(readConn);
 const read=hub.dispatch(readConn.deviceId,{call_id:'read-with-late-native',actions:observe});
 hub.deliver(readConn,{call_id:'read-with-late-native',status:'ok',native_outcomes:[{state:'awaiting_native',mutation_blocked:true,cleanup:{completed:null,tail_pending:true}}]});await read;
 assert.equal(feedbackReady(readConn),false,'reported unresolved native outcome blocks feedback even on a read result');
});

test('malformed successful upload acknowledgements set feedback-only uncertainty after transport completion',async()=>{
 for(const operation of ['upload_begin','upload_chunk','upload_commit']) {
  const c=readyConnection(),session='fixture-session',hash='a'.repeat(64);
  let corrupt=false;
  const hub={live:()=>c,session:()=>({id:session}),sessions:new Map([[c.deviceId,{id:session}]]),dispatch:async(_d,r)=>({result:{status:'ok',...(r.op==='upload_begin'?{upload_id:'fixture-upload',chunk_bytes:100}:r.op==='upload_chunk'?{upload_id:'fixture-upload',offset:0,bytes:1}:{upload_id:'fixture-upload',size:1,sha256:hash,committed:true}),...(corrupt?{upload_id:'wrong'}:{})}})};
  const request=createFileRequests({resolveDevice:()=>({device_id:c.deviceId}),hub});
  const base={device:c.deviceId,root_id:'fixture-root'};
  if(operation==='upload_begin'){
   hub.dispatch=async()=>({result:{status:'ok',upload_id:null,chunk_bytes:100}});
   assert.equal((await request({...base,op:'upload_begin',relative_path:'fixture.bin',size:1,sha256:hash})).status_code,502);
  } else {
   assert.equal((await request({...base,op:'upload_begin',relative_path:'fixture.bin',size:1,sha256:hash})).status_code,200);
   if(operation==='upload_commit')assert.equal((await request({...base,op:'upload_chunk',upload_id:'fixture-upload',offset:0,data_base64:'QQ=='})).status_code,200);
   corrupt=true;
   const result=await request({...base,op:operation,upload_id:'fixture-upload',...(operation==='upload_chunk'?{offset:0,data_base64:'QQ=='}:{})});assert.equal(result.status_code,502);
  }
  assert.equal(feedbackReady(c),false,operation);assert.deepEqual(c.pause,pause);
 }
});

test('real API refuses positive and negative feedback during pending action and every upload write stage',async()=>{
 const svc=await startService(),dev=new SimDevice({baseURL:svc.deviceURL});
 try {
  await dev.pair((await cli(svc,['pair-code'])).json.code);await dev.connect({capabilities:readyConnection().capabilities});
  dev.send('status',{state:'idle',pause});await sleep(20);
  let held=null,holdAction=false,holdFile=false;
  dev.respond=req=>{if(req.actions[0].type==='observe_window')return observation();if(holdAction){held=req;return null;}return mutation();};
  dev.ws.on('message',raw=>{const r=JSON.parse(raw);if(r.type==='file.request'&&holdFile)held=r;});
  const headers={'X-Computer-Remote-Token':svc.token()};
  const post=(route,body)=>postJSON(svc.agentURL+route,body,headers);
  async function evidence(){
   const a=await cli(svc,['act',JSON.stringify(action),'--device',dev.deviceId,'--no-screenshot']);
   const e=await cli(svc,['act',JSON.stringify(observe),'--device',dev.deviceId,'--no-screenshot']);
   return{device:dev.deviceId,history_id:a.json.history.history_id,evidence_history_id:e.json.history.history_id,verdict:'verified',method:'visual'};
  }
  async function waitHeld(){for(let i=0;i<200&&!held;i++)await sleep(5);assert.ok(held);}
  let body=await evidence();holdAction=true;
  let pending=post('/v1/execute',{device:dev.deviceId,action:'computer.batch',params:{actions:action,screenshot_after:false}});await waitHeld();
  for(const verdict of ['verified','unknown','not_observed']){
   const reply=await post('/v1/history/feedback',{...body,verdict});assert.equal(reply.status,409);assert.equal(reply.json.error,'client_not_ready');
  }
  dev.send('action.result',{call_id:held.call_id,...mutation()});await pending;holdAction=false;held=null;
  const hash='a'.repeat(64),base={device:dev.deviceId,root_id:'fixture-root'};
  for(const op of ['upload_begin','upload_chunk','upload_commit']){
   body=await evidence();holdFile=true;
   pending=post('/v1/files',{...base,op,...(op==='upload_begin'?{relative_path:'fixture.bin',size:1,sha256:hash}:{upload_id:'fixture-upload',...(op==='upload_chunk'?{offset:0,data_base64:'QQ=='}:{})})});await waitHeld();
   const reply=await post('/v1/history/feedback',body);assert.equal(reply.status,409,op);assert.equal(reply.json.error,'client_not_ready');
   dev.send('file.result',{call_id:held.call_id,status:'ok',...(op==='upload_begin'?{upload_id:'fixture-upload',chunk_bytes:100}:op==='upload_chunk'?{upload_id:'fixture-upload',offset:0,bytes:1}:{upload_id:'fixture-upload',size:1,sha256:hash,committed:true})});
   assert.equal((await pending).json.status_code,200,op);held=null;holdFile=false;
  }
  body=await evidence();
  dev.respond=()=>({...observation(),native_outcomes:[{state:'awaiting_native',mutation_blocked:true,cleanup:{completed:null,tail_pending:true}}]});
  await cli(svc,['act',JSON.stringify(observe),'--device',dev.deviceId,'--no-screenshot']);
  dev.send('status',{state:'idle',pause});await sleep(10);
  for(const verdict of ['verified','unknown','not_observed']){
   const reply=await post('/v1/history/feedback',{...body,verdict});assert.equal(reply.status,409);assert.equal(reply.json.error,'client_not_ready');
  }
 }finally{dev.close();await svc.stop();}
});


test('typed cleanup N/A is accepted only for the new exact foreground activation receipt; old null remains unknown',async()=>{
 for(const mode of ['new','old_null','wrong_type','wrong_mechanism','wrong_reason']){
  const hub=new Hub({callTimeoutMs:100},{info(){}}),c=readyConnection();hub.register(c);
  const receipt={type:'focus_app',mechanism:'NSRunningApplicationActivate',execution:{delivery_state:'sent',cleanup:{attempted:false,completed:true,requirement:'not_required',reason:'synchronous_running_app_activation_has_no_release_or_restore_scope'}}};
  if(mode==='old_null')receipt.execution.cleanup={attempted:null,completed:null};
  if(mode==='wrong_type')receipt.type='type';if(mode==='wrong_mechanism')receipt.mechanism='NSWorkspaceActivate';
  if(mode==='wrong_reason')receipt.execution.cleanup.reason='unknown';
  const pending=hub.dispatch(c.deviceId,{call_id:'activation-marker',actions:[{type:'focus_app',bundle_id:target.bundle_id}]});
  hub.deliver(c,{call_id:'activation-marker',status:'ok',action_results:[receipt]});await pending;
  assert.equal(feedbackReady(c),mode==='new',mode);
 }
});


test('only complete source witnessed bound rejection avoids new feedback uncertainty; prior uncertainty is never cleared',async()=>{
 for(const mode of ['new','old_null','proof_missing','events_unknown','wrong_code','sent','prior_unknown']){
  const hub=new Hub({callTimeoutMs:100},{info(){}}),c=readyConnection();hub.register(c);
  if(mode==='prior_unknown')c.effectFeedbackUncertain=true;
  const execution={delivery_state:'not_sent',events_posted:0,events_posted_known:true,mutation_dispatch:{attempted:false,proof:'bound_window_delivery_callback_not_entered'},cleanup:{requirement:'not_required',reason:'bound_window_rejected_before_native_mutation_dispatch',attempted:false,completed:true}};
  const result={call_id:'rejected-bound',status:'error',error:{code:'stale_observation'},task_continuation:{current_resource_mutation_allowed:false},action_results:[{type:'act_window',failed:true,execution}]};
  if(mode==='old_null'){execution.cleanup={attempted:null,completed:null};delete execution.mutation_dispatch;execution.events_posted=null;execution.events_posted_known=false;}
  if(mode==='proof_missing')delete execution.mutation_dispatch;
  if(mode==='events_unknown')execution.events_posted_known=false;
  if(mode==='wrong_code'){result.error.code='delivery_uncertain';result.task_continuation.current_resource_mutation_allowed=true;}
  if(mode==='sent')execution.delivery_state='sent';
  const pending=hub.dispatch(c.deviceId,{call_id:result.call_id,actions:action});hub.deliver(c,result);await pending;
  assert.equal(feedbackReady(c),mode==='new',mode);
 }
});

test('detached, cleanly delivered owner-focus tails temporarily defer feedback and never certify the original pending receipt', async () => {
  for (const mode of ['clean','legacy','blocked','released','malformed','out_of_order']) {
    const hub = new Hub({callTimeoutMs:100},{info(){}}), conn = readyConnection();
    if (mode !== 'legacy') conn.capabilities.push('focus_tail_feedback_v1');
    hub.register(conn);
    const result = mutation();
    result.action_results[0].execution = {
      delivery_state:'sent', cleanup:{completed:null}, automatic_replay_allowed:false,
      background_tail:{pending:true,state:'pending',restoration_verified:false,admission:'native_pre_mutation_drain_v1'},
    };
    result.native_outcomes = [{state:'awaiting_focus_tail',delivery_state:'sent',mutation_blocked:false,
      automatic_replay_allowed:false,error_code:null,protection_lineage:1,
      cleanup:{completed:null,target_cleanup_completed:true,tail_pending:true}}];
    result.focus_tail_feedback = {version:1,sequence:1,state:'pending'};
    if (mode === 'malformed') result.native_outcomes[0].cleanup.target_cleanup_completed = false;
    let p = hub.dispatch(conn.deviceId,{call_id:'pending-tail',actions:action});
    hub.deliver(conn,{call_id:'pending-tail',...result}); await p;
    assert.equal(feedbackReady(conn),false,mode);
    const provenance = createFeedbackProvenance();
    assert.equal(provenance.context(action,result,'scope',1000).usable,false,mode);
    const clear = observation();
    clear.focus_tail_feedback = {version:1,sequence:mode === 'out_of_order' ? 1 : 2,state:mode === 'released' ? 'uncertain' : 'clear'};
    if (mode === 'blocked') clear.native_outcomes = [{state:'cleanup_unverified',mutation_blocked:true,cleanup:{completed:null,tail_pending:false}}];
    p = hub.dispatch(conn.deviceId,{call_id:'next-read',actions:observe});
    hub.deliver(conn,{call_id:'next-read',...clear}); await p;
    assert.equal(feedbackReady(conn),mode === 'clean',mode);
    if (mode === 'clean') {
      const clean = mutation(); clean.focus_tail_feedback = {version:1,sequence:3,state:'clear'};
      p = hub.dispatch(conn.deviceId,{call_id:'next-clean',actions:action});
      hub.deliver(conn,{call_id:'next-clean',...clean}); await p;
      assert.equal(feedbackReady(conn),true);
      assert.equal(provenance.context(action,clean,provenance.scope(conn),2000).usable,true);
    }
  }
});


test('inconsistent or malformed focus-tail snapshots never clear feedback uncertainty', async () => {
  const pendingOutcome = {
    state: 'awaiting_focus_tail', delivery_state: 'sent', mutation_blocked: false,
    automatic_replay_allowed: false, error_code: null, protection_lineage: 1,
    cleanup: { completed: null, target_cleanup_completed: true, tail_pending: true },
  };
  const pendingSnapshot = { version: 1, sequence: 1, state: 'pending' };
  const variants = [
    ['clear with pending outcome', { ...pendingSnapshot, state: 'clear' }, [pendingOutcome]],
    ['pending without pending outcome', pendingSnapshot, []],
    ['invalid sequence', { ...pendingSnapshot, state: 'clear', sequence: 0 }, []],
    ['invalid version', { ...pendingSnapshot, state: 'clear', version: 2 }, []],
    ['invalid state', { ...pendingSnapshot, state: 'unknown' }, []],
    ['mutation blocked', pendingSnapshot, [{ ...pendingOutcome, mutation_blocked: true }]],
    ['replay allowed', pendingSnapshot, [{ ...pendingOutcome, automatic_replay_allowed: true }]],
    ['missing lineage', pendingSnapshot, [{ ...pendingOutcome, protection_lineage: undefined }]],
  ];
  for (const [name, snapshot, outcomes] of variants) {
    const hub = new Hub({ callTimeoutMs: 100 }, { info() {} }), conn = readyConnection();
    conn.capabilities.push('focus_tail_feedback_v1');
    hub.register(conn);
    let pending = hub.dispatch(conn.deviceId, { call_id: 'malformed-tail', actions: observe });
    hub.deliver(conn, { call_id: 'malformed-tail', ...observation(), focus_tail_feedback: snapshot, native_outcomes: outcomes });
    await pending;
    assert.equal(feedbackReady(conn), false, name);
    assert.equal(conn.effectFeedbackUncertain, true, name);
    pending = hub.dispatch(conn.deviceId, { call_id: 'later-clear', actions: observe });
    hub.deliver(conn, { call_id: 'later-clear', ...observation(), focus_tail_feedback: { version: 1, sequence: 2, state: 'clear' } });
    await pending;
    assert.equal(feedbackReady(conn), false, name + ' cannot clear prior uncertainty');
  }
});

test('a detached receipt without negotiated snapshot evidence remains permanently uncertain', async () => {
  const hub = new Hub({ callTimeoutMs: 100 }, { info() {} }), conn = readyConnection();
  hub.register(conn);
  const result = mutation();
  result.action_results[0].execution = {
    delivery_state: 'sent', cleanup: { completed: null }, automatic_replay_allowed: false,
    background_tail: { pending: true, state: 'pending', restoration_verified: false, admission: 'native_pre_mutation_drain_v1' },
  };
  result.focus_tail_feedback = { version: 1, sequence: 1, state: 'clear' };
  const pending = hub.dispatch(conn.deviceId, { call_id: 'unnegotiated-tail', actions: action });
  hub.deliver(conn, { call_id: 'unnegotiated-tail', ...result });
  await pending;
  assert.equal(conn.effectFeedbackUncertain, true);
  assert.equal(feedbackReady(conn), false);
});
