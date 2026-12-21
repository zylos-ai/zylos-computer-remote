// Diagnostic logs deliberately select protocol metadata. Never log messages,
// action payloads, titles, paths, screenshots, credentials or arbitrary strings.
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : null;
const positive = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const pick = (value, allowed) => allowed.includes(value) ? value : null;
const MONITOR_REASONS = ['healthy', 'initialising', 'not_started', 'listen_access_unavailable', 'tap_create_failed', 'tap_disabled_timeout', 'tap_disabled_user_input', 'watcher_start_timeout', 'watch_request_failed', 'unknown'];
const TAP_LOCATIONS = ['annotated_session', 'session', 'unknown'];
const ACTIONS = ['get_foreground_owner', 'get_app', 'get_window', 'observe_window', 'act_window', 'launch_app', 'screenshot', 'click', 'double_click', 'move', 'drag', 'scroll', 'keypress', 'type', 'paste', 'wait', 'focus_app', 'list_apps', 'list_windows', 'ax_click', 'ax_inspect', 'ax_snapshot', 'ax_action', 'ax_set_value', 'ax_type', 'background_click', 'background_double_click', 'background_move', 'background_drag', 'background_scroll', 'background_keypress', 'background_type'];
const ERROR_CODES = ['screen_locked', 'user_input_conflict', 'invalid_foreground_owner', 'unsupported_capability', 'invalid_keyboard_diagnostics', 'user_takeover', 'user_takeover_after_delivery', 'background_monitor_unavailable', 'stale_handle', 'stale_observation', 'stale_target', 'cancelled', 'cancelled_after_delivery', 'paused', 'emergency_stop', 'permission_missing', 'app_blocked', 'app_not_granted', 'blocked_by_policy', 'denied_by_user', 'needs_app_grant', 'timeout', 'helper_timeout', 'device_timeout', 'device_offline', 'delivery_uncertain', 'background_focus_restore_failed', 'background_focus_unverified', 'background_action_not_supported', 'background_delivery_disabled', 'background_delivery_unavailable', 'bad_request', 'unsupported_action', 'rate_limited', 'busy', 'capture_failed', 'capture_geometry_mismatch', 'observation_timeout', 'ambiguous_target', 'identity_unavailable', 'inventory_failed', 'internal', 'foreground_disallowed', 'invalid_interaction_policy', 'capability_unavailable', 'not_sent', 'foreground_resource_busy', 'target_identity_required', 'foreground_target_changed', 'focus_handoff_pending', 'background_cleanup_pending', 'native_cleanup_pending', 'native_outcome_capacity', 'secure_field', 'denied', 'invalid_actions', 'invalid_authorization_wait', 'clipboard_conflict', 'clipboard_restore_failed', 'clipboard_unavailable', 'clipboard_format_unsupported', 'clipboard_too_large', 'foreground_receiver_unverified', 'file_chooser_delivery_uncertain', 'file_chooser_unverified', 'file_chooser_foreground_navigation_required', 'file_chooser_foreground_confirmation_required', 'root_not_granted', 'root_not_writable', 'file_access_unavailable', 'file_upload_uncertain', 'upload_commit_uncertain', 'destination_exists', 'hash_mismatch', 'file_access_cancelled', 'file_upload_expired', 'client_not_ready',
  'app_not_found', 'ax_windows_unavailable', 'batch_too_large', 'file_access_denied',
  'action_failed', 'background_focus_drifted', 'background_invariant_failed',
  'background_menu_equivalent_disabled', 'background_menu_search_incomplete', 'element_not_found',
  'file_chooser_not_supported', 'focus_protection_unavailable', 'helper_unavailable',
  'invalid_file_name', 'invalid_source_file', 'inventory_incomplete',
  'inventory_timeout', 'minimized_or_hidden_window', 'native_key_release_unresolved',
  'native_text_budget_exhausted', 'receiver_lifecycle_unresolved', 'receiver_resource_cleanup_unresolved',
  'root_changed', 'semantic_not_supported', 'source_changed',
  'stale_ref', 'text_receiver_not_editable', 'window_not_found',
  'pointer_feedback_unavailable', 'postcondition_failed'];
