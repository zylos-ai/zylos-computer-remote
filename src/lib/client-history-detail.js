// Both the Mac and Remote reconstruct the detail payload at their trust boundary.
export const CLIENT_HISTORY_DETAIL = 'client_history_detail_v1';
export const HISTORY_ID = /^\d{4}-\d{2}-\d{2}\.[a-f0-9]{1,13}\.[a-f0-9]{32}$/;

const codes = new Set([
  'app_not_found', 'ambiguous_target', 'app_blocked', 'app_not_granted', 'ax_windows_unavailable',
  'bad_request', 'batch_too_large', 'blocked_by_policy', 'busy', 'cancelled', 'cancelled_after_delivery',
  'capture_failed', 'capture_geometry_mismatch', 'clipboard_conflict', 'clipboard_restore_failed',
  'clipboard_unavailable', 'console_session_unknown', 'delivery_uncertain', 'denied_by_user',
  'emergency_stop', 'file_access_denied', 'file_chooser_delivery_uncertain', 'file_chooser_unverified',
  'foreground_disallowed', 'foreground_receiver_unverified', 'foreground_resource_busy',
  'foreground_target_changed', 'helper_timeout', 'identity_unavailable', 'internal', 'inventory_failed',
  'focus_handoff_pending', 'background_cleanup_pending', 'native_cleanup_pending', 'needs_app_grant', 'observation_timeout', 'paused', 'permission_missing',
  'pointer_feedback_unavailable', 'postcondition_failed', 'rate_limited', 'screen_locked', 'secure_field',
  'session_not_on_console', 'stale_handle', 'stale_observation', 'stale_target', 'target_identity_required',
  'timeout', 'unsupported_action', 'unsupported_capability', 'user_input_conflict', 'user_takeover',
  'user_takeover_after_delivery', 'background_action_not_supported', 'background_delivery_disabled',
  'background_delivery_unavailable', 'background_focus_restore_failed', 'background_focus_unverified',
  'background_monitor_unavailable',
]);
const routes = ['background', 'silent_background', 'foreground', 'semantic', 'accessibility',
  'existing_background_pointer', 'ax_press', 'ax_open', 'ax_show_menu', 'native_pointer', 'native_keyboard', 'ax_selected_text'];
const mechanisms = ['AXPress', 'press', 'AXValue', 'AXOpen', 'AXShowMenu', 'AXSelectedText', 'AXMenuItem',
  'SLEventPostToPid', 'CGEventPostToPid', 'NSRunningApplicationActivate', 'NSWorkspaceActivate', 'CGEvent',
  'CGEventUnicode', 'CGEventKey', 'AXFileChooser', 'SLEventPostToPid:paste', 'CGEventKey:foreground_paste'];
const delivery = ['not_sent', 'sent', 'partial', 'uncertain', 'partial_or_uncertain', 'unknown'];
const recoverySteps = ['rebind_then_observe', 'observe_again', 'use_background_window', 'observe_then_replan',
  'wait_for_user_resume', 'wait_for_screen_unlock', 'inspect_execution_outcome', 'wait_for_target_release',
  'verify_effect_then_plan', 'wait_for_authorization', 'stop_and_report', 'choose_supported_route'];
const pick = (value, values) => values.includes(value) ? value : null;
const count = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
const flag = value => typeof value === 'boolean' ? value : null;

export function sanitizeHistoryDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { failure, recovery, receipts } = value;
  return {
    duration_ms: count(value.duration_ms, 86_400_000),
    failure: failure && typeof failure === 'object' ? {
      code: codes.has(failure.code) ? failure.code : 'unknown',
      action_index: count(failure.action_index, 9),
    } : null,
    recovery: recovery && typeof recovery === 'object' ? {
      disposition: pick(recovery.disposition, recoverySteps),
      next_step: pick(recovery.next_step, recoverySteps),
      scope: pick(recovery.scope, ['read_only']),
      requires_fresh_observation: flag(recovery.requires_fresh_observation),
    } : null,
    receipts: (Array.isArray(receipts) ? receipts : []).slice(0, 10).map(receipt => ({
      action_index: count(receipt?.action_index, 9),
      route: pick(receipt?.route, routes),
      mechanism: pick(receipt?.mechanism, mechanisms),
      delivery_state: pick(receipt?.delivery_state, delivery),
      effect: pick(receipt?.effect, ['confirmed', 'unknown', 'unverifiable']),
      events_posted: count(receipt?.events_posted, 10_000_000),
      cleanup_completed: flag(receipt?.cleanup_completed),
    })),
  };
}
