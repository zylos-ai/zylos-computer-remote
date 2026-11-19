import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeWindowAction, requiredWindowCapabilities } from '../src/lib/window-actions.js';
import { interpretExecute } from '../src/lib/actions.js';
import { startService, cli, SimDevice, SIM_PNG, postJSON } from './helpers.js';
import { Hub, DeviceConn } from '../src/lib/hub.js';
const selected={type:'observe_window',handle:'h',capture_backend:'screencapturekit'};
const capabilities=['background_preferred_policy_v1','window_observation_v1','exact_window_capture_backend_v1'];
function proof(backend='screencapturekit') {
  return {backend,requested_backend:backend,selection_mode:'explicit',on_current_space:true,
    coordinate_frame_proof:backend==='screencapturekit'?'same_sample_complete_full_content_rect_unit_content_scale':'exact_window_cli_without_shadow',
    space_membership_source:'windowserver_per_window_display_space',attempts:[{backend,status:'captured',elapsed_ms:3,private_payload:'discard'}],
    freshness:{status:'not_established',content_freshness_verified:false,private_payload:'discard'},cursor_included:false,activation_requested:false,space_switch_requested:false,window_order_mutation_requested:false,opaque_white_content_detection:false,private_payload:'discard'};
}
function body(backend='screencapturekit') {
  const p=proof(backend);return {status:'ok',executed:1,observation:{capture_metadata:p,screenshot:{b64:SIM_PNG.toString('base64'),width:2,height:1,scale:1,capture_metadata:p},visual_actionable:true,observation_id:'new'}};
}
test('explicit backend schema is finite and requires new capability only when selected',()=>{
  for(const backend of ['screencapture_cli','screencapturekit']) {
    const a={...selected,capture_backend:backend};assert.deepEqual(normalizeWindowAction(a),a);assert.ok(requiredWindowCapabilities([a]).includes('exact_window_capture_backend_v1'));
  }
  assert.deepEqual(normalizeWindowAction({type:'observe_window',handle:'h'}),{type:'observe_window',handle:'h'});
  for(const capture_backend of [null,'auto','skylight_backing_store',{},42]) assert.throws(()=>normalizeWindowAction({...selected,capture_backend}));
});
test('CLI validates both routing proofs and strips arbitrary metadata before saving any image',()=>{
  let saves=0;const save=()=>{saves++;return '/private/fixture.png';};
  const out=interpretExecute({status_code:200,body:body()},{captureBackend:'screencapturekit',save});
  assert.equal(saves,1);assert.equal(JSON.stringify(out.observation).includes('private_payload'),false);
  assert.deepEqual(out.observation.capture_metadata,out.observation.screenshot.capture_metadata);
  for(const alter of [b=>{b.observation.capture_metadata={private_payload:'arbitrary'};},b=>{b.observation.screenshot.capture_metadata=proof('screencapture_cli');},b=>{b.observation.capture_metadata.attempts[0].backend='screencapture_cli';},b=>{delete b.observation.capture_metadata;},b=>{delete b.observation.screenshot.capture_metadata;}]) {
    const b=structuredClone(body());alter(b);assert.throws(()=>interpretExecute({status_code:200,body:b},{captureBackend:'screencapturekit',save}));
  }
  assert.equal(saves,1,'no invalid response saves a partial raster');
  assert.throws(()=>interpretExecute({status_code:200,body:body('screencapture_cli')},{captureBackend:'screencapturekit',save}));
  assert.throws(()=>interpretExecute({status_code:200,body:body()},{save}),'unsolicited explicit result cannot represent default automatic request');assert.equal(saves,1);
});
test('explicit no-raster refusal never preserves raw canonical metadata or arbitrary failure payload',()=>{
  let saves=0;const save=()=>{saves++;};
  const b={status:'ok',observation:{screenshot:null,capture_metadata:null,screenshot_error:{code:'capture_failed',capture_selection:{backend:'screencapturekit',requested_backend:'screencapturekit',selection_mode:'explicit',attempts:[{backend:'screencapturekit',status:'failed',code:'capture_failed',elapsed_ms:1,private_payload:'discard'}],private_payload:'discard'}}}};
  const out=interpretExecute({status_code:200,body:b},{captureBackend:'screencapturekit',save});
  assert.equal(out.observation.capture_metadata,null);assert.equal(JSON.stringify(out).includes('private_payload'),false);
  const raw=structuredClone(b);raw.observation.capture_metadata={private_payload:'discard'};assert.throws(()=>interpretExecute({status_code:200,body:raw},{captureBackend:'screencapturekit',save}));
  const covert=structuredClone(b);covert.observation.screenshot_error.capture_selection.attempts[0].code='private_payload';assert.throws(()=>interpretExecute({status_code:200,body:covert},{captureBackend:'screencapturekit',save}));assert.equal(saves,0);
});
test('live Hub rechecks explicit backend capability after connection replacement',async()=>{
  const sent=[],ws={readyState:1,send:v=>sent.push(v),close(){},terminate(){}};
  const hub=new Hub({callTimeoutMs:100},{info(){}}),old=new DeviceConn(ws,'device');old.capabilities=capabilities;hub.register(old);
  const next=new DeviceConn(ws,'device');next.capabilities=['window_observation_v1'];hub.register(next);
  const r=await hub.dispatch('device',{call_id:'c',actions:[selected]});assert.equal(r.error,'capability_unavailable');assert.ok(r.missing_capabilities.includes('exact_window_capture_backend_v1'));assert.equal(sent.length,0);
});
test('real service and CLI preserve finite selection/metadata and refuse old clients before a batch prefix',async()=>{
  const svc=await startService(),device=new SimDevice({baseURL:svc.deviceURL});
  try {
    await device.pair((await cli(svc,['pair-code'])).json.code);await device.connect({capabilities:['background_preferred_policy_v1','window_observation_v1']});
    const refused=await cli(svc,['act',JSON.stringify([{type:'click',x:1,y:1},selected]),'--no-screenshot']);assert.equal(refused.code,2);assert.equal(device.requests.length,0);
    device.close();await device.closed;await device.connect({capabilities});device.respond=()=>body();
    const accepted=await cli(svc,['act',JSON.stringify([selected]),'--no-screenshot']);assert.equal(accepted.code,0,accepted.stdout+accepted.stderr);
    assert.deepEqual(device.requests.at(-1).actions,[selected]);assert.ok(device.requests.at(-1).required_capabilities.includes('exact_window_capture_backend_v1'));
    assert.equal(accepted.json.observation.capture_metadata.requested_backend,'screencapturekit');assert.deepEqual(accepted.json.observation.capture_metadata,accepted.json.observation.screenshot.capture_metadata);
    assert.deepEqual(fs.readFileSync(accepted.json.observation.screenshot.path),SIM_PNG);assert.equal(JSON.stringify(accepted.json).includes('private_payload'),false);
    const before=device.requests.length;
    const invalid=await postJSON(svc.agentURL+'/v1/execute',{action:'computer.batch',params:{actions:[{...selected,capture_backend:'auto'}],screenshot_after:false}},{'X-Computer-Remote-Token':svc.token()});assert.equal(invalid.json.status_code,400);assert.equal(device.requests.length,before);
    device.respond=()=>body('screencapture_cli');const mismatch=await cli(svc,['act',JSON.stringify([selected]),'--no-screenshot']);assert.equal(mismatch.code,1);assert.equal(mismatch.json.code,'capture_failed');
    device.respond=()=>({status:'error',executed:0,error:{code:'permission_missing',message:'Capture permission revoked',details:{capture_geometry:geometryDiagnostic(),sck_sample:sampleDiagnostic(),private_payload:'discard',capture_selection:{backend:'screencapturekit',requested_backend:'screencapturekit',selection_mode:'explicit',attempts:[{backend:'screencapturekit',status:'failed',code:'permission_missing',elapsed_ms:2,private_payload:'discard'}]}}}});
    const terminal=await cli(svc,['act',JSON.stringify([selected]),'--no-screenshot']);assert.equal(terminal.code,2);assert.equal(terminal.json.error.code,'permission_missing');assert.equal(terminal.json.error.details.capture_geometry.pixels.height,1000);assert.equal(terminal.json.error.details.sck_sample.status_raw,0);assert.equal(JSON.stringify(terminal.json).includes('private_'),false);
  } finally {device.close();await svc.stop();}
});