export const safeId = uuid;
export function safeVersion(value) { return typeof value === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:[-+][a-zA-Z0-9.-]{1,32})?$/.test(value) ? value : null; }
export function safeBuild(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  if (typeof value.id === 'string' && /^\d{8}\.\d{6}Z$/.test(value.id)) out.id = value.id;
  if (typeof value.commit === 'string' && /^[a-f0-9]{7,40}$/i.test(value.commit)) out.commit = value.commit;
  return Object.keys(out).length ? out : null;
}
export function safeConflict(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return { kind: pick(value.kind, ['key', 'pointer']), scope: pick(value.scope, ['window', 'process', 'desktop']),
    input_type: pick(value.input_type, ['key_down', 'modifier', 'pointer_down', 'pointer_move', 'pointer_drag', 'wheel', 'unknown']),
    ownership: pick(value.ownership, ['known', 'unknown']),
    reason: pick(value.reason, ['target_window_input', 'target_process_input', 'unknown_input_owner', 'missing_target_identity', 'foreground_input', 'foreground_resource_busy']),
    target_pid: positive(value.target_pid), window_id: positive(value.window_id) };
}
export function actionKinds(actions) {
  return (Array.isArray(actions) ? actions : []).slice(0, 10).map(action => ({
    type: pick(action?.type, ACTIONS) || 'unknown',
    ...(action?.type === 'act_window' ? { action: pick(action.action?.type, ['click', 'double_click', 'open', 'move', 'drag', 'scroll', 'press', 'type', 'paste', 'focus_field', 'choose_file']) || 'unknown' } : {}),
  }));
}

