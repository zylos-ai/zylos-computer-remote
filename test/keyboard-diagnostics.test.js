import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeWindowAction, requiredWindowCapabilities, hasWindowMutation } from '../src/lib/window-actions.js';
import { keyboardDiagnostics } from '../src/lib/keyboard-diagnostics.js';
import { interpretExecute } from '../src/lib/actions.js';
import { historyRecord } from '../src/lib/history.js';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { startService, cli, SimDevice, SIM_PNG, postJSON } from './helpers.js';
const capability='exact_window_keyboard_diagnostics_v1';
const action={type:'observe_window',handle:'owned-fixture-handle',keyboard_diagnostics:true};
const capabilities=['background_preferred_policy_v1','window_observation_v1',capability];
const check=()=>({status:'not_checked',basis:null,check:null,code:null,attribute:null,native_status:null,ax_error:null});
const diagnostic=()=>({schema_version:1,read_only:true,input_authority:false,status:'observed',identity_stable:true,visibility:{...check(),status:'verified',basis:'attached_sheet_parent_and_exact_cg'},focus:{...check(),status:'unproved',check:'typed_relation',code:'background_focus_unverified',attribute:'AXFocusedUIElement',native_status:'no_value',ax_error:-25212}});
const result=()=>({status:'ok',executed:1,task_continuation:{current_resource_mutation_allowed:false,automatic_replay_allowed:false},observation:{keyboard_diagnostics:diagnostic(),observation_id:'existing-visual-token',visual_actionable:true,screenshot:{b64:SIM_PNG.toString('base64'),width:2,height:1,scale:1}}});

