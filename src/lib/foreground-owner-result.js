import {foregroundOwner} from './foreground-owner-contract.js';
import {keyboardDiagnosticFailure} from './keyboard-diagnostics-result.js';
import {resultDiagnostic,safeTaskContinuation,safePhaseTiming,safeNativeOutcomes,safeId,safeClientTiming} from './diagnostics.js';
const bad=()=>{throw Object.assign(new Error('Malformed read-only foreground owner evidence'),{code:'invalid_foreground_owner'});};
export function foregroundOwnerFailure(raw) {
  // Preserve bounded genuine input/cleanup facts if an unexpected owner payload
  // arrives on an unrelated mutation; never invent a zero-delivery receipt.
  return {...keyboardDiagnosticFailure(raw),error:{code:'invalid_foreground_owner',message:'Malformed read-only foreground owner evidence'}};
}
export function sanitizeForegroundOwnerResult(raw,requested=false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {if(requested)bad();return raw;}
  if (!requested) {if(Object.hasOwn(raw,'foreground_owner'))bad();return raw;}
  if (['screenshot','observation','app_handle','window_handle','apps','windows','elements','ax_snapshot','post_ax_snapshot','action_results','foreground_context','frontmost_app'].some(k=>Object.hasOwn(raw,k))) bad();
  const status=raw.status;
  if(!['ok','error','paused','blocked_by_policy','denied_by_user','needs_app_grant'].includes(status))bad();
  if(!Number.isSafeInteger(raw.executed)||raw.executed<0||raw.executed>1)bad();
  const present=Object.hasOwn(raw,'foreground_owner');
  if(status==='ok'&&!present)bad();
  const sample=present?foregroundOwner(raw.foreground_owner):null;
  if(status!=='ok'&&present)bad();
  if(status==='ok'&&raw.executed!==1)bad();
  // Rebuild the envelope before API/history/CLI publication. Arbitrary top-level
  // strings and nested error payloads cannot accompany this content-free read.
  const facts=keyboardDiagnosticFailure(raw);
  delete facts.error;
  const out={...facts,status,executed:raw.executed};
  for(const key of ['call_id','session_id'])if(safeId(raw[key]))out[key]=safeId(raw[key]);
  if(raw.history&&typeof raw.history.persisted==='boolean')out.history={
    ...(safeId(raw.history.history_id)?{history_id:safeId(raw.history.history_id)}:{}),
    persisted:raw.history.persisted,reference_only:true,automatic_replay_allowed:false};
  if(sample)out.foreground_owner=sample;
  if(status!=='ok')out.error={code:resultDiagnostic(raw).error_code||'internal',message:'Foreground owner evidence unavailable'};
  if(raw.phase_timing_ms)out.phase_timing_ms=safePhaseTiming(raw.phase_timing_ms);
  const clientTiming = safeClientTiming(raw.diagnostics?.client_timing);
  if(clientTiming)out.diagnostics={client_timing:clientTiming};
  if(raw.task_continuation)out.task_continuation=safeTaskContinuation(raw.task_continuation);
  if(raw.native_outcomes)out.native_outcomes=safeNativeOutcomes(raw.native_outcomes,{includeBundle:true});
  if(raw.client_state&&typeof raw.client_state.paused==='boolean'&&typeof raw.client_state.stopped==='boolean')
    out.client_state={paused:raw.client_state.paused,stopped:raw.client_state.stopped};
  if(Array.isArray(raw.capabilities))out.capabilities=raw.capabilities.filter(v=>typeof v==='string'&&/^[a-z][a-z0-9_]{0,127}$/.test(v)).slice(0,128);
  return out;
}