function receiptTransport(r) {
  const oneSemanticAttempt = r.route === 'semantic' && r.transaction?.ax_actions_attempted === 1
    && (r.execution?.events_posted ?? r.transaction?.events_posted) === 0
    && (r.execution?.events_posted === undefined || r.execution.events_posted === 0)
    && (r.transaction?.events_posted === undefined || r.transaction.events_posted === 0)
    && (r.execution?.ax_actions_attempted === undefined || r.execution.ax_actions_attempted === 1);
  const press = oneSemanticAttempt && r.type === 'ax_action' && r.action === 'press' && r.mechanism === 'press';
  const setValue = oneSemanticAttempt && r.type === 'ax_set_value' && r.mechanism === 'AXValue';
  return {
    route: pick(press || setValue ? 'accessibility' : r.route || r.transaction?.route,
      ['background', 'foreground', 'accessibility', 'existing_background_pointer', 'ax_press', 'ax_open', 'ax_show_menu', 'native_pointer', 'native_keyboard', 'ax_selected_text']),
    mechanism: pick(press ? 'AXPress' : r.mechanism,
      ['AXPress', 'AXValue', 'AXOpen', 'AXShowMenu', 'AXSelectedText', 'AXMenuItem', 'SLEventPostToPid', 'CGEventPostToPid', 'NSRunningApplicationActivate', 'NSWorkspaceActivate', 'CGEventUnicode', 'CGEventKey', 'AXFileChooser', 'SLEventPostToPid:paste', 'CGEventKey:foreground_paste']),
  };
}
export function resultDiagnostic(result) {
  const error = result?.error && typeof result.error === 'object' && !Array.isArray(result.error) ? result.error : {};
  return { status: pick(result?.status, ['ok', 'error', 'paused', 'blocked_by_policy', 'denied_by_user', 'needs_app_grant']) || 'unknown',
    error_code: error.code ? pick(error.code, ERROR_CODES) || 'unknown' : null,
    executed: count(result?.executed), conflict: safeConflict(error.details?.conflict),
    refusal_reason: pick(error.details?.refusal_reason,
      ['native_pointer_noninterference_unproven', 'strict_background_pointer_capability_missing']),
    // Native request-boundary evidence is separate from the asynchronously
    // sampled JS watcher state below; neither is used to rewrite delivery.
    native_input_monitor: safeNativeInputMonitor(error.details?.input_monitor),
    diagnostics: safeCallContext(result?.diagnostics),
    phase_timing_ms: safePhaseTiming(result?.phase_timing_ms),
    geometry: safeGeometry(error.details?.geometry ?? result?.diagnostics?.geometry),
    effect_reconciliation: safeEffectReconciliation(result?.effect_reconciliation ?? error.details?.effect_reconciliation),
    recovery: safeRecovery(result?.recovery), task_continuation: safeTaskContinuation(result?.task_continuation),
    foreground_context: safeForegroundContext(result?.foreground_context), incident: safeIncident(result?.incident),
    native_outcomes: nativeOutcomeSummary(result?.native_outcomes),
    native_outcome_request: { native_request_id: positive(error.details?.native_request_id),
      state: pick(error.details?.native_outcome_state, ['awaiting_native', 'terminal', 'helper_exited', 'awaiting_focus_tail', 'awaiting_observation', 'cleanup_unverified']) },
    receipts: (Array.isArray(result?.action_results) ? result.action_results : []).slice(0, 10).map(value => {
      const r = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      return {
      type: pick(r?.type, ACTIONS) || 'unknown',
      ...receiptTransport(r),
      delivery_state: pick(r.execution?.delivery_state || r.delivery_state, ['not_sent', 'sent', 'partial', 'uncertain', 'partial_or_uncertain', 'unknown']),
      events_posted: count(r.execution?.events_posted),
      ax_actions_attempted: count(r.execution?.ax_actions_attempted ?? r.transaction?.ax_actions_attempted),
      cleanup_completed: typeof r.execution?.cleanup?.completed === 'boolean' ? r.execution.cleanup.completed : null,
      requires_observation: r.requires_observation === true,
      continuation: safeContinuation(r.execution?.continuation),
      keyboard_timing_ms: safeKeyboardTiming(r.transaction?.keyboard_timing_ms),
      };
    }) };
}
export function safeNativeInputMonitor(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return { available: typeof value.available === 'boolean' ? value.available : null,
    reason: pick(value.reason, MONITOR_REASONS), tap_location: pick(value.tap_location, TAP_LOCATIONS) };
}
export function safeCallContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const clientTiming = safeClientTiming(value.client_timing);
  const monitor = value.monitor && typeof value.monitor === 'object' && !Array.isArray(value.monitor)
    ? value.monitor : value.takeover;
  const available = monitor?.available ?? monitor?.monitor_available;
  return { action_index: count(value.action_index ?? value.failed_action_index),
    action_type: pick(value.action_type ?? value.failed_action_type, ACTIONS),
    action_kind: pick(value.action_kind ?? value.failed_action_kind, ['click', 'double_click', 'open', 'move', 'drag', 'scroll', 'press', 'type', 'paste', 'focus_field', 'choose_file']),
    interaction_mode: pick(value.interaction_mode, ['foreground', 'background', 'observe']),
    interaction_policy: pick(value.interaction_policy, ['background_only', 'background_preferred', 'foreground_allowed']),
    conflict: safeConflict(value.conflict || value.takeover?.conflict),
    targets: (Array.isArray(value.targets || value.takeover?.targets) ? (value.targets || value.takeover.targets) : [])
      .slice(0, 10).map(target => ({ pid: positive(target?.pid), window_id: positive(target?.window_id) })),
    observed_events: count(value.takeover?.observed_events), ignored_unrelated_events: count(value.takeover?.ignored_unrelated_events),
    input_message_sampling: pick(value.takeover?.input_message_sampling, ['native_rate_limited']),
    geometry: safeGeometry(value.geometry),
    monitor_available: typeof available === 'boolean' ? available : null,
    monitor_failure_reason: pick(monitor?.reason ?? monitor?.monitor_failure_reason, MONITOR_REASONS),
    tap_location: pick(monitor?.tap_location, TAP_LOCATIONS),
    unknown_owner_events: count(value.takeover?.unknown_owner_events),
    ...(clientTiming ? { client_timing: clientTiming } : {}) };
}

function isUtcTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function safeClientTiming(value) {
  const { received_at, replied_at, duration_ms } = value ?? {};
  if (!isUtcTimestamp(received_at) || !isUtcTimestamp(replied_at)
    || !Number.isSafeInteger(duration_ms) || duration_ms < 0 || duration_ms > 86_400_000) return null;
  return { received_at, replied_at, duration_ms };
}
export function safeRecovery(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const flag = field => typeof value[field] === 'boolean' ? value[field] : null;
  return { scope: pick(value.scope, ['read_only']), disposition: pick(value.disposition, ['rebind_then_observe', 'observe_again', 'use_background_window']),
    automatic_replay_allowed: flag('automatic_replay_allowed'), foreground_activation_required: flag('foreground_activation_required'),
    task_continuation_allowed: flag('task_continuation_allowed') };
}
export function diagnostic(log, event, fields) { log.info(`diagnostic ${JSON.stringify({ event, ...fields })}`); }
export function interactionPolicy(value) {
  if (value === undefined) return undefined;
  if (value !== 'background_preferred') throw Object.assign(new Error('interaction_policy must be background_preferred'), { status: 400, code: 'invalid_interaction_policy' });
  return value;
}
export function foregroundActions(actions) {
  return actions.some(a => ['click', 'double_click', 'move', 'drag', 'scroll', 'keypress', 'focus_app'].includes(a?.type)
    || a?.type === 'act_window' && ['press', 'paste'].includes(a.action?.type) && a.action.delivery_mode === 'foreground'
    || a?.type === 'type' && a.delivery_mode === 'foreground');
}

// Preferred mode is a semantic contract, never a gateway-side retry policy.
export const BACKGROUND_PREFERRED_POLICY = 'background_preferred_policy_v1';
export function requiredPolicyCapabilities(policy) {
  return policy === 'background_preferred' ? [BACKGROUND_PREFERRED_POLICY] : [];
}
export function safeContinuation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return { disposition: pick(value.disposition, ['observe_then_replan', 'stop_and_report', 'wait_for_user', 'rebind_then_observe']),
    task_continuation_allowed: typeof value.task_continuation_allowed === 'boolean' ? value.task_continuation_allowed : null,
    automatic_replay_allowed: typeof value.automatic_replay_allowed === 'boolean' ? value.automatic_replay_allowed : null,
    requires_fresh_observation: typeof value.requires_fresh_observation === 'boolean' ? value.requires_fresh_observation : null,
    verify_previous_effect: typeof value.verify_previous_effect === 'boolean' ? value.verify_previous_effect : null };
}
export function safeIncident(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return { reason: pick(value.reason, ERROR_CODES),
    next_step: pick(value.next_step, ['observe_then_replan', 'rebind_then_observe', 'wait_for_user', 'stop_and_report', 'choose_supported_route', 'wait_for_user_resume', 'wait_for_screen_unlock', 'inspect_execution_outcome', 'wait_for_target_release', 'verify_effect_then_plan', 'wait_for_authorization']),
    automatic_replay_allowed: typeof value.automatic_replay_allowed === 'boolean' ? value.automatic_replay_allowed : null,
    action_sequence: (Array.isArray(value.action_sequence) ? value.action_sequence : []).slice(0, 10).map(step => ({
      index: count(step?.index), type: pick(step?.type, ACTIONS),
      action_kind: pick(step?.action_kind, ['click', 'double_click', 'open', 'move', 'drag', 'scroll', 'press', 'type', 'paste', 'focus_field', 'choose_file']),
      status: pick(step?.status, ['ok', 'error', 'paused', 'blocked_by_policy', 'not_sent', 'unknown', 'completed', 'failed', 'not_executed']),
      error_code: pick(step?.error_code, ERROR_CODES),
      route: pick(step?.route, ['background', 'foreground', 'accessibility', 'existing_background_pointer', 'ax_press', 'ax_open', 'ax_show_menu', 'native_pointer', 'native_keyboard', 'ax_selected_text']),
      delivery_state: pick(step?.delivery_state, ['not_sent', 'sent', 'partial', 'uncertain', 'partial_or_uncertain', 'unknown']),
      cleanup_completed: typeof step?.cleanup_completed === 'boolean' ? step.cleanup_completed : null,
    })) };
}

