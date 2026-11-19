import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeWindowAction, requiredWindowCapabilities, hasWindowMutation, STRICT_AX_OBSERVATION_CAPABILITY as capability } from '../src/lib/window-actions.js';
import { StrictAxObservationScope, sanitizeStrictAxObservationResult, strictAxObservationFailure } from '../src/lib/strict-ax-observation.js';
import { validateActions } from '../src/lib/agent-lane.js';
import { normalizeAction, interpretExecute } from '../src/lib/actions.js';
import { createFeedbackProvenance } from '../src/lib/effect-feedback.js';
import { historyRecord } from '../src/lib/history.js';
import { Hub, DeviceConn } from '../src/lib/hub.js';
import { startService, cli, SimDevice, SIM_PNG, postJSON } from './helpers.js';
const bind={type:'get_window',bundle_id:'org.openmax.fixture',pid:123,window_id:456,ax_read_only:true};
const observe={type:'observe_window',handle:'private-strict-handle',ax_read_only:true};
const flags={ax_read_only:true,diagnostic_only:true,input_authority:false};
const continuation={current_resource_mutation_allowed:false,automatic_replay_allowed:false,foreground_escalation:'forbidden'};
const capabilities=['background_preferred_policy_v1','app_window_handles_v1','window_observation_v1',capability];
const bound=()=>({status:'ok',executed:1,window_handle:{handle:observe.handle,...flags},task_continuation:{...continuation}});
const observed=()=>({status:'ok',executed:1,observation:{handle:observe.handle,...flags,observation_id:null,visual_actionable:false,screenshot:{b64:SIM_PNG.toString('base64'),width:2,height:1,scale:1}},task_continuation:{...continuation}});

test('strict field is true-only on get/observe, capability required and defaults unchanged',()=>{
  for(const action of [bind,observe]) {
    assert.deepEqual(normalizeWindowAction(action),action);
    assert.equal(hasWindowMutation([action]),false);
    assert.ok(requiredWindowCapabilities([action]).includes(capability));
    const plain={...action};delete plain.ax_read_only;
    assert.deepEqual(normalizeWindowAction(plain),plain);
    assert.ok(!requiredWindowCapabilities([plain]).includes(capability));
    for(const ax_read_only of [false,null,0,1,'true',{},[]])assert.throws(()=>normalizeWindowAction({...action,ax_read_only}));
  }
  for(const action of [{type:'click',x:0,y:0},{type:'screenshot'},{type:'type',text:'unused'},{type:'ax_snapshot'},{type:'get_app',bundle_id:bind.bundle_id},{type:'launch_app',bundle_id:bind.bundle_id,activate:false},{type:'act_window',handle:'h',observation_id:'o',action:{type:'click',x:0,y:0}}])
    {
      assert.throws(()=>normalizeAction({...action,ax_read_only:true}));
      assert.match(validateActions([{...action,ax_read_only:true}],10),/ax_read_only|Unsupported window operation field/);
    }
});

test('strict acknowledgment is mandatory before publication or raster writes',()=>{
  let saves=0;const save=()=>{saves++;return '/private/test.png';};
  const opts={save,strictAx:{observeRequested:true}};
  const out=interpretExecute({status_code:200,body:observed()},opts);
  assert.equal(saves,1);assert.equal(out.observation.observation_id,null);assert.equal(out.observation.visual_actionable,false);
  for(const alter of [r=>delete r.observation.ax_read_only,r=>r.observation.diagnostic_only=false,r=>r.observation.input_authority=true,r=>r.observation.observation_id='PRIVATE_TOKEN',r=>r.observation.visual_actionable=true,r=>r.task_continuation.current_resource_mutation_allowed=true,r=>delete r.task_continuation.automatic_replay_allowed,r=>r.task_continuation.foreground_escalation='agent_selected']) {
    const raw=observed();alter(raw);assert.throws(()=>interpretExecute({status_code:200,body:raw},opts),{code:'bad_request'});
  }
  assert.equal(saves,1);
  assert.throws(()=>sanitizeStrictAxObservationResult({status:'ok'},{bindRequested:true}));
  assert.throws(()=>sanitizeStrictAxObservationResult({status:'error',observation:{}},{observeRequested:true}));
  assert.equal(sanitizeStrictAxObservationResult({status:'error',error:{code:'permission_missing'}},{observeRequested:true}).status,'error');
  assert.equal(sanitizeStrictAxObservationResult(observed()).observation.input_authority,false,'coherent inherited acknowledgment accepted');
  const malformed=observed();malformed.observation.secret='PRIVATE_SCENE';malformed.observation.input_authority=true;
  const failure=strictAxObservationFailure(malformed);
  assert.equal(failure.observation,undefined);assert.equal(failure.task_continuation.current_resource_mutation_allowed,false);
  assert.doesNotMatch(JSON.stringify(failure),/PRIVATE_|private-strict-handle|b64/);
  const mixed=structuredClone(malformed);mixed.executed=2;mixed.action_results=[{type:'click',private_ref:'PRIVATE_REF',execution:{delivery_state:'sent',events_posted:1,cleanup:{attempted:true,completed:true},text:'PRIVATE_TEXT'}}];
  const retained=strictAxObservationFailure(mixed);
  assert.equal(retained.executed,2);assert.equal(retained.action_results[0].execution.delivery_state,'sent');assert.equal(retained.action_results[0].execution.events_posted,1);assert.equal(retained.action_results[0].execution.cleanup.completed,true);assert.doesNotMatch(JSON.stringify(retained),/PRIVATE_|private-strict-handle|b64/);
  assert.doesNotMatch(JSON.stringify(historyRecord({deviceId:'fixture-device',actions:[observe],result:observed()})),/private-strict-handle|ax_read_only|diagnostic_only|b64/);
});

