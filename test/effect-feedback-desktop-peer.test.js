import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startService, cli, sleep } from './helpers.js';
const peerRoot=process.env.COMPUTER_REMOTE_DESKTOP_PEER_ROOT;
test('real desktop Controller/Executor/WindowOperations focus then bound paste yields provenance-linked feedback',
 {skip:!peerRoot?'Set COMPUTER_REMOTE_DESKTOP_PEER_ROOT to the intended desktop checkout':false},async()=>{
 const load=relative=>import(pathToFileURL(path.join(peerRoot,relative)).href);
 const [{AppController},{GatewayClient},{pair,memoryStore}]=await Promise.all([load('src/core/controller.js'),load('src/core/gateway.js'),load('src/core/identity.js')]);
 const svc=await startService();let controller;
 const target={bundle_id:'example.feedback',pid:123,window_id:456},owner={bundle_id:'example.owner',pid:124};
 const identity={...target,process_start_identity:'fixture-birth',window_identity:'fixture-birth:456',geometry:{x:0,y:0,width:200,height:100},scale:1,pointer_coordinate_contract:'window_points_v1'};
 const sceneProof={backend:'authorized_window_composite',order_source:'cg_onscreen_only_front_to_back',membership_source:'cg_all_windows_identity_only',relative_order_proof:'cg_above_including_each_selected_source',scene_assurance:'sampled_not_atomic',content_freshness_verified:false,unmasked_display_equivalence:false,source_count:1,sources_truncated:false,sources:[{window_id:456,pid:123,on_screen_rank:2,inventory_index_not_order:12,layer:0,on_current_space:true,frame:{x:0,y:0,width:200,height:100},title:'PRIVATE_PROOF_TITLE'}]};
 let front=owner.bundle_id,value='before',inputCalls=0;
 const helper=new EventEmitter(),calls=[];
 helper.info={capabilities:['background_window_click','app_window_handles_v1','window_observation_v1','background_window_paste_plain_text','foreground_window_paste_v1','strict_background_pointer_v1']};
 helper.request=async(method,params={})=>{
  calls.push(method);
  if(method==='screenshot')return{b64:'eA==',width:200,height:100,scale:1,origin_x:0,origin_y:0,display_id:1,capture_metadata:sceneProof};
  if(method==='apps')return{frontmost:front,apps:[target,owner].map(a=>({...a,active:a.bundle_id===front}))};
  if(method==='watch_user_input')return{available:true,reason:'healthy',tap_location:'session'};
  if(method==='activate_app'){front=params.bundle_id;return{ok:true,pid:target.pid,mechanism:'NSRunningApplicationActivate',activation_requested:true,activation_requests_attempted:1,effect:'unverified',automatic_replay_allowed:false};}
  if(method==='semantic_windows')return{bundle_id:target.bundle_id,pid:target.pid,windows:[{...target,cg_window_id:target.window_id,role:'AXWindow',subrole:'AXStandardWindow'}]};
  if(method==='window_identity')return structuredClone(identity);
  if(method==='semantic_snapshot')return{snapshot_id:'fixture-snapshot',complete:true,target,nodes:[{ref:'fixture-field',role:'AXTextArea',value}]};
  if(method==='capture_window')return{b64:'eA==',width:200,height:100,scale:1,target:structuredClone(identity),capture_frame:{...identity.geometry,coordinate_space:'screen_points',verified:true,source:'cg_window_bounds+exact_id_capture'},framing_validation:'exact_id_uniform_scale',capture_metadata:{on_current_space:true}};
  if(method==='foreground_window_paste'){
   inputCalls++;value=params.text;
   return{mechanism:'CGEventKey:foreground_paste',delivery_state:'sent',transaction:{guard_cleanup:{completed:true},events_posted:4},clipboard:{restoration:'completed'}};
  }
  throw new Error('Unexpected isolated helper method '+method);
 };
 const until=async predicate=>{for(let i=0;i<200;i++){if(await predicate())return;await sleep(10);}assert.fail('isolated peer did not reach expected state');};
 try{
  const id=await pair({server:svc.deviceURL,code:(await cli(svc,['pair-code'])).json.code,deviceName:'Feedback fixture',clientVersion:'0.1.9'});
  controller=new AppController({helper,identityStore:memoryStore(id.toJSON()),grantStore:{load:()=>({[target.bundle_id]:'always',[owner.bundle_id]:'always'}),save:()=>assert.fail('unexpected grant write')},auditDir:path.join(svc.dir,'audit'),clientVersion:'0.1.9',approvalMode:'automatic',settleMs:0,ui:{ask:()=>assert.fail('unexpected authorization'),confirm:()=>assert.fail('unexpected confirmation'),appName:v=>v}});
  controller.displays=[{id:1,x:0,y:0,w:200,h:100,scale:1,main:true}];
  controller.permissions={screen:true,accessibility:true,input_monitoring:true};controller.connect();
  assert.ok(controller.gateway instanceof GatewayClient);
  await until(()=>controller.conn==='online');await until(async()=>(await cli(svc,['devices'])).json.devices[0].state==='idle');
  const act=async actions=>{
   const r=await cli(svc,['act',JSON.stringify(actions),'--device',id.deviceID,'--no-screenshot']);
   assert.equal(r.code,0,JSON.stringify(r.json));return r.json;
  };
  const scene=await act([{type:'screenshot'}]);
  assert.equal(scene.screenshot.capture_metadata.sources[0].on_screen_rank,2);
  assert.equal(scene.screenshot.capture_metadata.sources[0].inventory_index_not_order,12);
  assert.equal(scene.screenshot.capture_metadata.content_freshness_verified,false);
  assert.doesNotMatch(JSON.stringify(scene.screenshot.capture_metadata),/PRIVATE_PROOF/);
  const focused=await act([{type:'focus_app',bundle_id:target.bundle_id}]);
  assert.equal(focused.action_results[0].execution.cleanup.requirement,'not_required');
  assert.equal(focused.action_results[0].execution.cleanup.completed,true);
  const bound=await act([{type:'get_window',bundle_id:target.bundle_id,pid:target.pid,window_id:target.window_id}]);
  const handle=bound.window_handle.handle;
  const before=await act([{type:'observe_window',handle}]);
  controller.executor.windowOperations.now = () => Date.now() + 31_000;
  const rejected=await cli(svc,['act',JSON.stringify([{type:'act_window',handle,observation_id:before.observation.observation_id,action:{type:'click',x:10,y:10}}]),'--device',id.deviceID,'--no-screenshot']);
  assert.equal(rejected.code,2);assert.equal(rejected.json.error.code,'stale_observation');
  const rejectionReceipt=rejected.json.action_results[0].execution;
  assert.equal(rejectionReceipt.events_posted,0);assert.equal(rejectionReceipt.cleanup.completed,true);
  assert.equal(rejectionReceipt.cleanup.reason,'bound_window_rejected_before_native_mutation_dispatch');
  assert.equal(inputCalls,0,'expired observation never entered native mutation helper');
  const renewed=await act([{type:'observe_window',handle}]);
  const pasted=await act([{type:'act_window',handle,observation_id:renewed.observation.observation_id,action:{type:'paste',text:'fictional changed text',delivery_mode:'foreground'}}]);
  assert.equal(pasted.action_results[0].execution.delivery_state,'sent');
  assert.equal(pasted.action_results[0].execution.cleanup.completed,true);assert.equal(inputCalls,1);
  const after=await act([{type:'observe_window',handle}]);assert.equal(after.observation.ax.nodes[0].value,'fictional changed text');
  await until(async()=>(await cli(svc,['devices'])).json.devices[0].state==='idle');
  const feedback=await cli(svc,['history-feedback',JSON.stringify({history_id:pasted.history.history_id,evidence_history_id:after.history.history_id,verdict:'verified',method:'visual_and_accessibility'}),'--device',id.deviceID]);
  assert.equal(feedback.code,0,JSON.stringify(feedback.json));assert.equal(feedback.json.record.effect_verified,true);
  assert.equal(feedback.json.record.effect_feedback.semantic_verification,'agent_attested');
  assert.equal(inputCalls,1,'feedback dispatches no input');
  assert.equal(controller.paused,false);assert.equal(controller.stopped,false);
  const findVerified = (app, action) => cli(svc, [
    'history', '--device', id.deviceID, '--app', app, '--action', action, '--effect', 'verified',
  ]);
  const written = await findVerified(target.bundle_id, 'paste');
  assert.equal(written.code, 0, written.stderr);
  assert.equal(written.json.calls.length, 1);
  assert.equal(written.json.calls[0].history_id, pasted.history.history_id);
  assert.equal(written.json.method_summary.methods[0].agent_attested_verified, 1);
  assert.equal(written.json.requires_fresh_observation, true);
  assert.equal((await findVerified(owner.bundle_id, 'paste')).json.calls.length, 0);
  assert.equal((await findVerified(target.bundle_id, 'click')).json.calls.length, 0);
  assert.ok(calls.includes('foreground_window_paste'));
 }finally{controller?.gateway?.stop();await svc.stop();}
});
