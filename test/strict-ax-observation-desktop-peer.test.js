import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startService, cli, sleep, SIM_PNG } from './helpers.js';
const peerRoot=process.env.COMPUTER_REMOTE_DESKTOP_PEER_ROOT;
const capability='strict_ax_observation_v1';
const ack={read_only:true,provider_opt_in_attempted:false,web_content:'not_requested'};

test('actual matched Controller preserves strict bind/observe through public CLI without opt-in calls or input',
 {skip:!peerRoot?'Set COMPUTER_REMOTE_DESKTOP_PEER_ROOT to intended desktop checkout':false},async()=>{
  assert.ok(fs.readFileSync(path.join(peerRoot,'src/core/window-action-contract.js')).equals(fs.readFileSync(new URL('../src/lib/window-actions.js',import.meta.url))),'shared window contract byte equality');
  const load=relative=>import(pathToFileURL(path.join(peerRoot,relative)).href);
  const [{AppController},{pair,memoryStore}]=await Promise.all([load('src/core/controller.js'),load('src/core/identity.js')]);
  const svc=await startService();let controller;
  const target={bundle_id:'owned.strict.fixture',pid:123,window_id:456};
  const identity={...target,process_start_identity:'fixture-birth',window_identity:'fixture-birth:456',geometry:{x:10,y:20,width:2,height:1},scale:1,pointer_coordinate_contract:'window_points_v1'};
  const helper=new EventEmitter();helper.info={capabilities:['app_window_handles_v1','window_observation_v1','background_window_click',capability]};
  const calls=[];let corrupt=false;
  helper.request=async(method,params={})=>{
    calls.push({method,params:structuredClone(params)});
    if(method==='watch_user_input')return{available:true,tap_location:'session'};
    if(method==='apps')return{frontmost:target.bundle_id,apps:[{...target,active:true}]};
    if(method==='semantic_windows')return{bundle_id:target.bundle_id,pid:target.pid,windows:[{...target,cg_window_id:target.window_id,role:'AXWindow',subrole:'AXStandardWindow'}],...(params.strict_read===true&&!corrupt?{accessibility_enablement:{...ack}}:{})};
    if(method==='window_identity')return structuredClone(identity);
    if(method==='semantic_snapshot')return{nodes:[],complete:true,...(params.strict_read===true&&!corrupt?{accessibility_enablement:{...ack}}:{})};
    if(method==='capture_window')return{b64:SIM_PNG.toString('base64'),width:2,height:1,scale:1,target:structuredClone(identity),capture_frame:{...identity.geometry,coordinate_space:'screen_points',verified:true,source:'cg_window_bounds+exact_id_capture'},framing_validation:'exact_id_uniform_scale'};
    throw Object.assign(new Error('Unexpected native operation '+method),{code:'unexpected_native_operation'});
  };
  helper.ready=async()=>helper.info;helper.start=()=>{};helper.stop=()=>{};
  const until=async predicate=>{for(let i=0;i<200;i++){if(await predicate())return;await sleep(10);}assert.fail('isolated peer readiness');};
  try{
    const id=await pair({server:svc.deviceURL,code:(await cli(svc,['pair-code'])).json.code,deviceName:'Owned strict fixture',clientVersion:'0.1.9'});
    controller=new AppController({helper,identityStore:memoryStore(id.toJSON()),grantStore:{load:()=>({[target.bundle_id]:'always'}),save:()=>assert.fail('no grant writes')},auditDir:path.join(svc.dir,'audit'),clientVersion:'0.1.9',approvalMode:'automatic',settleMs:0,ui:{ask:()=>assert.fail('no authorization'),confirm:()=>assert.fail('no confirm'),appName:v=>v}});
    controller.permissions={screen:true,accessibility:true,input_monitoring:true};controller.connect();await until(()=>controller.conn==='online');await until(async()=>(await cli(svc,['devices'])).json.devices[0].state==='idle');
    assert.ok(controller.wireCapabilities.includes(capability));
    const act=actions=>cli(svc,['act',JSON.stringify(actions),'--device',id.deviceID,'--no-screenshot']);
    const bind=()=>({type:'get_window',...target});
    const plain=await act([bind()]);assert.equal(plain.code,0,JSON.stringify(plain.json));
    const plainObserved=await act([{type:'observe_window',handle:plain.json.window_handle.handle}]);assert.equal(plainObserved.code,0,JSON.stringify(plainObserved.json));
    assert.equal(typeof plainObserved.json.observation.observation_id,'string');
    assert.ok(calls.filter(c=>['semantic_windows','semantic_snapshot'].includes(c.method)).every(c=>c.params.strict_read===undefined),'normal behavior unchanged');
    const start=calls.length;
    const strict=await act([{...bind(),ax_read_only:true}]);assert.equal(strict.code,0,JSON.stringify(strict.json));
    assert.equal(strict.json.window_handle.ax_read_only,true);assert.equal(strict.json.window_handle.input_authority,false);
    const handle=strict.json.window_handle.handle;
    const observed=await act([{type:'observe_window',handle}]);assert.equal(observed.code,0,JSON.stringify(observed.json));
    assert.equal(observed.json.observation.ax_read_only,true);assert.equal(observed.json.observation.diagnostic_only,true);assert.equal(observed.json.observation.input_authority,false);
    assert.equal(observed.json.observation.observation_id,null);assert.equal(observed.json.observation.visual_actionable,false);assert.equal(observed.json.task_continuation.current_resource_mutation_allowed,false);
    assert.ok(calls.slice(start).filter(c=>['semantic_windows','semantic_snapshot'].includes(c.method)).every(c=>c.params.strict_read===true),'strict native mode forwarded, including inherited observation');
    const before=calls.length;
    const refused=await act([{type:'act_window',handle,observation_id:'unused',action:{type:'click',x:0,y:0}}]);assert.equal(refused.code,2);assert.equal(calls.length,before,'strict input refused before native dispatch');
    corrupt=true;const malformed=await act([{...bind(),ax_read_only:true}]);assert.equal(malformed.code,2);assert.equal(malformed.json.window_handle,undefined);assert.equal(malformed.json.error.code,'identity_unavailable');corrupt=false;
    helper.info.capabilities=helper.info.capabilities.filter(c=>c!==capability);
    const strictReads=calls.filter(c=>c.params.strict_read===true).length;
    const stale=await act([{type:'observe_window',handle}]);assert.equal(stale.code,2);assert.equal(calls.filter(c=>c.params.strict_read===true).length,strictReads,'lost native capability cannot silently ignore strict mode');
    assert.ok(calls.every(c=>['apps','semantic_windows','window_identity','semantic_snapshot','capture_window','watch_user_input'].includes(c.method)));
  }finally{controller?.gateway?.stop();await svc.stop();}
});
