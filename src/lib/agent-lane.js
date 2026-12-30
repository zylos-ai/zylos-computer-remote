import { AX_PAGE_ACTIONS, isAxPageAction, validateAxPageRequest, requiredSemanticActionCapabilities } from './semantic-action-contract.js';
// Agent lane: loopback-only API used by scripts/computer.js. It is never
// routed through Caddy, and it refuses (a) any non-loopback peer, (b) any
// request carrying proxy headers (X-Forwarded-*, Forwarded, X-Real-IP,
// CF-Connecting-IP) so a mis-pointed reverse proxy cannot expose it, and
// (c) requests without the local agent token (agent.token, 0600, readable
// only by this Unix user).
//
//   GET  /v1/devices                    paired devices + online/last-seen
//   POST /v1/pair-code {name?}          one-shot pairing code (TTL 10 min)
//   POST /v1/execute   {device?, action: computer.batch|computer.list_apps, params}
//                                       -> {device_id, status_code, body}
//   POST /v1/unpair    {device}         forget a device and close its socket (4001)

import http from 'node:http';
import { CaptureOnlyScope, captureOnlyFailure } from './capture-only.js';
import { accountDeviceView } from './account-session.js';
import { createExecRequests } from './command-exec.js';
import { StrictAxObservationScope, strictAxObservationFailure } from './strict-ax-observation.js';
import { sanitizeKeyboardDiagnosticResult, keyboardDiagnosticFailure } from './keyboard-diagnostics-result.js';
import {sanitizeForegroundOwnerResult,foregroundOwnerFailure} from './foreground-owner-result.js';
import crypto from 'node:crypto';
import { ElementIndex, renderAxCompact, validateScreenshotOptions, POST_STATE_SNAPSHOT, SCREENSHOT_OPTIONS_CAPABILITY } from './compact-observe.js';
import { sendJSON, readJSON } from './device-lane.js';
import { CLOSE_UNPAIRED } from './hub.js';
import { WINDOW_ACTIONS, normalizeWindowAction, requiredWindowCapabilities, DEVICE_CAPABILITY_ENFORCEMENT, rejectUnboundScrollPosition } from './window-actions.js';
import { resumePrincipal } from './resume-intent.js';
import { createBrainService } from './brain/service.js';
import { coreModelConfig, createCoreModel } from './brain/model.js';
import { createFileRequests } from './file-transfer.js';
import { createUpdaterDiagnostics, validateDiagnosticsQuery } from './updater-diagnostics.js';
import { historyRecord, validateHistoryQuery, validateEffectFeedback, summarizeHistory, validateClientHistoryQuery, sanitizeClientHistory, sanitizeClientHistoryDetail } from './history.js';
import { createFeedbackProvenance, feedbackReady } from './effect-feedback.js';
import { diagnostic, safeId, safeVersion, actionKinds, resultDiagnostic, interactionPolicy, requiredPolicyCapabilities, BACKGROUND_PREFERRED_POLICY } from './diagnostics.js';

const MAX_BODY = 1 << 20;
const PROXY_HEADERS = ['forwarded', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'via'];

export const ACTION_TYPES = new Set(['screenshot', 'click', 'double_click', 'move', 'drag', 'scroll', 'keypress', 'type', 'wait', 'focus_app', 'list_apps', 'list_windows', 'ax_click', 'ax_inspect', 'ax_snapshot', 'ax_action', 'ax_set_value', 'ax_type', 'background_click', 'background_double_click', 'background_move', 'background_drag', 'background_scroll', 'background_keypress', 'background_type']);
export const MAX_WAIT_MS = 5000;
for (const type of WINDOW_ACTIONS) ACTION_TYPES.add(type);
const EXPECT_FIELDS = new Set([
  'role', 'subrole', 'title', 'label', 'bundle_id', 'pid', 'window_id', 'cg_window_id',
  'enabled', 'focused', 'selected', 'expanded', 'checked',
  'title_contains', 'label_contains', 'numeric_value', 'numeric_value_not',
]);

function validateExpectation(expect, i) {
  if (!expect || typeof expect !== 'object' || Array.isArray(expect)) return `actions[${i}].expect must be an object`;
  if (!expect.match || typeof expect.match !== 'object' || Array.isArray(expect.match)) return `actions[${i}].expect.match must be an object`;
  const entries = Object.entries(expect.match);
  if (entries.length < 1 || entries.length > 8) return `actions[${i}].expect.match needs 1..8 fields`;
  for (const [key, value] of entries) {
    if (!EXPECT_FIELDS.has(key) || !['string', 'number', 'boolean'].includes(typeof value)) return `actions[${i}].expect.match has unsupported field ${key}`;
    if (key.endsWith('_contains') && (typeof value !== 'string' || !value)) return `actions[${i}].expect.match.${key} must be a non-empty string`;
  }
  if (expect.exists !== undefined && typeof expect.exists !== 'boolean') return `actions[${i}].expect.exists must be boolean`;
  if (expect.value_equals !== undefined && typeof expect.value_equals !== 'string') return `actions[${i}].expect.value_equals must be a string`;
  if (expect.timeout_ms !== undefined && !(Number.isInteger(expect.timeout_ms) && expect.timeout_ms >= 0 && expect.timeout_ms <= 5000)) return `actions[${i}].expect.timeout_ms must be 0..5000`;
  if (expect.poll_ms !== undefined && !(Number.isInteger(expect.poll_ms) && expect.poll_ms >= 50 && expect.poll_ms <= 1000)) return `actions[${i}].expect.poll_ms must be 50..1000`;
  return '';
}

export function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function hasProxyHeaders(headers) {
  return Object.keys(headers).some((h) => h.startsWith('x-forwarded-') || PROXY_HEADERS.includes(h));
}

