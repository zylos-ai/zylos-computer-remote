import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {foregroundOwner,foregroundIdentity,foregroundOwnerRefusal} from '../src/lib/foreground-owner-contract.js';
import {sanitizeForegroundOwnerResult,foregroundOwnerFailure} from '../src/lib/foreground-owner-result.js';
import {normalizeWindowAction,requiredWindowCapabilities,hasWindowMutation} from '../src/lib/window-actions.js';
import {buildBatchParams,interpretExecute} from '../src/lib/actions.js';
import {startService,cli,SimDevice,postJSON} from './helpers.js';
import {historyRecord} from '../src/lib/history.js';
const capability='foreground_owner_snapshot_v1';
const action={type:'get_foreground_owner'};
const identity={bundle_id:'owned.fixture',pid:42,process_start_identity:'macos-proc-v1:123:456'};
const sample=()=>({...foregroundOwnerRefusal('unavailable','identity_unavailable'),status:'sampled_agreement',reason:'none',owner:{...identity,ax_focused_window_id:51,native_key_holder_pid:42}});
const body=()=>({status:'ok',executed:1,foreground_owner:sample(),task_continuation:{current_resource_mutation_allowed:false,foreground_escalation:'forbidden',automatic_replay_allowed:false}});
test('owner read has no selectors, no mutation, separate capability and no screenshot defaults',()=>{
  assert.deepEqual(normalizeWindowAction(action),action);
  assert.deepEqual(requiredWindowCapabilities([action]),[capability]);assert.equal(hasWindowMutation([action]),false);
  assert.deepEqual(buildBatchParams({actions:[action],screenshot_after:false}).actions,[action]);
  for(const p of [{actions:[action]},{actions:[action],screenshot_after:true},{actions:[action],screenshot_after:false,target_app:'owned.fixture'},
    {actions:[{type:'click',x:1,y:2},action],screenshot_after:false},{actions:[action],screenshot_after:false,authorization_wait_ms:1}])assert.throws(()=>buildBatchParams(p));
  for(const key of ['pid','bundle_id','window_id','handle','budget_ms','snapshot_id'])assert.throws(()=>normalizeWindowAction({...action,[key]:'PRIVATE'}));
});
test('owner schema distinguishes AX focused window from keyholder process and refuses authority/content',()=>{
  assert.deepEqual(foregroundIdentity(identity),identity);assert.deepEqual(foregroundOwner(sample()),sample());
  for(const modify of [v=>v.owner.title='PRIVATE',v=>v.owner.native_key_holder_pid=43,v=>v.owner.ax_focused_window_id=0,v=>v.owner.process_start_identity='PRIVATE',
    v=>v.exact_key_window_verified=true,v=>v.keyboard_receiver_verified=true,v=>v.continuity_verified=true,v=>v.input_authority=true,v=>v.read_only=false,
    v=>v.reason='front_changed',v=>v.status='known',v=>v.secret='PRIVATE',v=>v.owner.bundle_id='PRIVATE\nTEXT']){
    const v=sample();modify(v);assert.throws(()=>foregroundOwner(v),{code:'invalid_foreground_owner'});
  }
  assert.throws(()=>foregroundIdentity({...identity,source:'PRIVATE'}));
  for(const [status,reason] of [['changed','front_changed'],['changed','birth_changed'],['changed','focused_window_changed'],['budget_expired','budget_expired'],['grant_required','grant_required'],['protected','protected']])assert.equal(foregroundOwnerRefusal(status,reason).owner,null);
});
test('owner CLI/API filters before raster/history and preserves uncertain input evidence on unsolicited payloads',()=>{
  const input=body();input.secret='PRIVATE';input.error={message:'PRIVATE'};
  const cleaned=sanitizeForegroundOwnerResult(input,true);assert.doesNotMatch(JSON.stringify(cleaned),/PRIVATE/);
  assert.equal(cleaned.task_continuation.current_resource_mutation_allowed,false);
  const record=historyRecord({deviceId:'fixture-device',actions:[action],result:body()});
  assert.equal(record.actions[0].type,'get_foreground_owner');
  assert.doesNotMatch(JSON.stringify(record),/ax_focused_window_id|macos-proc-v1|foreground_owner":|owned.fixture/);
  assert.deepEqual(interpretExecute({status_code:200,body:body()},{foregroundOwner:true,save:()=>assert.fail('no raster')}).foreground_owner,sample());
  for(const key of ['screenshot','observation','ax_snapshot','frontmost_app','action_results'])assert.throws(()=>sanitizeForegroundOwnerResult({...body(),[key]:{}},true));
  assert.throws(()=>sanitizeForegroundOwnerResult({...body(),status:'paused'},true));
  assert.throws(()=>sanitizeForegroundOwnerResult(body(),false));
  const bad={...body(),executed:2,action_results:[{type:'click',execution:{delivery_state:'sent',events_posted:1,cleanup:{attempted:true,completed:null},secret:'PRIVATE'}}],native_outcomes:[{native_request_id:7,state:'terminal',delivery_state:'unknown',mutation_blocked:true,cleanup:{completed:null},text:'PRIVATE'}]};
  const failure=foregroundOwnerFailure(bad);assert.equal(failure.action_results[0].execution.delivery_state,'sent');assert.equal(failure.action_results[0].execution.cleanup.completed,null);
  assert.equal(failure.native_outcomes[0].mutation_blocked,true);assert.doesNotMatch(JSON.stringify(failure),/PRIVATE|foreground_owner":/);
});
test('real gateway+CLI enforce singleton/no screenshot, capability and privacy before publication/history',async()=>{
  const svc=await startService(),device=new SimDevice({baseURL:svc.deviceURL});
  try{
    await device.pair((await cli(svc,['pair-code'])).json.code);await device.connect({capabilities:['background_preferred_policy_v1']});
    const refused=await cli(svc,['act',JSON.stringify([action]),'--no-screenshot']);assert.equal(refused.code,2);assert.equal(device.requests.length,0);
    device.close();await device.closed;await device.connect({capabilities:['background_preferred_policy_v1',capability]});device.respond=()=>body();
    const headers={'X-Computer-Remote-Token':svc.token()};
    for(const params of [{actions:[action]},{actions:[action],screenshot_after:true},{actions:[action],screenshot_after:false,target_app:'owned.fixture'},
      {actions:[{type:'click',x:1,y:1},action],screenshot_after:false},{actions:[{...action,pid:42}],screenshot_after:false}]){
      const r=await postJSON(svc.agentURL+'/v1/execute',{action:'computer.batch',params},headers);assert.equal(r.json.status_code,400);assert.equal(device.requests.length,0);
    }
    const good=await cli(svc,['act',JSON.stringify([action]),'--no-screenshot']);assert.equal(good.code,0,good.stdout+good.stderr);assert.deepEqual(good.json.foreground_owner,sample());
    assert.equal(device.requests.at(-1).screenshot_after,false);assert.ok(device.requests.at(-1).required_capabilities.includes(capability));
    device.respond=()=>({...body(),foreground_owner:{...sample(),owner:{...sample().owner,title:'PRIVATE_OWNER_CONTENT'}}});
    const bad=await cli(svc,['act',JSON.stringify([action]),'--no-screenshot']);assert.equal(bad.code,2,bad.stdout+bad.stderr);assert.equal(bad.json.error.code,'invalid_foreground_owner');assert.doesNotMatch(JSON.stringify(bad.json),/PRIVATE_OWNER_CONTENT/);
    const history=fs.readFileSync(svc.dir+'/operation-history/calls.json','utf8');assert.doesNotMatch(history,/PRIVATE_OWNER_CONTENT|ax_focused_window_id|macos-proc-v1|"foreground_owner":/);
  }finally{device.close();await svc.stop();}
});
