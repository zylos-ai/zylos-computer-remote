import { actionKinds, safeNativeOutcomes } from './diagnostics.js';
import { keyboardDiagnostics } from './keyboard-diagnostics.js';
const bad = () => { throw Object.assign(new Error('Malformed read-only keyboard diagnostics'), {code:'invalid_keyboard_diagnostics'}); };
// Validate before CLI image writes, API publication and feedback provenance.
// This metadata cannot create observation authority or change existing receipts.
export function sanitizeKeyboardDiagnosticResult(result, requested = false) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  if (Object.hasOwn(result, 'keyboard_diagnostics')) bad();
  const observation = result.observation;
  if (!observation || typeof observation !== 'object' || Array.isArray(observation)) {
    if (requested && result.status === 'ok') bad();
    return result;
  }
  const present = Object.hasOwn(observation, 'keyboard_diagnostics');
  if (present !== requested) bad();
  if (!present) return result;
  return {...result,observation:{...observation,keyboard_diagnostics:keyboardDiagnostics(observation.keyboard_diagnostics)}};
}

// Error publication retains only bounded requested-input receipt facts. Never
// relay a malformed response's nested observation, text, arbitrary error or image.
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const flag = v => typeof v === 'boolean' ? v : null;
const pick = (v, allowed) => allowed.includes(v) ? v : null;
function executionFacts(v) {
  if (!object(v)) return null;
  return {
    receipt_version:v.receipt_version === 1 ? 1 : null,
    delivery_state:pick(v.delivery_state,['not_sent','sent','partial','uncertain','partial_or_uncertain','unknown']),
    events_posted:count(v.events_posted),events_posted_minimum:count(v.events_posted_minimum),events_posted_known:flag(v.events_posted_known),
    ax_actions_attempted:count(v.ax_actions_attempted),focus_preparation_records:count(v.focus_preparation_records),
    cleanup:{attempted:flag(v.cleanup?.attempted),completed:flag(v.cleanup?.completed)},
    background_tail:{pending:flag(v.background_tail?.pending),state:pick(v.background_tail?.state,['awaiting_native','pending','not_pending','finished','unknown']),restoration_verified:flag(v.background_tail?.restoration_verified)},
    requires_observation:flag(v.requires_observation),automatic_replay_allowed:flag(v.automatic_replay_allowed),
  };
}
export function keyboardDiagnosticFailure(raw) {
  const entries=(Array.isArray(raw?.action_results)?raw.action_results:[]).slice(0,10);
  return {status:'error',error:{code:'invalid_keyboard_diagnostics',message:'Malformed read-only keyboard diagnostics'},
    automatic_replay_allowed:false,requires_observation:true,
    ...(raw?.task_continuation?.current_resource_mutation_allowed === false ? {task_continuation:{current_resource_mutation_allowed:false,automatic_replay_allowed:false,
      ...(raw.task_continuation.foreground_escalation === 'forbidden' ? {foreground_escalation:'forbidden'} : {})}} : {}),
    ...(count(raw?.executed) !== null ? {executed:raw.executed} : {}),
    ...(entries.length ? {action_results:entries.filter(r=>object(r?.execution)).map(r=>({type:actionKinds([r])[0].type,
      ...(typeof r.failed === 'boolean'?{failed:r.failed}:{}),execution:executionFacts(r.execution)}))} : {}),
    ...(object(raw?.execution)?{execution:executionFacts(raw.execution)}:{}),
    ...(Array.isArray(raw?.native_outcomes)?{native_outcomes:safeNativeOutcomes(raw.native_outcomes)}:{})};
}
