import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CAPTURE_ONLY_CAPABILITY as capability } from '../src/lib/window-actions.js';
import { CaptureOnlyScope } from '../src/lib/capture-only.js';
import { interpretExecute } from '../src/lib/actions.js';
import { startService, cli, SimDevice, SIM_PNG, postJSON } from './helpers.js';
const bind={type:'get_window',bundle_id:'org.openmax.fixture',pid:123,window_id:456,capture_only:true};
const observe={type:'observe_window',handle:'private-capture-handle',capture_only:true};
const flags={capture_only:true,diagnostic_only:true,input_authority:false};
const continuation={current_resource_mutation_allowed:false,automatic_replay_allowed:false,foreground_escalation:'forbidden'};
const capabilities=['background_preferred_policy_v1','app_window_handles_v1','window_observation_v1','strict_ax_observation_v1',capability];
const bound=()=>({status:'ok',executed:1,window_handle:{handle:observe.handle,...flags},task_continuation:{...continuation}});
const observed=()=>({status:'ok',executed:1,observation:{handle:observe.handle,...flags,observation_id:null,visual_actionable:false,ax:null,screenshot:{b64:SIM_PNG.toString('base64'),width:2,height:1,scale:1}},task_continuation:{...continuation}});


test('capture-only result validates mode and prevents raster writes for malformed replies',()=>{
  let saves=0;
  const save=()=>{saves++;return '/private/test.png';};
  const options={save,captureOnly:{observeRequested:true}};
  const good=interpretExecute({status_code:200,body:observed()},options);
  assert.equal(good.observation.observation_id,null);
  assert.equal(good.observation.ax,null);
  assert.equal(saves,1);
  for(const alter of [
    r=>delete r.observation.capture_only,
    r=>r.observation.input_authority=true,
    r=>r.observation.ax={nodes:[{ref:'forbidden'}]},
    r=>r.observation.observation_id='forbidden',
    r=>r.observation.keyboard_diagnostics={},
    r=>r.observation.ax_read_only=true,
    r=>r.observation.visual_actionable=true,
    r=>r.observation.diagnostic_only=false,
    r=>r.task_continuation.current_resource_mutation_allowed=true,
    r=>delete r.task_continuation.automatic_replay_allowed,
    r=>r.task_continuation.foreground_escalation='agent_selected',
  ]) {
    const raw=observed();alter(raw);
    assert.throws(()=>interpretExecute({status_code:200,body:raw},options),{code:'bad_request'});
  }
  assert.equal(saves,1);
});

test('public API/CLI reject old clients, validate inherited capture-only reads and discard malformed content',async()=>{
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
    const crossMode = await api([{ ...inherited, ax_read_only:true }]);
    assert.equal(crossMode.json.status_code,400);
    assert.equal(device.requests.length,before);
    const strictHandle = 'strict-only-handle';
    device.respond = () => ({ ...bound(), window_handle: { handle: strictHandle, ax_read_only:true, diagnostic_only:true,input_authority:false } });
    const strict = await api([{ ...bind, capture_only:undefined, ax_read_only:true }]);
    assert.equal(strict.json.status_code,200, JSON.stringify(strict.json));
    const afterStrict = device.requests.length;
    const inverse = await api([{ type:'observe_window', handle:strictHandle, capture_only:true }]);
    assert.equal(inverse.json.status_code,400);
    assert.equal(device.requests.length,afterStrict);
    const denied=await api([{type:'act_window',handle:observe.handle,observation_id:'unused',action:{type:'click',x:0,y:0}}]);
    assert.equal(denied.json.status_code,400);assert.equal(denied.json.body.error.code,'unsupported_action');assert.equal(denied.json.body.task_continuation.current_resource_mutation_allowed,false);assert.equal(device.requests.length,afterStrict);
    device.respond=()=>{const r=observed();delete r.observation.capture_only;r.observation.secret='PRIVATE_SCENE';return r;};
    const malformed=await api([inherited]);assert.equal(malformed.json.body.status,'error');assert.equal(malformed.json.body.error.code,'bad_request');
    assert.equal(malformed.json.body.observation,undefined);assert.doesNotMatch(JSON.stringify(malformed.json),/PRIVATE_|private-capture-handle|"b64":/);
    device.respond=req=>{device.send('session.event',{event:'kill_switch',session_id:req.session_id});return bound();};
    const late=await api([bind]);assert.equal(late.json.body.error.code,'bad_request');assert.equal(late.json.body.window_handle,undefined,'ended-session reply cannot restore capture-only handle scope');
  }finally{device.close();await svc.stop();}
});

test('capture-only tracking evicts old handles without requiring a new session', () => {
  const scope = new CaptureOnlyScope({ limit: 2 });
  const connection = {};
  const session = 'same-session';
  for (const handle of ['first', 'second', 'third']) {
    const actions = scope.prepare(connection, session, [bind]);
    const result = bound();
    result.window_handle.handle = handle;
    scope.accept(connection, session, actions, result, scope.state(connection, session));
  }
  assert.deepEqual([...scope.state(connection, session).handles], ['second', 'third']);
  assert.throws(() => scope.prepare(connection, session, [{ type: 'act_window', handle: 'third' }]), { code: 'unsupported_action' });
});