test('terminal native capture error roundtrip sanitizes top-level routing details',()=>{
  let saved=0;
  const data={status_code:403,body:{status:'error',error:{code:'permission_missing',message:'Screen Recording was revoked',private_payload:'discard',details:{private_payload:'discard',capture_selection:{backend:'screencapturekit',requested_backend:'screencapturekit',selection_mode:'explicit',private_payload:'discard',attempts:[{backend:'screencapturekit',status:'failed',code:'permission_missing',elapsed_ms:3,private_payload:'discard'}]}}}}};
  const out=interpretExecute(data,{captureBackend:'screencapturekit',save:()=>{saved++;}});
  assert.equal(out.error.code,'permission_missing');assert.equal(out.error.details.capture_selection.attempts[0].code,'permission_missing');assert.equal(JSON.stringify(out).includes('private_payload'),false);assert.equal(saved,0);
  assert.throws(()=>interpretExecute(data,{captureBackend:'screencapture_cli'}));
});

function geometryDiagnostic() {return {stage:'native_candidate',expected_frame:{x:10,y:20,width:880,height:448,private_path:'discard'},pixels:{width:1760,height:1000,scale:2,private_path:'discard'},private_message:'discard'};}
function sampleDiagnostic() {return {sample_valid:true,data_ready:true,image_buffer_present:true,sample_count:1,attachment_state:'fields_read',attachment_count:1,dictionary_count:4,known_fields:{status:'number',scale_factor:'number',content_scale:'number',content_rect:'absent',private_key:'discard'},status_raw:0,private_dictionary:'discard'};}
test('CLI preserves only bounded native geometry and known sample fields on observation and terminal errors',()=>{
  let saves=0;const save=()=>{saves++;};
  const selection={backend:'screencapturekit',requested_backend:'screencapturekit',selection_mode:'explicit',attempts:[{backend:'screencapturekit',status:'failed',code:'capture_failed',elapsed_ms:1}]};
  const b={status:'ok',observation:{capture_metadata:null,screenshot:null,screenshot_error:{code:'capture_failed',capture_geometry:geometryDiagnostic(),sck_sample:sampleDiagnostic(),capture_selection:selection}}};
  const observed=interpretExecute({status_code:200,body:b},{captureBackend:'screencapturekit',save});
  assert.equal(observed.observation.screenshot_error.capture_geometry.pixels.height,1000);
  assert.equal(observed.observation.screenshot_error.sck_sample.status_raw,0);assert.equal(JSON.stringify(observed).includes('private_'),false);
  const terminal={status_code:403,body:{status:'error',error:{code:'permission_missing',message:'capture refused',details:{capture_selection:selection,capture_geometry:geometryDiagnostic(),sck_sample:sampleDiagnostic(),private_payload:'discard'}}}};
  const out=interpretExecute(terminal,{captureBackend:'screencapturekit',save});
  assert.equal(out.error.details.capture_geometry.pixels.scale,2);assert.equal(out.error.details.sck_sample.known_fields.content_rect,'absent');assert.equal(JSON.stringify(out).includes('private_'),false);
  for(const mutate of [d=>{d.capture_geometry.pixels.scale=Infinity;},d=>{d.capture_geometry.expected_frame.x='PRIVATE_PATH';},d=>{d.sck_sample.attachment_count=1e8;},d=>{d.sck_sample.status_raw=99;}]) {
    const bad=structuredClone(terminal);mutate(bad.body.error.details);assert.throws(()=>interpretExecute(bad,{captureBackend:'screencapturekit',save}));
  }
  assert.equal(saves,0,'failure diagnostics never save a raster');
});
test('automatic fallback attempt metadata retains bounded failure diagnostics and strips native payloads',()=>{
  const b=body('screencapture_cli');
  const metadata={...proof('screencapture_cli'),requested_backend:null,selection_mode:'automatic',attempts:[{backend:'screencapturekit',status:'failed',code:'capture_failed',elapsed_ms:3,geometry:{sck_sample:sampleDiagnostic(),private_payload:'discard'}},{backend:'screencapture_cli',status:'captured',elapsed_ms:4}]};
  b.observation.capture_metadata=metadata;b.observation.screenshot.capture_metadata=metadata;
  const out=interpretExecute({status_code:200,body:b},{save:()=>'/private/fixture'});
  assert.equal(out.observation.capture_metadata.attempts[0].capture_diagnostics.sck_sample.status_raw,0);
  assert.equal(JSON.stringify(out.observation.capture_metadata).includes('private_'),false);
});
