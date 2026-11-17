// Exact-window routing evidence only. This is not masked-scene proof or content freshness.
const backends = new Set(['screencapture_cli', 'screencapturekit', 'skylight_backing_store']);
const failureCodes = new Set(['capture_failed','capture_geometry_mismatch','cancelled','stale_target','stale_observation','identity_unavailable','permission_missing','blocked_by_policy','observation_timeout']);
const selectable = new Set(['screencapture_cli', 'screencapturekit']);
const proofs = { screencapture_cli: 'exact_window_cli_without_shadow', screencapturekit: 'same_sample_complete_full_content_rect_unit_content_scale', skylight_backing_store: 'exact_window_backing_store_uniform_frame' };
const bad = () => Object.assign(new Error('Exact-window capture backend evidence is malformed or mismatched'), { code: 'capture_failed', reason: 'capture_backend_mismatch' });
function selection(value, expectedBackend, captured) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !backends.has(value.backend) || !['automatic','explicit'].includes(value.selection_mode)
    || !Array.isArray(value.attempts) || value.attempts.length < 1 || value.attempts.length > 3) throw bad();
  const explicit = value.selection_mode === 'explicit';
  if (explicit ? !selectable.has(value.requested_backend) || value.requested_backend !== value.backend || value.attempts.length !== 1
    : value.requested_backend !== null) throw bad();
  if (expectedBackend !== undefined ? !explicit || value.requested_backend !== expectedBackend : explicit) throw bad();
  const seen = new Set();
  const attempts = value.attempts.map((attempt, index) => {
    const last = index === value.attempts.length - 1;
    if (!attempt || !backends.has(attempt.backend) || seen.has(attempt.backend)
      || attempt.status !== (captured && last ? 'captured' : 'failed')
      || !Number.isFinite(attempt.elapsed_ms) || attempt.elapsed_ms < 0 || attempt.elapsed_ms > 120000
      || last && attempt.backend !== value.backend
      || attempt.status === 'failed' && !failureCodes.has(attempt.code)) throw bad();
    seen.add(attempt.backend);
    return { backend: attempt.backend, status: attempt.status, elapsed_ms: attempt.elapsed_ms,
      ...(attempt.status === 'failed' ? { code: attempt.code, ...attemptDiagnostics(attempt) } : {}) };
  });
  return { backend: value.backend, requested_backend: value.requested_backend, selection_mode: value.selection_mode, attempts };
}
export function exactCaptureMetadata(value, expectedBackend) {
  // Preserve compatibility with older automatic helpers; explicit needs new proof.
  if (value?.selection_mode === undefined && expectedBackend === undefined) return null;
  const chosen = selection(value, expectedBackend, true);
  if (![true,false,null].includes(value.on_current_space)
    || value.coordinate_frame_proof !== proofs[value.backend]
    || value.space_membership_source !== 'windowserver_per_window_display_space'
    || !['may_be_stale','not_established'].includes(value.freshness?.status)
    || value.freshness.content_freshness_verified !== false
    || value.freshness.status !== (value.on_current_space === false ? 'may_be_stale' : 'not_established')
    || ['cursor_included','activation_requested','space_switch_requested','window_order_mutation_requested','opaque_white_content_detection'].some(key => value[key] !== false)) throw bad();
  return { ...chosen, on_current_space: value.on_current_space, coordinate_frame_proof: value.coordinate_frame_proof,
    space_membership_source: value.space_membership_source,
    freshness: { status: value.freshness.status, content_freshness_verified: false },
    cursor_included: false, activation_requested: false, space_switch_requested: false,
    window_order_mutation_requested: false, opaque_white_content_detection: false };
}
export function exactCaptureFailure(value, expectedBackend) {
  if (value === undefined) return null;
  const chosen = selection(value, expectedBackend, false);
  if (chosen.selection_mode !== 'explicit') throw bad();
  return chosen;
}

const coordinate = value => Number.isFinite(value) && Math.abs(value) <= 1e7;
const dimension = value => Number.isInteger(value) && value > 0 && value <= 16384;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const fieldStates = new Set(['not_read','absent','number','rect_dictionary','invalid_type','invalid_value']);
const attachmentStates = new Set(['not_read','absent','invalid_array_type','invalid_array_count','invalid_dictionary_type','invalid_dictionary_count','fields_read','changed']);
function attemptDiagnostics(attempt) {
  const diagnostics = exactCaptureDiagnostics(attempt.capture_diagnostics ?? attempt.geometry);
  return Object.keys(diagnostics).length ? { capture_diagnostics: diagnostics } : {};
}
// Only fixed numerical geometry and known-field classifications cross failure
// boundaries. Never retain native dictionaries, names, paths or raw messages.
export function exactCaptureDiagnostics(value) {
  if (value == null) return {};
  if (!object(value)) throw bad();
  const out = {};
  if (value.capture_geometry !== undefined) {
    const geometry=value.capture_geometry, frame=geometry?.expected_frame, pixels=geometry?.pixels;
    if (!object(geometry) || geometry.stage !== 'native_candidate' || !object(frame) || !object(pixels)
      || !['x','y','width','height'].every(key=>coordinate(frame[key])) || frame.width <= 0 || frame.height <= 0
      || frame.width > 16384 || frame.height > 16384 || !dimension(pixels.width) || !dimension(pixels.height)
      || pixels.width*pixels.height > 64*1024*1024 || !Number.isFinite(pixels.scale) || pixels.scale <= 0 || pixels.scale > 16) throw bad();
    out.capture_geometry = { stage:'native_candidate', expected_frame:{x:frame.x,y:frame.y,width:frame.width,height:frame.height}, pixels:{width:pixels.width,height:pixels.height,scale:pixels.scale} };
  }
  if (value.sck_sample !== undefined) {
    const sample=value.sck_sample, fields=sample?.known_fields;
    const count=(value,cap)=>value===null || Number.isInteger(value) && value>=0 && value<=cap;
    if (!object(sample) || typeof sample.sample_valid !== 'boolean' || typeof sample.data_ready !== 'boolean' || typeof sample.image_buffer_present !== 'boolean'
      || !count(sample.sample_count,16) || !count(sample.attachment_count,16) || !count(sample.dictionary_count,64)
      || !attachmentStates.has(sample.attachment_state) || !object(fields)
      || !['status','scale_factor','content_scale','content_rect'].every(key=>fieldStates.has(fields[key]))
      || !(sample.status_raw===null || Number.isInteger(sample.status_raw) && sample.status_raw>=0 && sample.status_raw<=5)
      || (fields.status === 'number') !== (sample.status_raw !== null)
      || ['status','scale_factor','content_scale'].some(key=>fields[key] === 'rect_dictionary')
      || fields.content_rect === 'number') throw bad();
    out.sck_sample = { sample_valid:sample.sample_valid, data_ready:sample.data_ready, image_buffer_present:sample.image_buffer_present, sample_count:sample.sample_count,
      attachment_state:sample.attachment_state, attachment_count:sample.attachment_count, dictionary_count:sample.dictionary_count,
      known_fields:Object.fromEntries(['status','scale_factor','content_scale','content_rect'].map(key=>[key,fields[key]])), status_raw:sample.status_raw };
  }
  return out;
}