/** Server-side half of the batch validation (cws-connect validateDeviceActions). */
export function validateActions(actions, maxBatch, targetApp = null) {
  if (!Array.isArray(actions) || actions.length === 0) return 'actions must be a non-empty array';
  if (actions.length > maxBatch) return `at most ${maxBatch} actions per call`;
  for (const [i, a] of actions.entries()) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return `actions[${i}] must be an object`;
    if (Object.hasOwn(a, "visual_feedback") && !["observe_window", "act_window"].includes(a.type)) return `actions[${i}]: visual_feedback is only supported by observe_window and act_window`;
    try { rejectUnboundScrollPosition(a); } catch (error) { return `actions[${i}]: ${error.message}`; }
    if (Object.hasOwn(a, 'capture_only') && !['get_window', 'observe_window'].includes(a.type)) return `actions[${i}].capture_only is only supported by get_window and observe_window`;
    if (Object.hasOwn(a, 'ax_read_only') && !['get_window', 'observe_window'].includes(a.type)) return `actions[${i}].ax_read_only is only supported by get_window and observe_window`;
    if (!ACTION_TYPES.has(a.type)) return `actions[${i}].type ${JSON.stringify(a.type)} is not supported`;
    if (Object.hasOwn(a, 'input_method')) return `actions[${i}].input_method belongs inside a bound act_window action`;
    if (Object.hasOwn(a, 'scroll_unit')) return `actions[${i}] scroll_unit is supported only on a bound act_window scroll action`;
    if (a.type !== 'act_window' && Object.hasOwn(a.action || {}, 'scroll_unit')) return `actions[${i}] scroll_unit is supported only on a bound act_window scroll action`;
    if (WINDOW_ACTIONS.has(a.type)) {
      try { normalizeWindowAction(a); } catch (error) { return `actions[${i}]: ${error.message}`; }
      continue;
    }
    if (a.expect !== undefined) {
      const error = validateExpectation(a.expect, i);
      if (error) return error;
    }
    if (a.type === 'wait') {
      if (!(Number.isFinite(a.ms) && a.ms >= 0 && a.ms <= MAX_WAIT_MS)) return `actions[${i}].ms must be 0..${MAX_WAIT_MS}`;
      if (a.until !== undefined) {
        const error = validateExpectation(a.until, i);
        if (error) return error.replace(`actions[${i}].expect`, `actions[${i}].until`);
      }
      if (a.bundle_id !== undefined && !(typeof a.bundle_id === 'string' && a.bundle_id)) return `actions[${i}].bundle_id must be a non-empty string`;
      if (a.pid !== undefined && !(Number.isInteger(a.pid) && a.pid > 0)) return `actions[${i}].pid must be a positive integer`;
      if (a.window_id !== undefined && !((typeof a.window_id === 'string' && a.window_id) || (Number.isInteger(a.window_id) && a.window_id >= 0))) return `actions[${i}].window_id must be a semantic window id or CGWindowID`;
      if (a.poll_ms !== undefined && !(Number.isInteger(a.poll_ms) && a.poll_ms >= 50 && a.poll_ms <= 1000)) return `actions[${i}].poll_ms must be 50..1000`;
    }
    if (['background_click', 'background_double_click', 'background_move', 'background_drag', 'background_scroll', 'background_keypress', 'background_type'].includes(a.type)) {
      if (['background_click', 'background_double_click', 'background_move', 'background_scroll'].includes(a.type)
        && (!Number.isFinite(a.x) || !Number.isFinite(a.y))) return `actions[${i}] needs finite x/y`;
      if (!Number.isInteger(a.pid) || a.pid <= 0) return `actions[${i}].pid must be a positive integer`;
      if (!Number.isInteger(a.window_id) || a.window_id <= 0) return `actions[${i}].window_id must be a positive CGWindowID`;
      if (a.bundle_id !== undefined && (typeof a.bundle_id !== 'string' || !a.bundle_id)) return `actions[${i}].bundle_id must be a non-empty string`;
      if (!a.bundle_id && !(typeof targetApp === 'string' && targetApp)) return `actions[${i}] needs bundle_id or target_app`;
      if (a.button !== undefined && !['left', 'right', 'middle'].includes(a.button)) return `actions[${i}].button must be left|right|middle`;
      if (a.type === 'background_scroll' && !(Number.isFinite(a.scroll_x) && Number.isFinite(a.scroll_y) && (a.scroll_x || a.scroll_y))) return `actions[${i}] needs non-zero finite scroll_x/scroll_y`;
      if (a.type === 'background_keypress' && !(Array.isArray(a.keys) && a.keys.length && a.keys.every((key) => typeof key === 'string'))) return `actions[${i}].keys must be a non-empty string array`;
      if (a.type === 'background_type' && !(typeof a.text === 'string' && a.text)) return `actions[${i}].text must be non-empty`;
      if (a.type === 'background_drag' && !(Array.isArray(a.path) && a.path.length === 2 && a.path.every((point) => Number.isFinite(point?.x) && Number.isFinite(point?.y)))) return `actions[${i}].path must contain exactly two finite points`;
    }
    if (a.type === 'ax_action' && !(typeof a.ref === 'string' && a.ref)) return `actions[${i}].ref is required`;
    if (a.type === 'ax_action' && isAxPageAction(a.action)) {
      try { validateAxPageRequest(a); } catch (error) { return `actions[${i}]: ${error.message}`; }
    }
    if (a.type === 'ax_action' && a.action !== undefined
      && !['press','focus','show_menu','confirm','cancel','increment','decrement',...AX_PAGE_ACTIONS].includes(a.action)) return `actions[${i}] ax_action has unsupported action`;

    if (a.type === 'ax_set_value' && typeof a.value !== 'string') return `actions[${i}].value must be a string`;
    if (a.type === 'ax_type' && typeof a.text !== 'string') return `actions[${i}].text must be a string`;
    if (a.type === 'type') {
      if (!(typeof a.text === 'string' && a.text)) return `actions[${i}].text must be non-empty`;
      if (a.mode !== undefined && !['insert', 'replace'].includes(a.mode)) return `actions[${i}].mode must be insert|replace`;
      if (a.delivery_mode !== undefined && !['auto', 'foreground'].includes(a.delivery_mode)) return `actions[${i}].delivery_mode must be auto|foreground`;
      if (a.ref !== undefined && !(typeof a.ref === 'string' && a.ref)) return `actions[${i}].ref must be a non-empty string`;
      if (a.bundle_id !== undefined && !(typeof a.bundle_id === 'string' && a.bundle_id)) return `actions[${i}].bundle_id must be a non-empty string`;
      if (a.pid !== undefined && !(Number.isInteger(a.pid) && a.pid > 0)) return `actions[${i}].pid must be a positive integer`;
      if (a.window_id !== undefined && !(Number.isInteger(a.window_id) && a.window_id > 0)) return `actions[${i}].window_id must be a positive CGWindowID`;
    }
    if (a.type === 'ax_snapshot' && a.max_depth !== undefined && !(Number.isInteger(a.max_depth) && a.max_depth >= 0 && a.max_depth <= 32)) return `actions[${i}].max_depth must be 0..32`;
    if (a.type === 'ax_snapshot' && a.max_nodes !== undefined && !(Number.isInteger(a.max_nodes) && a.max_nodes >= 1 && a.max_nodes <= 1024)) return `actions[${i}].max_nodes must be 1..1024`;
    if (a.type === 'ax_snapshot' && a.bundle_id !== undefined && !(typeof a.bundle_id === 'string' && a.bundle_id)) return `actions[${i}].bundle_id must be a non-empty string`;
    if (a.type === 'ax_snapshot' && a.pid !== undefined && !(Number.isInteger(a.pid) && a.pid > 0)) return `actions[${i}].pid must be a positive integer`;
    if (a.type === 'ax_snapshot' && a.window_id !== undefined && !(typeof a.window_id === 'string' && a.window_id)) return `actions[${i}].window_id must be a non-empty AX window id`;
    if (a.type === 'ax_snapshot' && a.timeout_ms !== undefined && !(Number.isInteger(a.timeout_ms) && a.timeout_ms >= 100 && a.timeout_ms <= 8000)) return `actions[${i}].timeout_ms must be 100..8000`;
    if (a.type === 'list_windows' && a.bundle_id !== undefined && !(typeof a.bundle_id === 'string' && a.bundle_id)) return `actions[${i}].bundle_id must be a non-empty string`;
  }
  return '';
}

