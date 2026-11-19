import test from 'node:test';
import assert from 'node:assert/strict';
import { actParams } from '../scripts/computer.js';
import { normalizeWindowAction, requiredWindowCapabilities } from '../src/lib/window-actions.js';
import { Hub,DeviceConn } from '../src/lib/hub.js';
import { historyRecord } from '../src/lib/history.js';
import { resultDiagnostic } from '../src/lib/diagnostics.js';
import { startService,cli,postJSON,SimDevice } from './helpers.js';
const base=['app_window_handles_v1','window_observation_v1','window_actions_v1','background_preferred_policy_v1'];
const action={type:'act_window',handle:'fictional-bound-window',observation_id:'fresh-fictional-observation',action:{type:'paste',text:'fictional 中文\nwhole text',delivery_mode:'foreground'}};
test('explicit paste preserves semantics and strict policy refuses before any network call',()=>{
 assert.deepEqual(normalizeWindowAction(action),action);
 assert.ok(requiredWindowCapabilities([action]).includes('foreground_window_paste_v1'));
 assert.ok(!requiredWindowCapabilities([action]).includes('background_window_paste_plain_text'));
 const background=structuredClone(action);delete background.action.delivery_mode;
 assert.ok(requiredWindowCapabilities([background]).includes('background_window_paste_plain_text'));
 assert.throws(()=>actParams(JSON.stringify({actions:[action],interaction_policy:'background_only'}),{}),e=>e.code==='invalid_interaction_policy');
 assert.throws(()=>normalizeWindowAction({...action,action:{...action.action,delivery_mode:'fallback'}}));
});
test('old peers receive no prefix of foreground paste; qualified current peer receives exact request once',async()=>{
 const svc=await startService();const dev=new SimDevice({baseURL:svc.deviceURL});
 const execute=params=>postJSON(`${svc.agentURL}/v1/execute`,{device:dev.deviceId,action:'computer.batch',params},{'X-Computer-Remote-Token':svc.token()});
 try{
  await dev.pair((await cli(svc,['pair-code'])).json.code);await dev.connect({capabilities:base});
  const refused=await execute({actions:[{type:'list_apps'},action]});
  assert.equal(refused.json.status_code,426);assert.ok(refused.json.body.error.missing_capabilities.includes('foreground_window_paste_v1'));assert.equal(dev.requests.length,0);
  const strict=await execute({actions:[action],interaction_policy:'background_only'});assert.equal(strict.json.status_code,400);assert.equal(dev.requests.length,0);
  dev.close();await dev.closed;await dev.connect({capabilities:[...base,'foreground_window_paste_v1']});
  const sent=await execute({actions:[action]});assert.equal(sent.json.status_code,200);assert.equal(dev.requests.length,1);assert.deepEqual(dev.requests[0].actions,[action]);assert.ok(dev.requests[0].required_capabilities.includes('foreground_window_paste_v1'));
 }finally{dev.close();await svc.stop();}
});
test('capability loss at replacement connection refuses foreground paste without dispatch',async()=>{
 const hub=new Hub({callTimeoutMs:20},{info(){}});let sends=0;
 const ws={readyState:1,send(){sends++;},close(){},terminate(){}};
 const first=new DeviceConn(ws,'fictional');first.capabilities=[...base,'foreground_window_paste_v1'];hub.register(first);
 const replacement=new DeviceConn(ws,'fictional');replacement.capabilities=base;hub.register(replacement);
 const r=await hub.dispatch('fictional',{call_id:'fictional-call',actions:[action],interaction_policy:'background_preferred',required_capabilities:requiredWindowCapabilities([action])});
 assert.equal(r.error,'capability_unavailable');assert.equal(r.dispatch_state,'not_sent');assert.equal(sends,0);
});
test('safe receipts retain foreground paste route/mode without clipboard payload or success inference',()=>{
 const result={status:'ok',executed:1,action_results:[{type:'act_window',mechanism:'CGEventKey:foreground_paste',route:'foreground',delivery_state:'sent',clipboard:{raw:'PRIVATE'},execution:{delivery_state:'sent',cleanup:{completed:true}}}]};
 const record=historyRecord({deviceId:'00000000-0000-4000-8000-000000000001',actions:[action],result,app:'test.fixture',policy:'background_preferred'});
 assert.equal(record.actions[0].delivery_mode,'foreground');assert.equal(record.receipts[0].mechanism,'CGEventKey:foreground_paste');assert.equal(record.effect_verified,false);
 assert.equal(resultDiagnostic(result).receipts[0].route,'foreground');assert.doesNotMatch(JSON.stringify(record),/PRIVATE|whole text|fictional-bound-window|fresh-fictional-observation/);
});