test('read-only keyboard diagnostic opt-in is true-only, capability-gated and never a mutation',()=>{
  assert.deepEqual(normalizeWindowAction(action),action);
  assert.equal(hasWindowMutation([action]),false);
  assert.deepEqual(normalizeWindowAction({type:'observe_window',handle:'h'}),{type:'observe_window',handle:'h'});
  assert.ok(requiredWindowCapabilities([action]).includes(capability));
  assert.ok(!requiredWindowCapabilities([{type:'observe_window',handle:'h'}]).includes(capability));
  for(const keyboard_diagnostics of [false,null,0,1,'true',{},[]]) assert.throws(()=>normalizeWindowAction({...action,keyboard_diagnostics}));
  assert.throws(()=>normalizeWindowAction({...action,ready_for_input:true}));
});
test('fixed diagnostic schema preserves typed absence and rejects content, unknowns and authority claims',()=>{
  const d=diagnostic();assert.deepEqual(keyboardDiagnostics(d),d);
  for(const alter of [d=>d.text='PRIVATE',d=>d.focus.ref='PRIVATE',d=>d.visibility.title='PRIVATE',d=>d.input_authority=true,d=>d.read_only=false,d=>d.schema_version=2,d=>d.identity_stable=false,d=>d.focus.native_status='PRIVATE',d=>d.focus.attribute='AXValue',d=>d.focus.ax_error=-1,d=>d.focus.ax_error=-25300,d=>d.focus.ax_error=-25212.5,d=>d.focus.code='PRIVATE',d=>d.focus.status='verified',d=>d.visibility.basis='PRIVATE',d=>{d.status='budget_expired';d.identity_stable=false;},d=>{d.focus.status='verified';d.focus.basis='native_flags';}]) {
    const bad=structuredClone(d);alter(bad);assert.throws(()=>keyboardDiagnostics(bad),{code:'invalid_keyboard_diagnostics'});
  }
  for(const status of ['unavailable','budget_expired','identity_changed']){
    const d=diagnostic();d.status=status;d.identity_stable=false;d.visibility=check();d.focus=check();assert.deepEqual(keyboardDiagnostics(d),d);
  }
});
test('CLI validates namespace before all raster saves and preserves only pre-existing authority and restriction facts',()=>{
  let saves=0;const save=()=>{saves++;return '/private/test.png';};const b=result();
  const out=interpretExecute({status_code:200,body:b},{keyboardDiagnostics:true,save});
  assert.equal(saves,1);assert.deepEqual(out.observation.keyboard_diagnostics,b.observation.keyboard_diagnostics);
  assert.equal(out.observation.observation_id,'existing-visual-token');assert.equal(out.task_continuation.current_resource_mutation_allowed,false);
  for(const alter of [b=>delete b.observation.keyboard_diagnostics,b=>b.observation.keyboard_diagnostics.focus.text='PRIVATE',b=>b.observation.keyboard_diagnostics.input_authority=true,b=>b.observation.keyboard_diagnostics=null]){
    const bad=structuredClone(b);alter(bad);assert.throws(()=>interpretExecute({status_code:200,body:bad},{keyboardDiagnostics:true,save}));
  }
  assert.throws(()=>interpretExecute({status_code:200,body:b},{save}),'unsolicited diagnostic refused');
  assert.equal(saves,1,'malformed/unsolicited responses never save a partial raster');
  const noVisual=structuredClone(b);delete noVisual.observation.observation_id;delete noVisual.observation.screenshot;noVisual.observation.visual_actionable=false;
  const read=interpretExecute({status_code:200,body:noVisual},{keyboardDiagnostics:true,save});assert.equal(read.observation.observation_id,undefined);assert.equal(read.observation.visual_actionable,false);
  const terminal=interpretExecute({status_code:403,body:{status:'error',error:{code:'permission_missing'}}},{keyboardDiagnostics:true,save});assert.equal(terminal.ok,false);
  const record=historyRecord({deviceId:'fixture-device',actions:[action],result:b});assert.doesNotMatch(JSON.stringify(record),/keyboard_diagnostics|AXFocusedUIElement|existing-visual-token|owned-fixture-handle/);
});
test('Hub refuses diagnostic after connection replacement before sending any batch prefix',async()=>{
  const sent=[],ws={readyState:1,send:v=>sent.push(v),close(){},terminate(){}};
  const hub=new Hub({callTimeoutMs:100},{info(){}}),old=new DeviceConn(ws,'device');old.capabilities=capabilities;hub.register(old);
  const next=new DeviceConn(ws,'device');next.capabilities=['window_observation_v1'];hub.register(next);
  const r=await hub.dispatch('device',{call_id:'c',actions:[{type:'click',x:1,y:1},action]});
  assert.equal(r.error,'capability_unavailable');assert.ok(r.missing_capabilities.includes(capability));assert.equal(sent.length,0);
});
test('real API and CLI gate old clients, reject malformed metadata before publication and preserve real mixed receipts',async()=>{
  const svc=await startService(),device=new SimDevice({baseURL:svc.deviceURL});
  try{
    await device.pair((await cli(svc,['pair-code'])).json.code);await device.connect({capabilities:capabilities.filter(c=>c!==capability)});
    const refused=await cli(svc,['act',JSON.stringify([{type:'click',x:1,y:1},action]),'--no-screenshot']);assert.equal(refused.code,2);assert.equal(device.requests.length,0);
    device.close();await device.closed;await device.connect({capabilities});device.respond=()=>result();
    const accepted=await cli(svc,['act',JSON.stringify([action]),'--no-screenshot']);assert.equal(accepted.code,0,accepted.stdout+accepted.stderr);
    assert.deepEqual(device.requests.at(-1).actions,[action]);assert.ok(device.requests.at(-1).required_capabilities.includes(capability));
    assert.equal(accepted.json.task_continuation.current_resource_mutation_allowed,false);assert.equal(accepted.json.observation.keyboard_diagnostics.focus.native_status,'no_value');assert.deepEqual(fs.readFileSync(accepted.json.observation.screenshot.path),SIM_PNG);
    const before=device.requests.length;const invalid=await postJSON(svc.agentURL+'/v1/execute',{action:'computer.batch',params:{actions:[{...action,keyboard_diagnostics:false}],screenshot_after:false}},{'X-Computer-Remote-Token':svc.token()});assert.equal(invalid.json.status_code,400);assert.equal(device.requests.length,before);
    const receipt={type:'click',execution:{delivery_state:'sent',events_posted:1,cleanup:{attempted:true,completed:true}}};
    device.respond=()=>{const b=result();b.executed=2;b.action_results=[{...receipt,ref:'PRIVATE_NESTED_REF',observation_id:'PRIVATE_NESTED_TOKEN',screenshot:{b64:'PRIVATE_NESTED_IMAGE'},execution:{...receipt.execution,text:'PRIVATE_NESTED_TEXT',cleanup:{...receipt.execution.cleanup,path:'PRIVATE_NESTED_PATH'}}}];b.execution={delivery_state:'unknown',events_posted:0,cleanup:{attempted:true,completed:null,text:'PRIVATE_NESTED_CLEANUP'},title:'PRIVATE_NESTED_TITLE'};b.native_outcomes=[{native_request_id:17,state:'terminal',delivery_state:'unknown',cleanup:{completed:null,tail_pending:false},mutation_blocked:true,text:'PRIVATE_NESTED_OUTCOME',screenshot:{b64:'PRIVATE_NESTED_IMAGE'}}];b.observation.keyboard_diagnostics.focus.ref='PRIVATE_DIAGNOSTIC';return b;};
    const response=await postJSON(svc.agentURL+'/v1/execute',{action:'computer.batch',params:{actions:[{type:'click',x:1,y:1},action],screenshot_after:false}},{'X-Computer-Remote-Token':svc.token()});
    assert.equal(response.json.body.status,'error');assert.equal(response.json.body.error.code,'invalid_keyboard_diagnostics');assert.equal(response.json.body.executed,2);assert.equal(response.json.body.action_results[0].type,'click');assert.equal(response.json.body.action_results[0].execution.delivery_state,'sent');assert.equal(response.json.body.action_results[0].execution.events_posted,1);assert.deepEqual(response.json.body.action_results[0].execution.cleanup,{attempted:true,completed:true});
    assert.equal(response.json.body.execution.delivery_state,'unknown');assert.equal(response.json.body.execution.cleanup.completed,null);assert.equal(response.json.body.native_outcomes[0].delivery_state,'unknown');assert.equal(response.json.body.native_outcomes[0].mutation_blocked,true);assert.equal(response.json.body.observation,undefined);assert.equal(response.json.body.task_continuation.current_resource_mutation_allowed,false);assert.equal(response.json.body.automatic_replay_allowed,false);assert.doesNotMatch(JSON.stringify(response.json),/PRIVATE_|existing-visual-token|"keyboard_diagnostics":|"b64":/);
    device.respond=()=>{const b=result();delete b.observation.keyboard_diagnostics;return b;};
    const missing=await cli(svc,['act',JSON.stringify([action]),'--no-screenshot']);assert.equal(missing.code,2);assert.equal(missing.json.error.code,'invalid_keyboard_diagnostics');assert.equal(missing.json.observation,undefined);assert.doesNotMatch(fs.readFileSync(svc.dir+'/operation-history/calls.json','utf8'),/PRIVATE_|existing-visual-token|"keyboard_diagnostics":|AXFocusedUIElement/);
  }finally{device.close();await svc.stop();}
});
