import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { OperationHistory, historyRecord, validateEffectFeedback, validateHistoryQuery, HISTORY_LIMITS } from '../src/lib/history.js';
import { createFeedbackProvenance } from '../src/lib/effect-feedback.js';
import { startService, SimDevice, cli, postJSON } from './helpers.js';

const ready = () => ({pause:{generation:0,epoch:'fixture-epoch',reason:null,emergency_stop:false},state:'idle'});
const target = {bundle_id:'example.fixture',pid:123,window_id:456};
const actions = [{type:'act_window',handle:'PRIVATE_BINDING',observation_id:'PRIVATE_TOKEN',action:{type:'click',x:1,y:2}}];
const observe = [{type:'observe_window',handle:'PRIVATE_BINDING'}];
const mutation = () => ({status:'ok',executed:1,action_results:[{type:'act_window',handle:'PRIVATE_BINDING',target,delivery_state:'sent',execution:{delivery_state:'sent',cleanup:{completed:true}}}]});
const observation = () => ({status:'ok',executed:1,observation:{handle:'PRIVATE_BINDING',target,visual_actionable:true,screenshot:{b64:'PRIVATE_PIXELS'},ax:{complete:true,target,nodes:[{ref:'PRIVATE_REF',role:'AXWindow',value:'PRIVATE_VALUE'}]},content_freshness:{status:'unverified'},capture_metadata:{on_current_space:true}}});

function unit() {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'effect-test-'));let now=10000;
 const history=new OperationHistory(dir,{now:()=>now}),provenance=createFeedbackProvenance(),conn=ready(),scope=provenance.scope(conn),device=crypto.randomUUID();
 const append=(a,r,started=now)=>{const record=historyRecord({deviceId:device,actions:a,result:r,now,verificationContext:provenance.context(a,r,scope,started)});assert.ok(history.append(record));return record;};
 return {dir,history,provenance,conn,scope,device,append,setNow:n=>now=n};
}

test('explicit agent verdict validates fresh same-binding chronology and persists distinct provenance without content',()=>{
 const u=unit();try{
  const a=u.append(actions,mutation());u.setNow(10010);const e=u.append(observe,observation());
  const r=u.history.recordFeedback({device:u.device,history_id:a.history_id,evidence_history_id:e.history_id,verdict:'verified',method:'visual'},u.scope);
  assert.equal(r.effect_verified,true);assert.equal(r.effect_feedback.source,'local_agent_attestation');assert.equal(r.effect_feedback.semantic_verification,'agent_attested');assert.equal(r.effect_feedback.provenance_validated,true);
  assert.equal(r.automatic_replay_allowed,false);assert.equal(r.requires_fresh_observation,true);
  const loaded=new OperationHistory(u.dir,{now:()=>10020});assert.equal(loaded.query({device:u.device,effect:'verified'})[0].effect_verified,true);
  const data=fs.readFileSync(path.join(u.dir,'operation-history/calls.json'),'utf8');assert.doesNotMatch(data,/PRIVATE|example\.fixture.*pid|"[^"\n]*(?:window_id|observation_id|handle|b64|value)[^"\n]*"\s*:|"(?:x|y)"\s*:/);
  const negative=u.history.recordFeedback({device:u.device,history_id:a.history_id,verdict:'not_observed',method:'visual'},u.scope);
  assert.equal(negative.effect_verified,false);assert.equal(negative.status,a.status);assert.deepEqual(negative.receipts,a.receipts);
 }finally{fs.rmSync(u.dir,{recursive:true,force:true});}
});

test('receipt alone, stale/earlier evidence, wrong binding/scope, failed cleanup and intervening mutation cannot establish success',()=>{
 for(const mode of ['receipt','stale','earlier','concurrent','binding','scope','cleanup','uncertain','stale_pixels','offspace','method','intervening','observe_only','expired']){
  const u=unit();try{
   const m=mutation();if(mode==='cleanup')m.action_results[0].execution.cleanup.completed=false;if(mode==='uncertain')m.action_results[0].execution.delivery_state='uncertain';
   let e;if(mode==='earlier'){e=u.append(observe,observation());u.setNow(10010);}
   const a=u.append(mode==='observe_only'?observe:actions,mode==='observe_only'?observation():m);u.setNow(10020);
   const o=observation(),oa=structuredClone(observe);if(mode==='binding'){oa[0].handle='OTHER_BINDING';o.observation.handle='OTHER_BINDING';}
   if(mode==='stale_pixels')o.observation.content_freshness.status='may_be_stale';if(mode==='offspace')o.observation.capture_metadata.on_current_space=false;if(mode==='method')o.observation.ax=null;
   if(!e)e=u.append(oa,o,mode==='concurrent'?9999:10020);
   if(mode==='stale')u.setNow(50021);if(mode==='expired')u.setNow(10020+HISTORY_LIMITS.ttlMs);
   if(mode==='intervening'){u.setNow(10030);u.append(actions,mutation());}
   const feedback={device:u.device,history_id:a.history_id,verdict:'verified',method:mode==='method'?'accessibility':'visual',...(mode==='receipt'?{}:{evidence_history_id:e.history_id})};
   if(mode==='receipt')assert.throws(()=>validateEffectFeedback(feedback),{code:'invalid_effect_feedback'});
   else assert.throws(()=>u.history.recordFeedback(feedback,mode==='scope'?crypto.randomUUID():u.scope),e=>/^feedback_/.test(e.code),mode);
   assert.equal(u.history.query({device:u.device,effect:'verified'}).length,0,mode);
  }finally{fs.rmSync(u.dir,{recursive:true,force:true});}
 }
});