test('strict native acknowledgments are allowlisted and executable AX references are refused',()=>{
  const ack={read_only:true,provider_opt_in_attempted:false,web_content:'not_requested',secret:'PRIVATE_ACK'};
  const raw=observed();raw.observation.ax={nodes:[{diagnostic_only:true,diagnostic_id:'d',actions:[]}],accessibility_enablement:ack};
  const clean=sanitizeStrictAxObservationResult(raw,{observeRequested:true});
  assert.deepEqual(clean.observation.ax.accessibility_enablement,{read_only:true,provider_opt_in_attempted:false,web_content:'not_requested'});
  assert.doesNotMatch(JSON.stringify(clean),/PRIVATE_ACK/);
  for(const alter of [r=>r.observation.ax.nodes[0].ref='PRIVATE_REF',r=>r.observation.ax.nodes[0].parent_ref=null,r=>r.observation.ax.nodes[0].diagnostic_only=false,r=>r.observation.ax.nodes[0].actions=['AXPress'],r=>r.observation.ax.nodes=null,r=>delete r.observation.ax.accessibility_enablement,r=>r.observation.ax.accessibility_enablement.provider_opt_in_attempted=true]) {
    const r=structuredClone(raw);alter(r);assert.throws(()=>sanitizeStrictAxObservationResult(r,{observeRequested:true}));
  }
  const b=bound();b.window_handle.discovery={accessibility_enablement:ack};
  assert.doesNotMatch(JSON.stringify(sanitizeStrictAxObservationResult(b,{bindRequested:true})),/PRIVATE_ACK/);
  const cg=observed();cg.observation.ax=null;cg.observation.ax_error='ax_windows_unavailable';
  assert.equal(sanitizeStrictAxObservationResult(cg,{observeRequested:true}).observation.ax,null);
});

test('inherited mode is bounded by connection/session/control scope and denies input',()=>{
  const scope=new StrictAxObservationScope({limit:1}),conn={pause:{epoch:'a',generation:0}};
  const state=scope.state(conn,'s');scope.accept(conn,'s',[bind],bound(),state);
  const plain={type:'observe_window',handle:observe.handle};
  assert.deepEqual(scope.prepare(conn,'s',[plain]),[observe]);
  assert.throws(()=>scope.prepare(conn,'s',[{type:'act_window',handle:observe.handle}]),{code:'unsupported_action'});
  assert.throws(()=>scope.prepare(conn,'s',[bind]),{code:'bad_request'});
  assert.throws(()=>scope.accept(conn,'s',[observe],{status:'ok',observation:{}}));
  assert.deepEqual(scope.prepare({},'s',[plain]),[plain]);
  assert.deepEqual(scope.prepare(conn,'new-session',[plain]),[plain]);
  const state2=scope.state(conn,'s');scope.accept(conn,'s',[bind],bound(),state2);
  conn.pause={epoch:'b',generation:1};assert.deepEqual(scope.prepare(conn,'s',[plain]),[plain]);
  assert.throws(()=>scope.accept(conn,'s',[bind],bound(),state2));
});

