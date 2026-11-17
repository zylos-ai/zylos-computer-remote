import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startService, cli, sleep, SIM_PNG } from './helpers.js';
const peerRoot=process.env.COMPUTER_REMOTE_DESKTOP_PEER_ROOT;
test('actual isolated Controller observes selected backend through gateway and real CLI without native OS calls',
 {skip:!peerRoot?'Set COMPUTER_REMOTE_DESKTOP_PEER_ROOT to intended desktop checkout':false},async()=>{
  const load=relative=>import(pathToFileURL(path.join(peerRoot,relative)).href);
  const [{AppController},{pair,memoryStore}]=await Promise.all([load('src/core/controller.js'),load('src/core/identity.js')]);
  const svc=await startService();let controller;
  const target={bundle_id:'owned.capture.fixture',pid:123,window_id:456};
  const identity={...target,process_start_identity:'fixture-birth',window_identity:'fixture-birth:456',geometry:{x:10,y:20,width:2,height:1},scale:1,pointer_coordinate_contract:'window_points_v1'};
  const nativeCaps=['app_window_handles_v1','window_observation_v1','exact_window_capture_backend_v1'];
  const helper=new EventEmitter();helper.info={capabilities:[...nativeCaps]};const calls=[];let loseCapability=false,captureFailure=false;
  helper.request=async(method,params={})=>{
    calls.push({method,params:structuredClone(params)});
    if(method==='apps') return {frontmost:target.bundle_id,apps:[{...target,active:true}]};
    if(method==='semantic_windows') return {bundle_id:target.bundle_id,pid:target.pid,windows:[{...target,cg_window_id:target.window_id,role:'AXWindow',subrole:'AXStandardWindow'}]};
    if(method==='window_identity') return structuredClone(identity);
    if(method==='semantic_snapshot') {if(loseCapability)helper.info.capabilities=[];return {nodes:[],complete:true};}
    if(method==='capture_window') {
      if(captureFailure) throw Object.assign(new Error('Exact window capture pixels do not match native frame'),{code:'capture_geometry_mismatch',details:{capture_geometry:{stage:'native_candidate',expected_frame:{...identity.geometry,private_path:'discard'},pixels:{width:3,height:2,scale:1,private_path:'discard'},private_message:'discard'},capture_selection:{backend:'screencapturekit',requested_backend:'screencapturekit',selection_mode:'explicit',attempts:[{backend:'screencapturekit',status:'failed',code:'capture_geometry_mismatch',elapsed_ms:1}]}}});
      assert.equal(params.capture_backend,'screencapturekit');assert.equal(params.window_id,456);
      const metadata={backend:'screencapturekit',requested_backend:'screencapturekit',selection_mode:'explicit',on_current_space:true,
        coordinate_frame_proof:'same_sample_complete_full_content_rect_unit_content_scale',space_membership_source:'windowserver_per_window_display_space',
        attempts:[{backend:'screencapturekit',status:'captured',elapsed_ms:1,private_payload:'discard'}],freshness:{status:'not_established',content_freshness_verified:false},
        cursor_included:false,activation_requested:false,space_switch_requested:false,window_order_mutation_requested:false,opaque_white_content_detection:false,private_payload:'discard'};
      return {b64:SIM_PNG.toString('base64'),width:2,height:1,scale:1,target:structuredClone(identity),capture_frame:{...identity.geometry,coordinate_space:'screen_points',verified:true,source:'cg_window_bounds+exact_id_capture'},framing_validation:'exact_id_uniform_scale',capture_metadata:metadata};
    }
    assert.fail('Unexpected isolated helper request '+method);
  };
  const until=async predicate=>{for(let i=0;i<200;i++){if(await predicate())return;await sleep(10);}assert.fail('isolated peer readiness');};
  try {
    const id=await pair({server:svc.deviceURL,code:(await cli(svc,['pair-code'])).json.code,deviceName:'Owned capture fixture',clientVersion:'0.1.9'});
    controller=new AppController({helper,identityStore:memoryStore(id.toJSON()),grantStore:{load:()=>({[target.bundle_id]:'always'}),save:()=>assert.fail('no grants write')},auditDir:path.join(svc.dir,'audit'),clientVersion:'0.1.9',approvalMode:'automatic',settleMs:0,ui:{ask:()=>assert.fail('no authorization'),confirm:()=>assert.fail('no confirm'),appName:v=>v}});
    controller.permissions={screen:true,accessibility:true,input_monitoring:true};controller.connect();
    await until(()=>controller.conn==='online');await until(async()=>(await cli(svc,['devices'])).json.devices[0].state==='idle');
    assert.ok(controller.wireCapabilities.includes('exact_window_capture_backend_v1'));
    const act=actions=>cli(svc,['act',JSON.stringify(actions),'--device',id.deviceID,'--no-screenshot']);
    const bound=await act([{type:'get_window',bundle_id:target.bundle_id,pid:123,window_id:456}]);assert.equal(bound.code,0,JSON.stringify(bound.json));
    const selected={type:'observe_window',handle:bound.json.window_handle.handle,capture_backend:'screencapturekit'};
    const observed=await act([selected]);assert.equal(observed.code,0,JSON.stringify(observed.json));
    assert.equal(observed.json.observation.visual_actionable,true);assert.equal(observed.json.observation.observation_recovery.max_attempts,1);
    assert.deepEqual(observed.json.observation.capture_metadata,observed.json.observation.screenshot.capture_metadata);
    assert.equal(JSON.stringify(observed.json).includes('private_payload'),false);assert.equal(calls.filter(c=>c.method==='capture_window').length,1);
    captureFailure=true;const frameRefused=await act([selected]);assert.equal(frameRefused.code,0,JSON.stringify(frameRefused.json));assert.equal(frameRefused.json.observation.observation_id,null);assert.equal(frameRefused.json.observation.screenshot,undefined);assert.deepEqual(frameRefused.json.observation.screenshot_error.capture_geometry.pixels,{width:3,height:2,scale:1});assert.equal(JSON.stringify(frameRefused.json).includes('private_'),false);captureFailure=false;
    loseCapability=true;const refused=await act([selected]);assert.equal(refused.code,2);assert.equal(refused.json.error.code,'unsupported_capability');
    assert.equal(calls.filter(c=>c.method==='capture_window').length,2,'helper restart/capability loss cannot dispatch another capture');
  } finally {controller?.gateway?.stop();await svc.stop();}
});