// Mac refused a step because its target/reference/observation was no longer
// valid (or the request was malformed). These are recoverable by observing
// again or fixing the request; they are not native execution failures.
export const MAC_PRECONDITION_CODES = new Set(['stale_ref', 'stale_target', 'stale_handle', 'stale_observation',
  'ambiguous_target', 'capture_geometry_mismatch', 'element_not_found', 'window_not_found', 'busy', 'foreground_resource_busy',
  // Desktop: input was explicitly not sent because the target could not be proven.
  'foreground_target_changed', 'target_identity_required', 'session_not_on_console', 'console_session_unknown']);
// Owner pause / emergency stop (Desktop status 'paused', codes paused|emergency_stop|cancelled):
// a user control decision, not a Mac execution failure.
export const USER_CONTROL_CODES = new Set(['paused', 'emergency_stop']);
// A bare cancel can also come from session end, permission loss or disconnect:
// not proof of an owner action. 499 (client closed request) = cancelled, not a
// Mac failure; effect may be partial, so observe/verify and never replay.
export const CANCEL_CODES = new Set(['cancelled', 'cancelled_after_delivery']);
export const MAC_REQUEST_CODES = new Set(['bad_request', 'invalid_actions']);

/** action.result.status -> HTTP-ish status_code (cws-connect mapDeviceResultStatus). */
export function mapResultStatus(status, code) {
  switch (status) {
    case 'ok': return 200;
    case 'denied_by_user': case 'needs_app_grant': case 'blocked_by_policy': return 403;
    case 'paused':
      return CANCEL_CODES.has(code) ? 499 : 423;
    case 'error':
      if (USER_CONTROL_CODES.has(code)) return 423;
      if (CANCEL_CODES.has(code)) return 499;
      if (MAC_PRECONDITION_CODES.has(code)) return 409;
      if (MAC_REQUEST_CODES.has(code)) return 422;
      return 500;
    default: return 500;
  }
}

/** 409/422 = re-observe or fix the request; 423 = owner paused/stopped; 500 = the Mac really failed a step. */
export function failureOrigin(statusCode) {
  return { 409: 'mac_precondition', 422: 'mac_precondition', 423: 'user_control', 499: 'cancelled', 500: 'mac_execution' }[statusCode];
}

// Desktop receipt shapes (action-receipt.js executionReceipt): any evidence of
// in-progress, unconfirmed or unknown native state makes a result non-retryable.
// Looked up on the object itself, its execution, transaction and error details.
function scopeUnresolved(e) {
  if (!e || typeof e !== 'object') return false;
  const c = e.cleanup;
  // Cleanup must be confirmed (completed:true) or explicitly not required;
  // attempted:false + completed:null is unconfirmed.
  if (c && typeof c === 'object' && c.completed !== true && c.requirement !== 'not_required') return true;
  const g = e.guard_cleanup;
  if (g && (g.completed === false || g.target_cleanup_completed === false || g.owner_tail_pending === true)) return true;
  const t = e.background_tail;
  if (t && typeof t === 'object' && (t.pending !== false || (t.restoration_verified !== true && t.state !== 'not_required'))) return true;
  const r = e.restoration;
  if (r && typeof r === 'object' && (r.pending === true || r.restoration_verified === false || (r.attempted === true && r.succeeded !== true))) return true;
  if (e.cleanup_recheck) return true;
  const f = e.cua_focus_protection;
  // Aligned with the native layer: any worker_error blocks; a selected guard
  // needs worker_error null, restoration confirmed and both pending flags false.
  if (f && typeof f === 'object' && f.worker_error !== undefined && f.worker_error !== null) return true;
  if (f?.selected === true && (f.finish_wait_timed_out !== false || f.worker_done !== true || f.worker_error !== null
    || f.owner_restoration_verified !== true || f.tail_pending !== false || f.theft_cleanup_pending !== false)) return true;
  const k = e.native_key_pairs;
  if (k && (k.release_unresolved === true || k.evidence_valid === false || k.down_post_entered !== k.down_post_returned)) return true;
  if ((Number.isSafeInteger(e.events_posted) && e.events_posted > 0) || (Number.isSafeInteger(e.events_posted_minimum) && e.events_posted_minimum > 0)) return true;
  if (e.continuation && (e.continuation.disposition === 'stop_and_report' || e.continuation.task_continuation_allowed === false)) return true;
  return e.restoration_pending === true;
}
function cleanupUnresolved(r) {
  if (!r || typeof r !== 'object') return false;
  return [r, r.execution, r.transaction, r.result?.transaction, r.error?.details, r.details].some(scopeUnresolved);
}

// Retryable only when nothing could have been delivered, cleanup/restoration
// is resolved and Desktop did not forbid retrying. Never trusts an upstream flag.
export function preconditionRetryable(out) {
  if (out?.executed !== 0 || out.retry_input === false || out.task_continuation?.task_continuation_allowed === false
    || ['delivery_uncertain', 'session_not_on_console', 'console_session_unknown'].includes(out.error?.code)) return false;
  const notSent = v => v === undefined || v === null || v === 'not_sent';
  if (!notSent(out.execution?.delivery_state) || cleanupUnresolved(out)) return false;
  return !(Array.isArray(out.action_results) && out.action_results.some(r => r?.retry_input === false
    || !notSent(r?.execution?.delivery_state ?? r?.delivery_state) || cleanupUnresolved(r)));
}

// Rejected by this gateway before anything was dispatched to the Mac.
function localRejection(deviceId, statusCode, code, message, extra = {}) {
  return { device_id: deviceId, status_code: statusCode, body: { error: code, message, executed: 0,
    failure_origin: 'gateway_precheck', rejected_locally: true, dispatch_state: 'not_sent',
    automatic_replay_allowed: false, ...extra } };
}