test('diagnostic-only AX cannot acquire effect-feedback provenance',()=>{
  const f=createFeedbackProvenance(),conn={pause:{generation:0,epoch:'fixture-epoch',reason:null,emergency_stop:false},state:'idle'};
  const raw=observed(),target={bundle_id:bind.bundle_id,pid:bind.pid,window_id:bind.window_id};
  raw.observation.target=target;raw.observation.capture_metadata={on_current_space:true};
  raw.observation.ax={complete:true,target,nodes:[{ref:'private-read-ref',role:'AXWindow'}]};
  assert.equal(f.context([{type:'observe_window',handle:observe.handle}],raw,f.scope(conn),0),undefined);
});

test('Hub reconnect boundary rejects strict batch before sending any mutation prefix',async()=>{
  const sent=[],ws={readyState:1,send:v=>sent.push(v),close(){},terminate(){}};
  const hub=new Hub({callTimeoutMs:100},{info(){}}),old=new DeviceConn(ws,'device');old.capabilities=capabilities;hub.register(old);
  const scope=new StrictAxObservationScope();scope.accept(old,'s',[bind],bound(),scope.state(old,'s'));
  const inherited=scope.prepare(old,'s',[{type:'click',x:1,y:1},{type:'observe_window',handle:observe.handle}]);
  assert.equal(inherited.at(-1).ax_read_only,true);
  const next=new DeviceConn(ws,'device');next.capabilities=capabilities.filter(c=>c!==capability);hub.register(next);
  const result=await hub.dispatch('device',{call_id:'c',actions:inherited});
  assert.equal(result.error,'capability_unavailable');assert.ok(result.missing_capabilities.includes(capability));assert.equal(sent.length,0);
});

test('public API/CLI reject old clients, validate inherited strict reads and discard malformed content',async()=>{
  const svc=await startService(),device=new SimDevice({baseURL:svc.deviceURL});
  const api=actions=>postJSON(svc.agentURL+'/v1/execute',{action:'computer.batch',params:{actions,screenshot_after:false}},{'X-Computer-Remote-Token':svc.token()});
  try{
    await device.pair((await cli(svc,['pair-code'])).json.code);await device.connect({capabilities:capabilities.filter(c=>c!==capability)});
    const refused=await cli(svc,['act',JSON.stringify([{type:'click',x:1,y:1},bind]),'--no-screenshot']);
    assert.equal(refused.code,2);assert.equal(device.requests.length,0);
    device.close();await device.closed;await device.connect({capabilities});
    device.respond=req=>req.actions.at(-1).type==='get_window'?bound():observed();
    const binding=await cli(svc,['act',JSON.stringify([bind]),'--no-screenshot']);assert.equal(binding.code,0,binding.stdout+binding.stderr);
    assert.ok(device.requests.at(-1).required_capabilities.includes(capability));assert.deepEqual(device.requests.at(-1).actions,[bind]);
    const inherited={type:'observe_window',handle:observe.handle};
    const reading=await cli(svc,['act',JSON.stringify([inherited]),'--no-screenshot']);assert.equal(reading.code,0,reading.stdout+reading.stderr);
    assert.deepEqual(device.requests.at(-1).actions,[observe]);assert.equal(reading.json.observation.observation_id,null);
    assert.deepEqual(fs.readFileSync(reading.json.observation.screenshot.path),SIM_PNG);
    const before=device.requests.length;
    const denied=await api([{type:'act_window',handle:observe.handle,observation_id:'unused',action:{type:'click',x:0,y:0}}]);
    assert.equal(denied.json.status_code,400);assert.equal(denied.json.body.error.code,'unsupported_action');assert.equal(denied.json.body.task_continuation.current_resource_mutation_allowed,false);assert.equal(device.requests.length,before);
    device.respond=()=>{const r=observed();delete r.observation.ax_read_only;r.observation.secret='PRIVATE_SCENE';return r;};
    const malformed=await api([inherited]);assert.equal(malformed.json.body.status,'error');assert.equal(malformed.json.body.error.code,'bad_request');
    assert.equal(malformed.json.body.observation,undefined);assert.doesNotMatch(JSON.stringify(malformed.json),/PRIVATE_|private-strict-handle|b64/);
    device.respond=req=>{device.send('session.event',{event:'kill_switch',session_id:req.session_id});return bound();};
    const late=await api([bind]);assert.equal(late.json.body.error.code,'bad_request');assert.equal(late.json.body.window_handle,undefined,'ended-session reply cannot restore strict handle scope');
  }finally{device.close();await svc.stop();}
});
