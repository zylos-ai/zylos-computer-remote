// Shared fixed diagnostic schema. Keep byte-identical in desktop and gateway.
// A successful diagnostic is a read-only sample, never input admission.
export const KEYBOARD_DIAGNOSTICS_CAPABILITY = 'exact_window_keyboard_diagnostics_v1';
export const DIAGNOSTIC_CHECKS = Object.freeze(['other','native_flags','attached_parent','sheet_cg_visibility','sheet_cg_inventory','sheet_membership','bound_observation','proof_basis_changed','typed_relation','typed_role','read_budget','secure_ancestry','receiver_owner','receiver_root','receiver_depth','receiver_cycle','focused_window','focused_receiver','focused_pair_changed','process_identity','application','attached_relation']);
export const DIAGNOSTIC_CODES = Object.freeze(['other','minimized_or_hidden_window','background_focus_unverified','secure_field','observation_timeout','cancelled','stale_target','app_not_found','window_not_found','identity_unavailable','permission_missing']);
export const DIAGNOSTIC_ATTRIBUTES = Object.freeze(['AXMinimized','AXHidden','AXFocusedWindow','AXFocusedUIElement','AXParent','AXRole','AXSubrole','AXWindow']);
export const DIAGNOSTIC_NATIVE_STATUSES = Object.freeze(['known','unsupported','no_value','native_error','unexpected_value_on_error','success_null','wrong_type','budget_expired','expired','unavailable','missing','bundle_changed','invalid_length']);
const bad = () => { throw Object.assign(new Error('Malformed read-only keyboard diagnostics'), {code:'invalid_keyboard_diagnostics'}); };
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, keys) => { if (!object(v) || Object.keys(v).length !== keys.length || keys.some(k => !Object.hasOwn(v,k))) bad(); };
const finiteEnum = (v, values, nullable=false) => { if (nullable && v === null) return null; if (!values.includes(v)) bad(); return v; };
function check(v) {
  exact(v,['status','basis','check','code','attribute','native_status','ax_error']);
  const out = {status:finiteEnum(v.status,['verified','unproved','not_checked']),basis:finiteEnum(v.basis,['native_flags','attached_sheet_parent_and_exact_cg'],true),check:finiteEnum(v.check,DIAGNOSTIC_CHECKS,true),code:finiteEnum(v.code,DIAGNOSTIC_CODES,true),attribute:finiteEnum(v.attribute,DIAGNOSTIC_ATTRIBUTES,true),native_status:finiteEnum(v.native_status,DIAGNOSTIC_NATIVE_STATUSES,true),ax_error:v.ax_error};
  if (out.ax_error !== null && (!Number.isInteger(out.ax_error) || out.ax_error < -25299 || out.ax_error > -25200)) bad();
  if (out.status !== 'unproved' && [out.check,out.code,out.attribute,out.native_status,out.ax_error].some(x=>x!==null)) bad();
  if (out.status !== 'verified' && out.basis !== null) bad();
  return out;
}
export function keyboardDiagnostics(v) {
  exact(v,['schema_version','read_only','input_authority','status','identity_stable','visibility','focus']);
  if (v.schema_version !== 1 || v.read_only !== true || v.input_authority !== false || typeof v.identity_stable !== 'boolean') bad();
  const status = finiteEnum(v.status,['observed','unavailable','budget_expired','identity_changed']);
  if ((status === 'observed' && !v.identity_stable) || (status === 'identity_changed' && v.identity_stable)) bad();
  const visibility = check(v.visibility), focus = check(v.focus);
  if (focus.basis !== null) bad();
  if (status !== 'observed' && (v.identity_stable || visibility.status !== 'not_checked' || focus.status !== 'not_checked')) bad();
  return {schema_version:1,read_only:true,input_authority:false,status,identity_stable:v.identity_stable,visibility,focus};
}