export function safeTaskContinuation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return { task_state: pick(value.task_state, ['waiting_for_user', 'yielded_target', 'inspect_previous_action', 'waiting_for_authorization', 'continue', 'replan']),
    current_resource_mutation_allowed: typeof value.current_resource_mutation_allowed === 'boolean' ? value.current_resource_mutation_allowed : null,
    foreground_escalation: pick(value.foreground_escalation, ['agent_selected', 'forbidden']),
    read_only_recovery_allowed: typeof value.read_only_recovery_allowed === 'boolean' ? value.read_only_recovery_allowed : null,
    mutation_requires_fresh_plan: typeof value.mutation_requires_fresh_plan === 'boolean' ? value.mutation_requires_fresh_plan : null,
    verify_previous_effect: typeof value.verify_previous_effect === 'boolean' ? value.verify_previous_effect : null,
    require_confirmed_cleanup: typeof value.require_confirmed_cleanup === 'boolean' ? value.require_confirmed_cleanup : null,
    next_step: pick(value.next_step, ['wait_for_user_resume', 'wait_for_screen_unlock', 'inspect_execution_outcome',
      'wait_for_target_release', 'observe_then_replan', 'rebind_then_observe', 'verify_effect_then_plan', 'wait_for_authorization']),
    task_continuation_allowed: typeof value.task_continuation_allowed === 'boolean' ? value.task_continuation_allowed : null,
    automatic_replay_allowed: typeof value.automatic_replay_allowed === 'boolean' ? value.automatic_replay_allowed : null,
    requires_fresh_observation: typeof value.requires_fresh_observation === 'boolean' ? value.requires_fresh_observation : null };
}
export function safeForegroundContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return { before: { pid: positive(value.before?.pid) }, after: { pid: positive(value.after?.pid) },
    restoration: { status: pick(value.restoration?.status, ['not_needed', 'agent_recovery_available', 'preserve_user_choice', 'unverified']),
      requires_fresh_observation: value.restoration?.requires_fresh_observation === true,
      automatic: typeof value.restoration?.automatic === 'boolean' ? value.restoration.automatic : null } };
}

const OUTCOME_METHODS = ['foreground_window_key', 'request_permission', 'semantic_action', 'semantic_set_value', 'semantic_type_text',
  'activate_app', 'launch_app', 'mouse', 'fixture_pointer_compare', 'background_mouse', 'background_scroll',
  'background_key', 'background_type_text', 'background_paste', 'scroll', 'type_text', 'key', 'foreground_type_text', 'foreground_text_receiver', 'choose_file', 'background_choose_file', 'unknown'];
const bool = value => typeof value === 'boolean' ? value : null;
export function safeNativeOutcomes(value, { includeBundle = false } = {}) {
  if (!Array.isArray(value)) return null;
  return value.slice(0, 256).map(outcome => ({
    native_request_id: positive(outcome?.native_request_id), method: pick(outcome?.method, OUTCOME_METHODS),
    state: pick(outcome?.state, ['awaiting_native', 'terminal', 'helper_exited', 'awaiting_focus_tail', 'awaiting_observation', 'cleanup_unverified', 'tail_authority_released']),
    resource: { pid: positive(outcome?.resource?.pid),
      ...(includeBundle ? { bundle_id: typeof outcome?.resource?.bundle_id === 'string'
        && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/.test(outcome.resource.bundle_id) ? outcome.resource.bundle_id : null } : {}) },
    timed_out_at: count(outcome?.timed_out_at), completed_at: count(outcome?.completed_at),
    delivery_state: pick(outcome?.delivery_state, ['not_sent', 'sent', 'partial', 'partial_or_uncertain', 'uncertain', 'unknown']),
    events_posted: count(outcome?.events_posted), ax_actions_attempted: count(outcome?.ax_actions_attempted),
    focus_preparation_records: count(outcome?.focus_preparation_records),
    cleanup: { completed: bool(outcome?.cleanup?.completed), tail_pending: bool(outcome?.cleanup?.tail_pending),
      ...(typeof outcome?.cleanup?.target_cleanup_completed === 'boolean' ? { target_cleanup_completed: outcome.cleanup.target_cleanup_completed } : {}),
      ...(typeof outcome?.cleanup?.owner_restoration_verified === 'boolean' ? { owner_restoration_verified: outcome.cleanup.owner_restoration_verified } : {}) },
    ...(positive(outcome?.protection_lineage) ? { protection_lineage: positive(outcome.protection_lineage) } : {}),
    ...(outcome?.target_process_changed === true ? { target_process_changed: true } : {}),
    ...(outcome?.owner_restoration_unverified === true ? { owner_restoration_unverified: true } : {}),
    ...(outcome?.owner_tail_disposition !== undefined ? {
      owner_tail_disposition: pick(outcome.owner_tail_disposition, ['verified', 'yielded_to_user', 'revoked_clean', 'unresolved']),
    } : {}),
    error_code: pick(outcome?.error_code, [...ERROR_CODES, 'unknown']),
    mutation_blocked: bool(outcome?.mutation_blocked), automatic_replay_allowed: bool(outcome?.automatic_replay_allowed),
  }));
}
function nativeOutcomeSummary(value) {
  const outcomes = safeNativeOutcomes(value);
  if (!outcomes) return null;
  return { count: outcomes.length, awaiting_native: outcomes.filter(outcome => outcome.state === 'awaiting_native').length,
    mutation_blocked: outcomes.filter(outcome => outcome.mutation_blocked === true).length,
    native_request_ids: outcomes.map(outcome => outcome.native_request_id).filter(id => id !== null).slice(0, 64) };
}