// Aligned with Desktop: after an earlier write in the same batch, focus may have
// moved (e.g. a new document opened). An auto-mode `type` must then name its
// target: a window_id, a ref, or an element index (resolved to a ref).
// Explicit foreground typing stays allowed.
const READ_ONLY_ACTIONS = new Set(['get_foreground_owner', 'get_app', 'get_window', 'observe_window', 'screenshot',
  'list_apps', 'list_windows', 'wait', 'ax_inspect', 'ax_snapshot', 'ax_wait', 'ax_verify']);
export function untargetedTypeAfterWrite(actions) {
  if (!Array.isArray(actions)) return -1;
  let wrote = false;
  for (const [i, a] of actions.entries()) {
    const type = a?.type || a?.action;
    if (wrote && type === 'type' && a.delivery_mode !== 'foreground'
      && !Object.hasOwn(a, 'element')
      && !(typeof a.ref === 'string' && a.ref.trim())
      && !(Number.isInteger(a.window_id) && a.window_id > 0)) return i;
    if (!READ_ONLY_ACTIONS.has(type)) wrote = true;
  }
  return -1;
}

function tokenOK(req, token) {
  const got = req.headers['x-computer-remote-token'];
  if (typeof got !== 'string') return false;
  const a = Buffer.from(got);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}


// A gateway transport failure cannot reveal how many native events were posted.
// Keep client pause state unspecified: loss of a reply is not a Pause action.
export function transportFailureEvidence(result) {
  const notSent = result.dispatch_state === 'not_sent';
  return { ...(notSent ? { executed: 0 } : {}), dispatch_state: result.dispatch_state || 'unknown',
    execution: { delivery_state: notSent ? 'not_sent' : 'unknown', events_posted: notSent ? 0 : null,
      automatic_replay_allowed: false, requires_observation: true },
    automatic_replay_allowed: false, requires_observation: true };
}

function capabilityRefusal(deviceId, missing) {
  return { device_id: deviceId, status_code: 426, body: { status: 'error', executed: 0,
    error: { code: 'capability_unavailable', message: 'The connected client does not support the required action contract; update the client before sending this action.', missing_capabilities: missing },
    ...transportFailureEvidence({ dispatch_state: 'not_sent' }), retry_input: false } };
}

