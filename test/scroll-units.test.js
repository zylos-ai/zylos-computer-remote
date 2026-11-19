import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeAction,buildBatchParams} from '../src/lib/actions.js';
import {validateActions} from '../src/lib/agent-lane.js';
import {Hub} from '../src/lib/hub.js';
import {requiredWindowCapabilities,SCROLL_UNIT_CAPABILITY,SCROLL_TRANSPORT_CAPABILITY} from '../src/lib/window-actions.js';
const scroll=(unit,extra={})=>({type:'act_window',handle:'h',observation_id:'o',action:{type:'scroll',x:10,y:20,delta_y:1,...(unit===undefined?{}:{scroll_unit:unit}),...extra}});

test('CLI and raw gateway preserve each explicit unit and independent selected transport',()=>{
 for(const unit of [undefined,'pixel','line']) for(const route of [undefined,'private_pid','public_pid']) {
  const a=scroll(unit,route?{scroll_transport:route}:{});
  assert.equal(validateActions([a],10),'');const result=normalizeAction(a);
  assert.equal(result.action.scroll_unit,unit);assert.equal(result.action.scroll_transport,route);
  const caps=buildBatchParams({actions:[a],screenshot_after:false}).required_capabilities;
  assert.equal(caps.includes(SCROLL_UNIT_CAPABILITY),unit!==undefined);
  assert.equal(caps.includes(SCROLL_TRANSPORT_CAPABILITY),route!==undefined);
 }
});
test('unit misuse and malformed line payload refuse rather than dropping fields or converting',()=>{
 for(const type of ['scroll','background_scroll','type','click','ax_action']) {
  const a={type,scroll_unit:'line',x:10,y:20,ref:'r',action:'press'};
  assert.throws(()=>normalizeAction(a),/scroll_unit/);assert.notEqual(validateActions([a],10),'');
  assert.throws(()=>requiredWindowCapabilities([a]),/scroll_unit/);
  const nested={type,action:{type:'scroll',scroll_unit:'line'}};
  assert.throws(()=>normalizeAction(nested),/scroll_unit/);assert.notEqual(validateActions([nested],10),'');assert.throws(()=>requiredWindowCapabilities([nested]),/scroll_unit/);
 }
 for(const unit of [null,true,1,'','auto','LINE','both']) {
  const a=scroll(unit);assert.throws(()=>normalizeAction(a));assert.notEqual(validateActions([a],10),'');
 }
 for(const extra of [{delta_y:null},{delta_y:true},{delta_y:0.5},{delta_y:0},{delta_y:1e7+1},{ticks:2},{count:2},{fallback:true}]) {
  const a=scroll('line',extra);assert.throws(()=>normalizeAction(a));assert.notEqual(validateActions([a],10),'');
 }
 for(const [dx,dy] of [[-2,3],[0,1],[2,0],[1e7,-1e7]]) {
  const a=normalizeAction(scroll('line',{delta_x:dx,delta_y:dy}));assert.equal(a.action.delta_x,dx);assert.equal(a.action.delta_y,dy);
 }
});
test('hub blocks explicit line or pixel on missing and lost capability before socket dispatch',async()=>{
 for(const unit of ['pixel','line']) {
  const a=scroll(unit),base=requiredWindowCapabilities([a]).filter(c=>c!==SCROLL_UNIT_CAPABILITY);
  const hub=new Hub({callTimeoutMs:1000},()=>{});let sends=0;
  const conn={closed:false,capabilities:[...base,'background_preferred_policy_v1'],pending:new Map(),send(_t,req){sends++;queueMicrotask(()=>conn.pending.get(req.call_id)({result:{status:'ok',executed:1,action_results:[{execution:{delivery_state:'sent',cleanup:{completed:true}}}]}}));return true;}};
  hub.conns.set('dev',conn);const req={call_id:'unit',session_id:'s',actions:[a],interaction_policy:'background_preferred'};
  for(const type of ['scroll','background_scroll']) {assert.throws(()=>hub.dispatch('dev',{...req,actions:[{type,action:{type:'scroll',scroll_unit:'line'}}]}),/only on a bound/);assert.equal(sends,0);}
  let r=await hub.dispatch('dev',req);assert.equal(r.error,'capability_unavailable');assert.equal(r.dispatch_state,'not_sent');assert.deepEqual(r.missing_capabilities,[SCROLL_UNIT_CAPABILITY]);assert.equal(sends,0);
  conn.capabilities.push(SCROLL_UNIT_CAPABILITY);r=await hub.dispatch('dev',req);assert.equal(r.result.executed,1);assert.equal(sends,1);
  conn.capabilities=conn.capabilities.filter(c=>c!==SCROLL_UNIT_CAPABILITY);r=await hub.dispatch('dev',{...req,call_id:'lost'});assert.equal(r.error,'capability_unavailable');assert.equal(sends,1);
 }
});