// Desktop native keyboard receipts: transaction.keyboard_timing_ms per step.
// Phases are disjoint and sum to total (input + Enter timing). Content-free.
export const KEYBOARD_TIMING_PHASES = ['plan', 'focus_preparation', 'guarded_delivery', 'cleanup', 'total'];
export function safeKeyboardTiming(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const key of KEYBOARD_TIMING_PHASES) {
    if (Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= 86_400_000) out[key] = value[key];
  }
  return Object.keys(out).length ? out : null;
}
/** [{step, type, plan, ...}] for every action result carrying keyboard timing. */
export function keyboardTimingSteps(actionResults) {
  if (!Array.isArray(actionResults)) return [];
  const steps = [];
  actionResults.slice(0, 64).forEach((r, i) => {
    const timing = safeKeyboardTiming(r?.transaction?.keyboard_timing_ms);
    if (timing) steps.push({ step: Number.isInteger(r?.index) && r.index >= 0 ? r.index : i, type: pick(r?.type, ACTIONS) || 'unknown', ...timing });
  });
  return steps;
}

// Durations are independently measured, inclusive phases; they are not additive
// CPU accounting and dispatch_roundtrip includes client work and runtime waits.
export function safePhaseTiming(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const key of ['helper_total', 'foreground_identity', 'execution', 'screenshot', 'total', 'authorization_wait']) {
    if (Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= 86_400_000) out[key] = value[key];
  }
  return Object.keys(out).length ? out : null;
}
export function safeGeometry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const number = n => Number.isFinite(n) && Math.abs(n) <= 1e7 ? n : null;
  const rect = v => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(
    ['x', 'y', 'w', 'h', 'width', 'height'].filter(k => v[k] !== undefined).map(k => [k, number(v[k])])) : null;
  return { expected: rect(value.expected), actual: rect(value.actual), window_bounds: rect(value.window_bounds), capture_bounds: rect(value.capture_bounds),
    expected_frame: rect(value.expected_frame), capture_frame: rect(value.capture_frame), target_frame: rect(value.target_frame),
    pixels: value.pixels && typeof value.pixels === 'object' && !Array.isArray(value.pixels) ? { width: number(value.pixels.width), height: number(value.pixels.height), scale: number(value.pixels.scale) } : null,
    framing_verified: typeof value.framing_verified === 'boolean' ? value.framing_verified : null,
    image_width: number(value.image_width), image_height: number(value.image_height), scale: number(value.scale),
    pid: positive(value.pid), window_id: positive(value.window_id), parent_window_id: positive(value.parent_window_id),
    is_sheet: typeof value.is_sheet === 'boolean' ? value.is_sheet : null };
}
export function safeEffectReconciliation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return { state: pick(value.state, ['unknown', 'not_sent', 'requires_observation', 'observed_changed', 'observed_unchanged']),
    read_only: value.read_only === true, automatic_replay_allowed: false,
    requires_fresh_observation: typeof value.requires_fresh_observation === 'boolean' ? value.requires_fresh_observation : null };
}