export function createAgentLane({ cfg, store, codes, hub, token, log, history, enrollment, now = Date.now, brainModel }) {
  const elementIndex = new ElementIndex();
  function deviceView(d) {
    const c = hub.live(d.device_id);
    return {
      device_id: d.device_id,
      name: d.name,
      ...accountDeviceView(d, c, now()),
      online: !!c,
      ...(c ? { pause: c.pause || {}, capabilities: [...c.capabilities], ...(c.clientBuild ? { client_build: c.clientBuild } : {}) } : {}),
      ...(c ? { state: c.state, permissions: c.permissions, authorization: c.authorization, displays: c.displays, connected_at: new Date(c.connectedAt).toISOString() } : {}),
      last_seen_at: c ? new Date(c.lastSeen).toISOString() : d.last_seen_at,
      os_version: d.os_version,
      client_version: d.client_version,
      paired_at: d.created_at,
    };
  }

  function resolveDevice(explicit) {
    if (explicit) {
      const d = store.get(String(explicit));
      if (!d) throw Object.assign(new Error(`unknown device ${explicit}`), { status: 404, code: 'unknown_device' });
      return d;
    }
    const all = store.list();
    if (all.length === 0) throw Object.assign(new Error('no paired Mac - run `computer.js pair-code` and pair the menu-bar app'), { status: 404, code: 'no_device' });
    if (all.length === 1) return all[0];
    const online = all.filter((d) => hub.live(d.device_id));
    if (online.length === 1) return online[0];
    throw Object.assign(new Error(`several Macs are paired (${all.map((d) => `${d.name}=${d.device_id}`).join(', ')}) - pass --device <id>`), { status: 409, code: 'needs_selection' });
  }

  const commands = createExecRequests({ resolveDevice, hub, now });
  const files = createFileRequests({ resolveDevice, hub, now });
  const updaterDiagnostics = createUpdaterDiagnostics({ resolveDevice, hub });
  const feedbackProvenance = createFeedbackProvenance();
  const strictAxScope = new StrictAxObservationScope();
  const captureOnlyScope = new CaptureOnlyScope();

  // The agent lane and Brain share this path. Recover a refused dispatch
  // once, never the batch itself. Old clients lack release verification.
  const resetting = new WeakSet();
  async function recoverPendingInput(out, conn, device, session, strictState) {
    const details = out.error?.details;
    if (out.error?.code !== 'native_cleanup_pending' || out.status !== 'error'
      || out.executed !== 0 || out.execution?.delivery_state && out.execution.delivery_state !== 'not_sent'
      || details?.blocked !== true || !Array.isArray(details.native_request_ids)
      || !details.native_request_ids.length
      || (out.action_results != null && (!Array.isArray(out.action_results)
        || out.action_results.some(a => a?.execution?.delivery_state !== 'not_sent')))
      || details?.reason !== 'native_cleanup_unverified'
      || details.delivery_state !== 'not_sent' || details.events_posted !== 0
      || details.automatic_replay_allowed !== false || !conn?.capabilities.includes('input_session_reset_v2')
      || hub.live(device) !== conn || hub.sessions.get(device)?.id !== session.id
      || conn.state !== 'idle' || conn.pending.size || resetting.has(conn) || conn.pause?.paused
      || out.client_state?.paused || out.client_state?.stopped) return;
    resetting.add(conn);
    elementIndex.forget(strictState);
    out.requires_observation = true;
    out.automatic_replay_allowed = false;
    out.retry_input = false;
    delete out.retryable;
    try {
      const response = await executeInner({ device, action: 'computer.reset_input_session' }, session.id);
      const result = response.body;
      out.input_reset = result?.status === 'ok' && result.reset === true
        ? { reset: true, cleanupVerified: result.cleanupVerified === true }
        : { reset: false, code: result?.error?.code || result?.error || 'input_reset_failed' };
    } catch {
      out.input_reset = { reset: false, code: 'input_reset_failed' };
    } finally {
      resetting.delete(conn);
    }
  }

  async function executeInner(body, expectedSessionId = null) {
    const d = resolveDevice(body.device);
    const received = performance.now();
    const p = body.params && typeof body.params === 'object' ? body.params : {};
    if (p.authorization_wait_ms !== undefined && (!Number.isInteger(p.authorization_wait_ms) || p.authorization_wait_ms < 0 || p.authorization_wait_ms > 60000)) return { device_id: d.device_id, status_code: 400, body: { error: 'invalid_authorization_wait', message: 'authorization_wait_ms must be an integer from 0 to 60000' } };
    if (body.action === 'computer.resume') {
      const principal = resumePrincipal(p.intent, { key: cfg.resumeIntentKey, deviceId: d.device_id, now: now() });
      const r = await hub.dispatch(d.device_id, { call_id: crypto.randomUUID(), intent: p.intent, principal }, 'control.resume');
      if (r.error) return { device_id: d.device_id, status_code: r.error === 'device_timeout' ? 504 : 503, body: { error: r.error, ...transportFailureEvidence(r) } };
      return { device_id: d.device_id, status_code: mapResultStatus(r.result?.status), body: r.result };
    }
    if (body.action === 'computer.reset_input_session') {
      const session = hub.session(d.device_id, 0, now());
      if (expectedSessionId && session.id !== expectedSessionId) {
        return { device_id: d.device_id, status_code: 409, body: { error: 'input_session_reset_session_expired' } };
      }
      if (session.rateLimited) return { device_id: d.device_id, status_code: 429, body: { error: 'rate_limited' } };
      const r = await hub.dispatch(d.device_id, {
        call_id: crypto.randomUUID(), session_id: session.id,
        principal: { authenticated: true, user_id: 'local-agent', session_id: session.id },
      }, 'control.reset_input_session');
      if (r.error) return { device_id: d.device_id, status_code: r.error === 'device_timeout' ? 504 : 503, body: { error: r.error, ...transportFailureEvidence(r) } };
      return { device_id: d.device_id, status_code: mapResultStatus(r.result?.status), body: r.result };
    }
    if (body.action === 'computer.capabilities') {
      const c = hub.live(d.device_id);
      return { device_id: d.device_id, status_code: c ? 200 : 503, body: c
        ? { status: 'ok', executed: 0, capabilities: [...c.capabilities], gateway_capabilities: [DEVICE_CAPABILITY_ENFORCEMENT, BACKGROUND_PREFERRED_POLICY],
          policy_contract: { default: 'background_preferred', foreground_selection: 'agent_planned',
            automatic_replay_allowed: false, same_app_input: 'yield', unknown_owner_input: 'yield',
            capability_scope: 'transport_support_not_app_effect_verification' } }
        : { error: 'device_offline' } };
    }
    let actions;
    let screenshotAfter = p.screenshot_after !== false;
    if (body.action === 'computer.list_apps') {
      actions = [{ type: 'list_apps' }];
      screenshotAfter = false;
    } else if (body.action === 'computer.batch') {
      actions = p.actions;
    } else {
      return { device_id: d.device_id, status_code: 400, body: { error: 'unknown_action', message: `unknown action ${JSON.stringify(body.action)}` } };
    }
    if (p.target_app !== undefined && (typeof p.target_app !== 'string' || !p.target_app.trim())) {
      return { device_id: d.device_id, status_code: 400, body: { error: 'invalid_target_app', message: 'target_app must be a non-empty string' } };
    }
    if (p.post_state !== undefined && !['ax', 'none'].includes(p.post_state)) return { device_id: d.device_id, status_code: 400, body: { error: 'invalid_actions', message: 'post_state must be ax|none' } };
    if (p.compact !== undefined && typeof p.compact !== 'boolean') return { device_id: d.device_id, status_code: 400, body: { error: 'invalid_actions', message: 'compact must be a boolean' } };
    const shotOptionsError = validateScreenshotOptions(p.screenshot_options);
    if (shotOptionsError) return { device_id: d.device_id, status_code: 400, body: { error: 'invalid_actions', message: shotOptionsError } };
    // element:i -> ref of the latest snapshot in this connection+session.
    const conn = hub.live(d.device_id);
    const t = now();
    const priorSession = hub.sessions.get(d.device_id);
    const activeId = priorSession && t - priorSession.lastUsed < cfg.sessionIdleMs ? priorSession.id : null;
    const untargeted = untargetedTypeAfterWrite(actions);
    if (untargeted >= 0) return localRejection(d.device_id, 422, 'batch_target_required',
      `actions[${untargeted}] type follows a write in the same batch but has no target. The whole batch was rejected locally and no step ran. Give it a window_id or an element index from a fresh snapshot (or delivery_mode:"foreground"), or split the batch and observe the new target first.`);
    try { actions = elementIndex.resolve(actions, d.device_id, strictAxScope.state(conn, activeId), activeId); }
    catch (error) {
      if (error.code === 'stale_element_index') return localRejection(d.device_id, 409, error.code, error.message, { retryable: true, requires_observation: true });
      return { device_id: d.device_id, status_code: 400, body: { error: error.code || 'invalid_actions', message: error.message } };
    }
    const userActionCount = Array.isArray(actions) ? actions.length : 0;
    let postStateAppended = false;
    // The Desktop already captures a target-bound post_ax_snapshot after
    // semantic mutations. Avoid a second walk of the unrelated foreground.
    if (body.action === 'computer.batch' && p.post_state === 'ax' && Array.isArray(actions) && actions.length > 0 && actions.length < cfg.maxBatch
      && !actions.some(a => WINDOW_ACTIONS.has(a?.type) || ['get_foreground_owner', 'ax_action', 'ax_type', 'ax_set_value'].includes(a?.type)) && actions.at(-1)?.type !== 'ax_snapshot') {
      actions = [...actions, { ...POST_STATE_SNAPSHOT }];
      postStateAppended = true;
    }
    const invalid = validateActions(actions, cfg.maxBatch, p.target_app);
    if (invalid) return { device_id: d.device_id, status_code: 400, body: { error: 'invalid_actions', message: invalid } };
    if(actions.some(a=>a.type==='get_foreground_owner')&&(actions.length!==1||p.target_app!==undefined
      ||p.screenshot_after!==false||(p.authorization_wait_ms!==undefined&&p.authorization_wait_ms!==0)))
      return {device_id:d.device_id,status_code:400,body:{error:'invalid_actions',message:'get_foreground_owner requires one action, no target_app, screenshot_after:false and no authorization wait'}};

    actions = actions.map(action => WINDOW_ACTIONS.has(action.type) ? normalizeWindowAction(action) : action);
    let policy;
    try { policy = interactionPolicy(p.interaction_policy) || 'background_preferred'; }
    catch { return { device_id: d.device_id, status_code: 400, body: { error: 'invalid_interaction_policy' } }; }
    if (p.required_capabilities !== undefined && (!Array.isArray(p.required_capabilities)
      || p.required_capabilities.length > 64 || p.required_capabilities.some(c => typeof c !== 'string' || !/^[a-z][a-z0-9_]{0,127}$/.test(c)))) {
      return { device_id: d.device_id, status_code: 400, body: { error: 'invalid_actions', message: 'required_capabilities must be bounded capability names' } };
    }
    try {
      actions = strictAxScope.prepare(conn, hub.sessions.get(d.device_id)?.id, actions);
      actions = captureOnlyScope.prepare(conn, hub.sessions.get(d.device_id)?.id, actions);
    }
    catch (error) { return {device_id:d.device_id,status_code:400,body:{status:'error',executed:0,
      error:{code:error.code || 'bad_request',message:error.message},delivery_state:'not_sent',automatic_replay_allowed:false,
      task_continuation:{current_resource_mutation_allowed:false,automatic_replay_allowed:false,foreground_escalation:'forbidden'}}}; }
    const required = [...new Set([...requiredWindowCapabilities(actions), ...requiredSemanticActionCapabilities(actions), ...requiredPolicyCapabilities(policy), ...(p.required_capabilities || []), ...(p.authorization_wait_ms !== undefined ? ['authorization_probe_v1'] : []), ...(actions.some(a => a.type === 'type' && a.delivery_mode === 'foreground' && a.window_id !== undefined) ? ['foreground_window_text_v1'] : [])])];
    const missing = conn ? required.filter(capability => !conn.capabilities.includes(capability)) : [];
    if (missing.length) {
      return capabilityRefusal(d.device_id, missing);
    }
    const s = hub.session(d.device_id, actions.length, t);
    if (s.rateLimited) return { device_id: d.device_id, status_code: 429, body: { error: 'rate_limited' } };

    const strictState = strictAxScope.state(conn, s.id);
    const captureState = captureOnlyScope.state(conn, s.id);
    const callId = crypto.randomUUID();
    const req = {
      call_id: callId,
      session_id: s.id,
      agent: { member_id: 'local-agent', display_name: process.env.COMPUTER_REMOTE_AGENT_NAME || 'Zylos agent' },
      ...(p.task_hint ? { task_hint: String(p.task_hint).slice(0, 200) } : {}),
      ...(p.target_app ? { target_app: String(p.target_app) } : {}),
      actions,
      ...(policy ? { interaction_policy: policy } : {}),
      ...(required.length ? { required_capabilities: required } : {}),
      screenshot_after: screenshotAfter,
      ...(p.screenshot_options && conn?.capabilities?.includes(SCREENSHOT_OPTIONS_CAPABILITY) ? { screenshot_options: p.screenshot_options } : {}),
      ...(p.authorization_wait_ms !== undefined ? { authorization_wait_ms: p.authorization_wait_ms } : {}),
    };
    const started = Date.now();
    const context = { device_id: safeId(d.device_id), call_id: callId, session_id: safeId(s.id),
      started_at: new Date(started).toISOString(), interaction_policy: policy || 'legacy_unspecified',
      client_version: safeVersion(conn?.clientVersion), client_build: conn?.clientBuild || null,
      actions: actionKinds(actions) };
    diagnostic(log, 'execute_start', context);
    const dispatchStarted = performance.now();
    const r = await hub.dispatch(d.device_id, req);
    const dispatchFinished = performance.now();
    const gatewayTiming = () => ({ validation: Math.max(0, dispatchStarted - received), dispatch_roundtrip: Math.max(0, dispatchFinished - dispatchStarted), result_processing: Math.max(0, performance.now() - dispatchFinished), total: Math.max(0, performance.now() - received) });
    const finished = Date.now();
    const timing = { finished_at: new Date(finished).toISOString(), duration_ms: Math.max(0, finished - started), gateway_timing_ms: gatewayTiming() };
    if (r.error) {
      // A lost reply may hide a completed mutation. Require a new observation
      // before resolving any more element numbers in this session.
      elementIndex.forget(strictState);
      if (r.error === 'capability_unavailable') {
        const refusal = capabilityRefusal(d.device_id, r.missing_capabilities);
        refusal.body.call_id = callId; refusal.body.gateway_timing_ms = gatewayTiming();
        diagnostic(log, 'execute_result', { ...context, ...timing, ...resultDiagnostic(refusal.body), dispatch_state: 'not_sent' });
        return refusal;
      }
      const code = r.error === 'device_timeout' ? 504 : 503;
      diagnostic(log, 'execute_result', { ...context, ...timing, ...resultDiagnostic({ status: 'error', error: { code: r.error } }),
        dispatch_state: ['not_sent', 'attempted', 'sent'].includes(r.dispatch_state) ? r.dispatch_state : null });
      return { device_id: d.device_id, status_code: code, body: { call_id: callId, session_id: s.id, error: r.error, ...(r.message ? { message: r.message } : {}), gateway_timing_ms: gatewayTiming(), ...transportFailureEvidence(r) } };
    }
    let responseInvalid = false;
    try {
      const captureResponse = r.result?.window_handle?.capture_only === true || r.result?.observation?.capture_only === true;
      if ((actions.some(a => a.capture_only === true) || captureResponse)
        && (hub.live(d.device_id) !== conn || hub.sessions.get(d.device_id)?.id !== s.id)) throw new Error('Capture-only scope changed');
      r.result = captureOnlyScope.accept(conn, s.id, actions, r.result, captureState);
    } catch { r.result = captureOnlyFailure(r.result); responseInvalid = true; }
    try {
      const strictResponse = r.result?.window_handle?.ax_read_only === true || r.result?.observation?.ax_read_only === true;
      if ((actions.some(a => a.ax_read_only === true) || strictResponse)
        && (hub.live(d.device_id) !== conn || hub.sessions.get(d.device_id)?.id !== s.id)) throw new Error('Strict observation scope changed');
      r.result = strictAxScope.accept(conn, s.id, actions, r.result, strictState);
    } catch { r.result = strictAxObservationFailure(r.result); responseInvalid = true; }
    try {
      r.result = sanitizeKeyboardDiagnosticResult(r.result, actions.filter(a => a.type === 'observe_window').at(-1)?.keyboard_diagnostics === true);
    } catch {
      // A malformed read-only sample must not publish a visual token/raster or
      // acquire provenance. Preserve existing receipt facts; never label a
      // preceding mutation as not sent or clear its resource restrictions.
      r.result = keyboardDiagnosticFailure(r.result);
      responseInvalid = true;
    }
    try {r.result=sanitizeForegroundOwnerResult(r.result,actions.length===1&&actions[0].type==='get_foreground_owner');}
    catch {r.result=foregroundOwnerFailure(r.result);responseInvalid=true;}
    const status = typeof r.result.status === 'string' ? r.result.status : 'error';
    diagnostic(log, 'execute_result', { ...context, ...timing, ...resultDiagnostic(r.result) });
    const out = { ...r.result, call_id: callId, session_id: s.id };
    // A batch cannot supply its own gateway recovery receipt.
    delete out.input_reset;
    if (postStateAppended) {
      // The appended read-only snapshot is gateway bookkeeping: report the
      // agent's own batch length. Preserve every device error and input barrier.
      if (Number.isInteger(out.executed)) out.executed = Math.min(out.executed, userActionCount);
      if (status !== 'ok' && out.executed === userActionCount && !out.ax_snapshot && !out.post_ax_snapshot) {
        out.post_state_error = out.error || { code: status };
      }
    }
    if (p.screenshot_options !== undefined) {
      const options = p.screenshot_options, shot = out.screenshot;
      out.screenshot_options_applied = !!shot && !!conn?.capabilities?.includes(SCREENSHOT_OPTIONS_CAPABILITY)
        && (!options.format || shot.mime === 'image/' + options.format)
        && (!options.max_edge || Math.max(shot.width, shot.height) <= options.max_edge);
    }
    const current = conn && hub.live(d.device_id) === conn && hub.sessions.get(d.device_id)?.id === s.id
      && strictAxScope.state(conn, s.id) === strictState;
    const recorded = current && status === 'ok' && !out.requires_observation
      && elementIndex.record(d.device_id, strictState, s.id, out);
    if (!recorded && (status !== 'ok' || out.requires_observation || p.post_state === 'ax')) elementIndex.forget(strictState);
    if (recorded && p.compact === true) {
      out.ax_text = renderAxCompact(recorded.snapshot);
      out.ax_changes = recorded.changes;
      out.element_snapshot_id = recorded.snapshot.snapshot_id ?? null;
      delete out.ax_snapshot; delete out.post_ax_snapshot;
    }
    out.gateway_timing_ms = gatewayTiming();
    // The gateway rejected malformed data the Mac returned: an upstream
    // response failure, not a request error and not retryable.
    delete out.retryable; // computed here only
    let statusCode = responseInvalid ? 502 : mapResultStatus(status, out.error?.code);
    // Explicit pause/stop evidence on a cancel keeps it user control.
    if (statusCode === 499 && (out.client_state?.paused === true || out.client_state?.stopped === true)) statusCode = 423;
    const origin = responseInvalid ? 'mac_response_invalid' : failureOrigin(statusCode);
    if (origin) out.failure_origin = origin;
    if (origin === 'mac_precondition' && preconditionRetryable(out)) out.retryable = true;
    if (origin === 'cancelled') { out.requires_observation = true; out.automatic_replay_allowed = false; }
    if (body.action === 'computer.batch' && !responseInvalid) {
      await recoverPendingInput(out, conn, d.device_id, s, strictState);
    }
    return { device_id: d.device_id, status_code: statusCode, body: out };
  }

  async function execute(body) {
    const tracked = history && body.action === 'computer.batch';
    const device = tracked ? resolveDevice(body.device).device_id : null, connection = tracked ? hub.live(device) : null;
    const scope = feedbackProvenance.scope(connection), startedAt = now();
    const result = await executeInner(body);
    if (history && ['computer.batch', 'computer.list_apps'].includes(body.action)) {
      const actions = body.action === 'computer.list_apps' ? [{ type: 'list_apps' }] : body.params?.actions;
      const persistStarted = performance.now();
      const reference = history.append(historyRecord({ deviceId: result.device_id, actions, result: result.body, app: body.params?.target_app, policy: body.params?.interaction_policy ?? 'background_preferred', verificationContext: hub.live(device) === connection && feedbackProvenance.scope(connection) === scope
        ? feedbackProvenance.context(actions,result.body,scope,startedAt) : undefined, now: now() }));
      result.body = { ...result.body, history: reference ? { history_id: reference, persisted: true, persistence_ms: Math.max(0,performance.now()-persistStarted), reference_only: true, automatic_replay_allowed: false }
        : { persisted: false, reference_only: true, error: history.error || 'history_unavailable', automatic_replay_allowed: false } };
    }
    return result;
  }

  async function fileRequest(body) {
    const started = performance.now();
    const result = await files(body);
    const type = { roots: 'file_roots', list: 'file_list', stat: 'file_stat' }[body.op];
    const upload = ['upload_commit', 'upload_abort'].includes(body.op) || body.op === 'upload_begin' && result.status_code !== 200;
    if (history && (type || upload)) {
      const action = upload ? { type: 'file_upload', operation: { upload_begin: 'begin', upload_commit: 'commit', upload_abort: 'abort' }[body.op] } : { type };
      const reference = history.append(historyRecord({ deviceId: result.device_id, actions: [action], result: { ...result.body, gateway_timing_ms: { total: Math.max(0,performance.now()-started) } }, now: now() }));
      result.body = { ...result.body, history: reference ? { history_id: reference, persisted: true, reference_only: true, automatic_replay_allowed: false }
        : { persisted: false, reference_only: true, error: history.error || 'history_unavailable', automatic_replay_allowed: false } };
    }
    return result;
  }

  // Computer Use Brain (docs/brain.md). Model is config-gated: without
  // COMPUTER_REMOTE_BRAIN_MODEL only the fast path runs.
  const brainModelConfig = brainModel === undefined ? coreModelConfig(process.env) : null;
  const brainUserTimeout = Number(process.env.COMPUTER_REMOTE_BRAIN_USER_TIMEOUT_MS);
  const brain = createBrainService({ resolveDevice, execute, log, now,
    model: brainModel !== undefined ? brainModel : brainModelConfig ? createCoreModel(brainModelConfig) : null,
    limits: Number.isFinite(brainUserTimeout) && brainUserTimeout > 0 ? { userTimeoutMs: brainUserTimeout } : {} });

  async function brainRoute(req, res, p) {
    if (req.method === 'POST' && p === '/v1/brain/tasks') return sendJSON(res, 200, brain.start(await readJSON(req, 16 * 1024)));
    const m = p.match(/^\/v1\/brain\/tasks\/([A-Za-z0-9-]{1,64})(\/stop|\/answer)?$/);
    if (!m) return sendJSON(res, 404, { error: 'not_found' });
    if (req.method === 'GET' && !m[2]) return sendJSON(res, 200, brain.get(m[1]));
    if (req.method === 'POST' && m[2] === '/stop') return sendJSON(res, 200, await brain.stop(m[1]));
    if (req.method === 'POST' && m[2] === '/answer') return sendJSON(res, 200, brain.answer(m[1], await readJSON(req, 4096)));
    return sendJSON(res, 404, { error: 'not_found' });
  }

  const server = http.createServer(async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress) || hasProxyHeaders(req.headers)) {
      return sendJSON(res, 403, { error: 'forbidden', message: 'agent lane is loopback-only and refuses proxied requests' });
    }
    if (!tokenOK(req, token)) return sendJSON(res, 401, { error: 'unauthorized' });
    let p;
    try { p = new URL(req.url, 'http://x').pathname; } catch { p = ''; }
    try {
      if (req.method === 'GET' && p === '/v1/authorization-events') return sendJSON(res, 200, hub.grantEvents.snapshot());
      if (req.method === 'GET' && p === '/v1/health') return sendJSON(res, 200, { ok: true });
      if (p === '/v1/brain/tasks' || p.startsWith('/v1/brain/tasks/')) return await brainRoute(req, res, p);
      if (req.method === 'GET' && p === '/v1/diagnostics') return sendJSON(res, 200,
        await updaterDiagnostics(validateDiagnosticsQuery(new URL(req.url, 'http://x').searchParams)));
      if (req.method === 'GET' && (p === '/v1/client-history' || p === '/v1/client-history/detail')) {
        const detail = p.endsWith('/detail');
        const { device, limit, app, historyId } = validateClientHistoryQuery(new URL(req.url, 'http://x').searchParams, detail);
        const deviceId = resolveDevice(device).device_id;
        const query = detail ? { history_id: historyId } : { limit, ...(app ? { app } : {}) };
        const { result, error } = await hub.dispatch(deviceId,
          { call_id: crypto.randomUUID(), ...query }, 'history.request');
        if (error) return sendJSON(res, error === 'capability_unavailable' ? 409 : 503, { error });
        if (result?.status === 'error') {
          const code = result.error?.code;
          if (code === 'history_access_denied') return sendJSON(res, 403, { error: code });
          if (code === 'history_unavailable') return sendJSON(res, 503, { error: code });
          if (detail && code === 'history_record_not_found') return sendJSON(res, 404, { error: code });
        }
        const payload = detail ? sanitizeClientHistoryDetail(result, historyId) : sanitizeClientHistory(result, limit, app);
        if (!payload) return sendJSON(res, 502, { error: 'invalid_client_history_result' });
        return sendJSON(res, 200, { device_id: deviceId, [detail ? 'call' : 'calls']: payload,
          reference_only: true, automatic_replay_allowed: false, requires_fresh_observation: true });
      }
      if (req.method === 'GET' && p === '/v1/history') {
        const query = validateHistoryQuery(new URL(req.url, 'http://x').searchParams);
        const device = resolveDevice(query.device).device_id;
        if (!history) return sendJSON(res, 503, { error: 'history_unavailable' });
        const calls = history.query({ ...query, device });
        return sendJSON(res, 200, { device_id: device, calls, method_summary:summarizeHistory(calls), reference_only: true, automatic_replay_allowed: false, requires_fresh_observation: true, effect_verification: 'agent_attestation_with_validated_provenance_not_server_semantic_verification' });
      }
      if (req.method === 'POST' && p === '/v1/history/feedback') {
        const body = validateEffectFeedback(await readJSON(req,4096));
        const device = resolveDevice(body.device).device_id, connection = hub.live(device);
        if (!connection) return sendJSON(res,503,{error:'device_offline'});
        if (!feedbackReady(connection)) return sendJSON(res,409,{error:'client_not_ready'});
        if (!history) return sendJSON(res,503,{error:'history_unavailable'});
        const record = history.recordFeedback({...body,device},feedbackProvenance.scope(connection));
        return sendJSON(res,200,{device_id:device,record,reference_only:true,automatic_replay_allowed:false,requires_fresh_observation:true});
      }
      if (enrollment && p === '/v1/workspace-enrollment') {
        if (req.method === 'POST') return sendJSON(res, 200, enrollment.issue(await readJSON(req, 4096)));
        if (req.method === 'GET') {
          const params = new URL(req.url, 'http://x').searchParams;
          return sendJSON(res, 200, enrollment.status({
            connection_id: params.get('connection_id'), request_id: params.get('request_id'),
          }));
        }
      }
      if (enrollment && req.method === 'GET' && p === '/v1/workspace-enrollment/wait-online') {
        const params = new URL(req.url, 'http://x').searchParams;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once('close', cancel);
        try {
          const status = await enrollment.waitOnline({
            connection_id: params.get('connection_id'), request_id: params.get('request_id'),
          }, controller.signal);
          if (!controller.signal.aborted) return sendJSON(res, 200, status);
        } catch (err) {
          if (!controller.signal.aborted) throw err;
        } finally {
          res.off('close', cancel);
        }
        return;
      }
      if (enrollment && req.method === 'GET' && p === '/v1/workspace-enrollment/unpair-reports') {
        const params = new URL(req.url, 'http://x').searchParams;
        return sendJSON(res, 200, enrollment.unpairReports(params.get('after_connection_id')));
      }
      if (enrollment && req.method === 'POST' && p === '/v1/workspace-enrollment/unpair-reports/ack') {
        return sendJSON(res, 200, enrollment.acknowledgeUnpair(await readJSON(req, 4096)));
      }
      if (enrollment && req.method === 'POST' && p === '/v1/workspace-enrollment/revoke') {
        return sendJSON(res, 200, enrollment.revoke(await readJSON(req, 4096)));
      }
      if (enrollment && req.method === 'POST' && p === '/v1/workspace-enrollment/discard') {
        return sendJSON(res, 200, enrollment.discard(await readJSON(req, 4096)));
      }
      if (req.method === 'GET' && p === '/v1/devices') return sendJSON(res, 200, { devices: store.list().map(deviceView) });
      if (req.method === 'POST' && p === '/v1/pair-code') {
        const body = await readJSON(req, MAX_BODY);
        const c = codes.create(now(), String(body.name || '').slice(0, 120));
        log.info(`pair-code: issued (expires ${c.expires_at})`);
        return sendJSON(res, 200, { ...c, ttl_s: Math.round(cfg.pairingTtlMs / 1000) });
      }
      if (req.method === 'POST' && p === '/v1/exec') return sendJSON(res, 200, await commands(await readJSON(req, 512 * 1024)));
      if (req.method === 'POST' && p === '/v1/files') return sendJSON(res, 200, await fileRequest(await readJSON(req, 96 * 1024)));
      if (req.method === 'POST' && p === '/v1/execute') return sendJSON(res, 200, await execute(await readJSON(req, MAX_BODY)));
      if (req.method === 'POST' && p === '/v1/unpair') {
        const body = await readJSON(req, MAX_BODY);
        const d = store.get(String(body.device || ''));
        if (!d) return sendJSON(res, 404, { error: 'unknown_device' });
        store.remove(d.device_id, now());
        hub.kick(d.device_id, CLOSE_UNPAIRED, 'unpaired');
        log.info(`unpair: device ${d.device_id} removed by agent`);
        return sendJSON(res, 200, { ok: true, device_id: d.device_id });
      }
      return sendJSON(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err.status) return sendJSON(res, err.status, { error: err.code || err.message, message: err.message });
      log.error(`agent-lane: ${req.method} ${p} failed: ${err.message}`);
      return sendJSON(res, 500, { error: 'internal' });
    }
  });
  return { server, brain };
}