test('feedback schema rejects content/payload fields and malformed reference filters',()=>{
 const r={history_id:crypto.randomUUID(),verdict:'unknown',method:'visual'};
 assert.deepEqual(validateEffectFeedback(r),r);
 for(const bad of [{...r,text:'SECRET'},{...r,verdict:'ok'},{...r,method:'guess'},{...r,history_id:'filename'},{...r,evidence_history_id:'coords'},[],null])assert.throws(()=>validateEffectFeedback(bad),{code:'invalid_effect_feedback'});
 assert.equal(validateHistoryQuery(new URLSearchParams('effect=verified')).effect,'verified');
 assert.throws(()=>validateHistoryQuery(new URLSearchParams('effect=ok')),{code:'invalid_history_query'});
});

test('live connection scope changes on Pause epoch and reconnect without granting new provenance to old records',()=>{
 const p=createFeedbackProvenance(),c=ready(),one=p.scope(c);assert.equal(p.scope(c),one);
 c.pause.reason='manual';assert.equal(p.scope(c),null);c.pause.reason=null;c.pause.generation++;assert.notEqual(p.scope(c),one);
 assert.notEqual(p.scope(ready()),one);assert.equal(p.scope({state:'idle'}),null);
});

test('real authenticated API and CLI accept explicit feedback, refuse stale state and never dispatch input',async()=>{
 const svc=await startService(),dev=new SimDevice({baseURL:svc.deviceURL});
 try{
  await dev.pair((await cli(svc,['pair-code'])).json.code);await dev.connect({capabilities:['background_preferred_policy_v1','window_actions_v1','app_window_handles_v1','window_observation_v1','background_window_click']});
  const status=()=>dev.send('status',{...ready()});status();await new Promise(r=>setTimeout(r,20));
  dev.respond=req=>req.actions[0].type==='observe_window'?observation():mutation();
  const a=await cli(svc,['act',JSON.stringify(actions),'--device',dev.deviceId,'--no-screenshot']);assert.equal(a.code,0,a.stderr);
  const e=await cli(svc,['act',JSON.stringify(observe),'--device',dev.deviceId,'--no-screenshot']);assert.equal(e.code,0,e.stderr);
  const body={device:dev.deviceId,history_id:a.json.history.history_id,evidence_history_id:e.json.history.history_id,verdict:'verified',method:'visual'};
  const before=dev.requests.length;
  assert.equal((await postJSON(svc.agentURL+'/v1/history/feedback',body)).status,401);
  assert.equal((await postJSON(svc.agentURL+'/v1/history/feedback',body,{'X-Computer-Remote-Token':svc.token(),'X-Forwarded-For':'127.0.0.1'})).status,403);
  assert.equal((await postJSON(svc.deviceURL+'/v1/history/feedback',body)).status,404);
  const feedback=await cli(svc,['history-feedback',JSON.stringify(body)]);assert.equal(feedback.code,0,feedback.stderr);assert.equal(feedback.json.record.effect_verified,true);
  const history=await cli(svc,['history','--device',dev.deviceId,'--effect','verified']);assert.equal(history.json.calls.length,1);
  const privateFile=fs.readFileSync(path.join(svc.dir,'operation-history/calls.json'),'utf8');assert.doesNotMatch(privateFile,/PRIVATE|"[^"\n]*(?:handle|observation_id|b64)[^"\n]*"\s*:/);
  dev.send('status',{state:'paused',pause:{...ready().pause,reason:'manual'}});await new Promise(r=>setTimeout(r,20));
  const paused=await cli(svc,['history-feedback',JSON.stringify(body)]);assert.equal(paused.json.code,'client_not_ready');
  dev.send('status',{state:'idle',pause:{...ready().pause,generation:1}});await new Promise(r=>setTimeout(r,20));
  const changed=await cli(svc,['history-feedback',JSON.stringify(body)]);assert.equal(changed.json.code,'feedback_scope_mismatch');
  assert.equal(dev.requests.length,before);
  await dev.unpair();const unknown=await cli(svc,['history-feedback',JSON.stringify(body)]);assert.equal(unknown.json.code,'unknown_device');
 }finally{dev.close();await svc.stop();}
});

test('safe bounded method summary keeps attested success, negative, uncertainty and raw receipt failures separate',async()=>{
 const {summarizeHistory}=await import('../src/lib/history.js');
 const device=crypto.randomUUID();
 const records=['verified','not_observed','unknown',null].map(verdict=>{
  const r=historyRecord({deviceId:device,actions,result:mutation(),now:100});
  if(verdict)r.effect_feedback={verdict};return r;
 });records[3].status='error';
 const result=summarizeHistory(records);assert.equal(result.methods.length,1);
 assert.deepEqual(Object.fromEntries(['samples','agent_attested_verified','not_observed','unknown','unreviewed','non_ok'].map(k=>[k,result.methods[0][k]])),{samples:4,agent_attested_verified:1,not_observed:1,unknown:1,unreviewed:1,non_ok:1});
 assert.equal(result.automatic_replay_allowed,false);assert.equal(result.sample_scope,'returned_records_only');
});
