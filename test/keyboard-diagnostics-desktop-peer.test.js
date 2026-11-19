import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startService, cli, sleep, SIM_PNG } from './helpers.js';
const peerRoot=process.env.COMPUTER_REMOTE_DESKTOP_PEER_ROOT;
const capability='exact_window_keyboard_diagnostics_v1';
const check=()=>({status:'not_checked',basis:null,check:null,code:null,attribute:null,native_status:null,ax_error:null});
const sample=()=>({schema_version:1,read_only:true,input_authority:false,status:'observed',identity_stable:true,visibility:{...check(),status:'verified',basis:'native_flags'},focus:{...check(),status:'unproved',check:'typed_relation',code:'background_focus_unverified',attribute:'AXFocusedUIElement',native_status:'no_value',ax_error:-25212}});
test('actual isolated Controller samples opt-in diagnostics through gateway and CLI without native mutation',
 {skip:!peerRoot?'Set COMPUTER_REMOTE_DESKTOP_PEER_ROOT to intended desktop checkout':false},async()=>{
  assert.ok(fs.readFileSync(path.join(peerRoot,'src/core/keyboard-diagnostics.js')).equals(fs.readFileSync(new URL('../src/lib/keyboard-diagnostics.js',import.meta.url))),'shared diagnostic sanitizer byte equality');
  assert.ok(fs.readFileSync(path.join(peerRoot,'src/core/window-action-contract.js')).equals(fs.readFileSync(new URL('../src/lib/window-actions.js',import.meta.url))),'shared window contract byte equality');
  const load=relative=>import(pathToFileURL(path.join(peerRoot,relative)).href);
  const [{AppController},{pair,memoryStore}]=await Promise.all([load('src/core/controller.js'),load('src/core/identity.js')]);
  const svc=await startService();let controller;
  const target={bundle_id:'owned.keyboard.fixture',pid:123,window_id:456};
  const identity={...target,process_start_identity:'fixture-birth',window_identity:'fixture-birth:456',geometry:{x:10,y:20,width:2,height:1},scale:1,pointer_coordinate_contract:'window_points_v1'};
  const helper=new EventEmitter();const nativeCaps=['app_window_handles_v1','window_observation_v1','background_window_click',capability];helper.info={capabilities:[...nativeCaps]};const calls=[];let corrupt=false,loseCapability=false;
  helper.request=async(method,params={})=>{
    calls.push({method,params:structuredClone(params)});
    if(method==='watch_user_input')return {available:true,tap_location:'session'};
    if(method==='apps')return{frontmost:target.bundle_id,apps:[{...target,active:true}]};
    if(method==='semantic_windows')return{bundle_id:target.bundle_id,pid:target.pid,windows:[{...target,cg_window_id:target.window_id,role:'AXWindow',subrole:'AXStandardWindow'}]};
    if(method==='window_identity')return structuredClone(identity);
    if(method==='semantic_snapshot'){if(loseCapability)helper.info.capabilities=[];return{nodes:[],complete:true};}
    if(method==='capture_window')return{b64:SIM_PNG.toString('base64'),width:2,height:1,scale:1,target:structuredClone(identity),capture_frame:{...identity.geometry,coordinate_space:'screen_points',verified:true,source:'cg_window_bounds+exact_id_capture'},framing_validation:'exact_id_uniform_scale'};
    if(method==='keyboard_diagnostics'){
      assert.equal(params.pid,123);assert.equal(params.window_id,456);assert.equal(params.bundle_id,target.bundle_id);assert.ok(Number.isInteger(params.budget_ms)&&params.budget_ms>0&&params.budget_ms<=1000);
      return corrupt?{...sample(),private_text:'PRIVATE_DIAGNOSTIC'}:sample();
    }
    assert.fail('Read-only path called unexpected helper operation '+method);
  };
  const until=async predicate=>{for(let i=0;i<200;i++){if(await predicate())return;await sleep(10);}assert.fail('isolated peer readiness');};
  try{
    const id=await pair({server:svc.deviceURL,code:(await cli(svc,['pair-code'])).json.code,deviceName:'Owned keyboard fixture',clientVersion:'0.1.9'});
    controller=new AppController({helper,identityStore:memoryStore(id.toJSON()),grantStore:{load:()=>({[target.bundle_id]:'always'}),save:()=>assert.fail('no grant writes')},auditDir:path.join(svc.dir,'audit'),clientVersion:'0.1.9',approvalMode:'automatic',settleMs:0,ui:{ask:()=>assert.fail('no authorization'),confirm:()=>assert.fail('no confirm'),appName:v=>v}});
    controller.permissions={screen:true,accessibility:true,input_monitoring:true};controller.connect();await until(()=>controller.conn==='online');await until(async()=>(await cli(svc,['devices'])).json.devices[0].state==='idle');
    assert.ok(controller.wireCapabilities.includes(capability));
    const act=actions=>cli(svc,['act',JSON.stringify(actions),'--device',id.deviceID,'--no-screenshot']);
    const bound=await act([{type:'get_window',bundle_id:target.bundle_id,pid:123,window_id:456}]);assert.equal(bound.code,0,JSON.stringify(bound.json));
    const selected={type:'observe_window',handle:bound.json.window_handle.handle,keyboard_diagnostics:true};
    const plain=await act([{type:'observe_window',handle:bound.json.window_handle.handle}]);assert.equal(plain.code,0,JSON.stringify(plain.json));assert.equal(calls.filter(c=>c.method==='keyboard_diagnostics').length,0,'omitted option makes no diagnostic request');
    const observed=await act([selected]);assert.equal(observed.code,0,JSON.stringify(observed.json));assert.deepEqual(observed.json.observation.keyboard_diagnostics,sample());assert.equal(observed.json.observation.observation_recovery.max_attempts,1);assert.equal(calls.filter(c=>c.method==='keyboard_diagnostics').length,1);
    corrupt=true;const rejected=await act([selected,{type:'act_window',handle:selected.handle,observation_id:observed.json.observation.observation_id,action:{type:'click',x:1,y:0}}]);assert.equal(rejected.code,2,JSON.stringify(rejected.json));assert.equal(rejected.json.error.code,'invalid_keyboard_diagnostics');assert.equal(rejected.json.observation,undefined);assert.doesNotMatch(JSON.stringify(rejected.json),/PRIVATE_DIAGNOSTIC/);corrupt=false;
    const before=calls.filter(c=>c.method==='keyboard_diagnostics').length;loseCapability=true;const stale=await act([selected]);assert.equal(stale.code,2,JSON.stringify(stale.json));assert.equal(stale.json.error.code,'unsupported_capability');assert.equal(calls.filter(c=>c.method==='keyboard_diagnostics').length,before,'capability loss before native call stops diagnostic dispatch');
    assert.ok(calls.every(c=>['apps','semantic_windows','window_identity','semantic_snapshot','capture_window','keyboard_diagnostics','watch_user_input'].includes(c.method)));
  }finally{controller?.gateway?.stop();await svc.stop();}
});
