// Shared content-free evidence contract; byte-identical on desktop and gateway.
// Sampled AX-window/process agreement never grants input or restoration authority.
export const FOREGROUND_OWNER_CAPABILITY = 'foreground_owner_snapshot_v1';
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = () => { throw Object.assign(new Error('Malformed read-only foreground owner evidence'), {code:'invalid_foreground_owner'}); };
function exact(v, names) {
  if (!object(v) || Object.keys(v).length !== names.length || names.some(k => !Object.hasOwn(v,k))) bad();
}
const pid = v => Number.isSafeInteger(v) && v > 0 && v <= 2147483647;
function identity(v, fields) {
  exact(v, fields);
  if (typeof v.bundle_id !== 'string' || v.bundle_id.length > 255
    || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/.test(v.bundle_id) || !pid(v.pid)
    || typeof v.process_start_identity !== 'string'
    || !/^macos-proc-v1:[0-9]{1,20}:[0-9]{1,6}$/.test(v.process_start_identity)) bad();
}
export function foregroundIdentity(v) {
  identity(v,['bundle_id','pid','process_start_identity']);
  return {bundle_id:v.bundle_id,pid:v.pid,process_start_identity:v.process_start_identity};
}
const REASONS = Object.freeze({
  sampled_agreement:['none'], changed:['front_changed','birth_changed','focused_window_changed'],
  unavailable:['ax_unavailable','cg_unavailable','key_holder_unavailable','key_holder_mismatch','identity_unavailable'],
  budget_expired:['budget_expired'], grant_required:['grant_required'], protected:['protected'],
});
export function foregroundOwnerRefusal(status,reason) {
  return foregroundOwner({schema_version:1,read_only:true,input_authority:false,status,reason,
    assurance:'sampled_non_atomic',exact_key_window_verified:false,keyboard_receiver_verified:false,
    continuity_verified:false,owner:null});
}
export function foregroundOwner(v) {
  exact(v,['schema_version','read_only','input_authority','status','reason','assurance',
    'exact_key_window_verified','keyboard_receiver_verified','continuity_verified','owner']);
  if (v.schema_version !== 1 || v.read_only !== true || v.input_authority !== false
    || v.assurance !== 'sampled_non_atomic' || v.exact_key_window_verified !== false
    || v.keyboard_receiver_verified !== false || v.continuity_verified !== false
    || !Object.hasOwn(REASONS,v.status) || !REASONS[v.status].includes(v.reason)) bad();
  let owner=null;
  if (v.status === 'sampled_agreement') {
    const o=v.owner;
    identity(o,['bundle_id','pid','process_start_identity','ax_focused_window_id','native_key_holder_pid']);
    if (!Number.isSafeInteger(o.ax_focused_window_id) || o.ax_focused_window_id <= 0
      || o.ax_focused_window_id > 4294967295 || o.native_key_holder_pid !== o.pid) bad();
    owner={bundle_id:o.bundle_id,pid:o.pid,process_start_identity:o.process_start_identity,
      ax_focused_window_id:o.ax_focused_window_id,native_key_holder_pid:o.native_key_holder_pid};
  } else if (v.owner !== null) bad();
  return {schema_version:1,read_only:true,input_authority:false,status:v.status,reason:v.reason,
    assurance:'sampled_non_atomic',exact_key_window_verified:false,keyboard_receiver_verified:false,
    continuity_verified:false,owner};
}
