import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import path from 'node:path';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {startService,cli,sleep} from './helpers.js';

const peerRoot=process.env.COMPUTER_REMOTE_DESKTOP_PEER_ROOT;
const capability='foreground_owner_snapshot_v1';
const identity=()=>({bundle_id:'owned.foreground.fixture',pid:123,process_start_identity:'macos-proc-v1:123456:789'});
const sample=()=>({schema_version:1,read_only:true,input_authority:false,status:'sampled_agreement',reason:'none',
 assurance:'sampled_non_atomic',exact_key_window_verified:false,keyboard_receiver_verified:false,continuity_verified:false,
 owner:{...identity(),ax_focused_window_id:456,native_key_holder_pid:123}});

test('isolated actual Controller foreground owner evidence traverses gateway and CLI without screen, content or native input',
 {skip:!peerRoot?'Set COMPUTER_REMOTE_DESKTOP_PEER_ROOT to intended desktop checkout':false},async()=>{
  for(const [desktop,gateway] of [['src/core/foreground-owner-contract.js','../src/lib/foreground-owner-contract.js'],
   ['src/core/window-action-contract.js','../src/lib/window-actions.js']]) {
   assert.ok(fs.readFileSync(path.join(peerRoot,desktop)).equals(fs.readFileSync(new URL(gateway,import.meta.url))),
    'shared foreground schema and action contracts must be byte equal');
  }
  const load=relative=>import(pathToFileURL(path.join(peerRoot,relative)).href);
  const [{AppController},{pair,memoryStore}]=await Promise.all([load('src/core/controller.js'),load('src/core/identity.js')]);
  const svc=await startService();let controller;
  const calls=[],helper=new EventEmitter();helper.info={capabilities:[capability]};let variant='valid';
  helper.request=async(method,params={})=>{
   calls.push({method,params:structuredClone(params)});
   if(method==='watch_user_input')return {available:true,tap_location:'session'};
   if(method==='apps')return {frontmost:identity().bundle_id,apps:[{...identity(),active:true}]};
   if(method==='foreground_owner_identity'){
    assert.deepEqual(Object.keys(params),['budget_ms']);
    assert.ok(Number.isInteger(params.budget_ms)&&params.budget_ms>0&&params.budget_ms<=1000);
    if(variant==='cap_loss')helper.info.capabilities=[];
    return identity();
   }
   if(method==='foreground_owner_snapshot'){
    assert.deepEqual({...params,budget_ms:0},{...identity(),budget_ms:0});
    assert.ok(Number.isInteger(params.budget_ms)&&params.budget_ms>0&&params.budget_ms<=1000);
    if(variant==='malformed')return {...sample(),private_text:'PRIVATE_FOREGROUND_METADATA'};
    if(variant==='scope_aba'){
     // In-memory fake authority race only: no persisted grant store writes or
     // UI/native authorization calls. Final grant is equal but revision differs.
     const before=controller.authorization.revision;
     delete controller.policy.grants[identity().bundle_id];controller.authorizationChanged('fake_test_revoked');
     controller.policy.grants[identity().bundle_id]='always';controller.authorizationChanged('fake_test_regranted');
     assert.ok(controller.authorization.revision>=before+2);
     assert.equal(controller.policy.decision(identity().bundle_id,controller.executor.currentSession),'allowed');
    }
    return sample();
   }
   assert.fail('No content or mutation helper operation expected: '+method);
  };
  const until=async predicate=>{for(let i=0;i<200;i++){if(await predicate())return;await sleep(10);}assert.fail('isolated owner peer readiness');};
  try {
   const id=await pair({server:svc.deviceURL,code:(await cli(svc,['pair-code'])).json.code,deviceName:'Owned foreground fixture',clientVersion:'0.1.9'});
   controller=new AppController({helper,identityStore:memoryStore(id.toJSON()),grantStore:{load:()=>({[identity().bundle_id]:'always'}),save:()=>assert.fail('no grant writes')},
    auditDir:path.join(svc.dir,'audit'),clientVersion:'0.1.9',approvalMode:'automatic',settleMs:0,
    ui:{ask:()=>assert.fail('no authorization prompt'),confirm:()=>assert.fail('no confirm'),appName:v=>v}});
   controller.permissions={screen:false,accessibility:true,input_monitoring:false};controller.authorizationChanged('fake_test_permissions');
   controller.connect();await until(()=>controller.conn==='online');await until(async()=>(await cli(svc,['devices'])).json.devices[0].state==='idle');
   assert.ok(controller.wireCapabilities.includes(capability));assert.equal(controller.wirePermissions.screen,false);
   const act=()=>cli(svc,['act',JSON.stringify([{type:'get_foreground_owner'}]),'--device',id.deviceID,'--no-screenshot']);
   const initial=calls.length,observed=await act();
   assert.equal(observed.code,0,JSON.stringify(observed.json));assert.deepEqual(observed.json.foreground_owner,sample());
   assert.equal(observed.json.screenshot,undefined);assert.equal(observed.json.frontmost_app,undefined);
   assert.equal(observed.json.foreground_context,undefined);assert.equal(observed.json.observation,undefined);
   assert.deepEqual(calls.slice(initial).map(c=>c.method),['foreground_owner_identity','foreground_owner_snapshot']);

   variant='malformed';const corrupt=await act();assert.equal(corrupt.code,2,JSON.stringify(corrupt.json));
   assert.equal(corrupt.json.error.code,'invalid_foreground_owner');assert.equal(corrupt.json.foreground_owner,undefined);
   assert.doesNotMatch(JSON.stringify(corrupt.json),/PRIVATE_FOREGROUND_METADATA/);

   variant='scope_aba';const aba=await act();assert.equal(aba.code,2,JSON.stringify(aba.json));
   assert.equal(aba.json.error.code,'stale_target');assert.equal(aba.json.foreground_owner,undefined);
   assert.equal(controller.policy.decision(identity().bundle_id,controller.executor.currentSession),'allowed');

   variant='cap_loss';const before=calls.filter(c=>c.method==='foreground_owner_snapshot').length;
   const lost=await act();assert.equal(lost.code,2,JSON.stringify(lost.json));
   assert.equal(lost.json.error.code,'unsupported_capability');assert.equal(lost.json.foreground_owner,undefined);
   assert.equal(calls.filter(c=>c.method==='foreground_owner_snapshot').length,before);
   assert.ok(calls.every(c=>['apps','watch_user_input','foreground_owner_identity','foreground_owner_snapshot'].includes(c.method)));
   assert.equal(fs.existsSync(svc.shotDir)&&fs.readdirSync(svc.shotDir).length>0,false,'no image persisted');
   assert.doesNotMatch(svc.logs(),/PRIVATE_FOREGROUND_METADATA/);
  } finally {controller?.gateway?.stop();await svc.stop();}
 });
