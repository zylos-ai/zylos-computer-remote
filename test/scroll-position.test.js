import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeAction,buildBatchParams} from '../src/lib/actions.js';
import {validateActions} from '../src/lib/agent-lane.js';
import {Hub} from '../src/lib/hub.js';
import {requiredWindowCapabilities,SCROLL_POSITION_CAPABILITY} from '../src/lib/window-actions.js';
const a=(extra={})=>({type:'act_window',handle:'fresh',observation_id:'fresh',action:{type:'set_scroll_position',ref:'area',axis:'vertical',position:0.5,...extra}});

test('both gateway paths preserve exact normalized position intent',()=>{
 for(const axis of ['horizontal','vertical']) for(const position of [0,0.5,1]) {
  const action=a({axis,position});assert.equal(validateActions([action],10),'');assert.deepEqual(normalizeAction(action),action);
  assert.ok(buildBatchParams({actions:[action],screenshot_after:false}).required_capabilities.includes(SCROLL_POSITION_CAPABILITY));
 }
 for(const extra of [{position:null},{position:true},{position:'0.5'},{position:-1},{position:2},{axis:'auto'},{x:10},{scroll_unit:'line'},{count:2},{fallback:true}]){
  assert.throws(()=>normalizeAction(a(extra)));assert.notEqual(validateActions([a(extra)],10),'');
 }
});
test('legacy position intent never degrades to press or silently drops numeric fields',()=>{
 for(const action of [{type:'set_scroll_position'},{type:'ax_action',ref:'area',action:'set_scroll_position'},{type:'ax_action',ref:'area',name:'set_scroll_position'},{type:'ax_action',ref:'area',ax_action:'set_scroll_position'},{type:'ax_action',action:'press',ref:'area',axis:'vertical',position:0.5},{type:'screenshot',action:{type:'set_scroll_position',ref:'area',axis:'vertical',position:0.5}}]){
  assert.throws(()=>normalizeAction(action));assert.notEqual(validateActions([action],10),'');assert.throws(()=>requiredWindowCapabilities([action]));
 }
});
test('Hub refuses missing and lost position capability before socket dispatch',async()=>{
 const action=a(),required=requiredWindowCapabilities([action]);let sends=0;const hub=new Hub({callTimeoutMs:1000},()=>{});
 const conn={closed:false,capabilities:required.filter(v=>v!==SCROLL_POSITION_CAPABILITY).concat('background_preferred_policy_v1'),pending:new Map(),send(_t,req){sends++;queueMicrotask(()=>conn.pending.get(req.call_id)({result:{status:'ok',executed:1,action_results:[{execution:{delivery_state:'sent',cleanup:{completed:true}}}]}}));return true;}};
 hub.conns.set('dev',conn);const req={call_id:'position',session_id:'s',actions:[action],interaction_policy:'background_preferred'};
 let r=await hub.dispatch('dev',req);assert.equal(r.dispatch_state,'not_sent');assert.equal(sends,0);assert.deepEqual(r.missing_capabilities,[SCROLL_POSITION_CAPABILITY]);
 conn.capabilities.push(SCROLL_POSITION_CAPABILITY);r=await hub.dispatch('dev',req);assert.equal(r.result.executed,1);assert.equal(sends,1);
 conn.capabilities=conn.capabilities.filter(v=>v!==SCROLL_POSITION_CAPABILITY);r=await hub.dispatch('dev',{...req,call_id:'lost'});assert.equal(r.dispatch_state,'not_sent');assert.equal(sends,1);
});
