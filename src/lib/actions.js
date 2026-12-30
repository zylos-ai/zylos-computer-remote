import { focusTailFeedbackSnapshot } from './effect-feedback.js';
import { AX_PAGE_ACTIONS, isAxPageAction, validateAxPageRequest, requiredSemanticActionCapabilities } from './semantic-action-contract.js';
import { sanitizeCaptureOnlyResult } from './capture-only.js';
import { sanitizeStrictAxObservationResult } from './strict-ax-observation.js';
import { sanitizeKeyboardDiagnosticResult } from './keyboard-diagnostics-result.js';
import {sanitizeForegroundOwnerResult} from './foreground-owner-result.js';
import { exactCaptureMetadata, exactCaptureFailure, exactCaptureDiagnostics } from './exact-capture-metadata.js';
// Agent-side action normalization and result interpretation. Copied (not
// imported) from zylos-openmax-computer-use src/cli/computer.js so both
// surfaces accept the same shapes: wire-protocol §6 actions pass through, and
// Claude computer-tool names (left_click + coordinate, key "cmd+s",
// scroll_direction, ...) are mapped onto them.

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { validateElementFields, validateScreenshotOptions } from './compact-observe.js';
import { maskedCaptureMetadata } from './masked-capture-metadata.js';
import { zylosDir } from './config.js';
import path from 'node:path';
import { WINDOW_ACTIONS, normalizeWindowAction, requiredWindowCapabilities, rejectUnboundScrollPosition } from './window-actions.js';
import { interactionPolicy, safeNativeOutcomes, safePhaseTiming, keyboardTimingSteps } from './diagnostics.js';

export const MAX_BATCH = 10;
export const MAX_WAIT_MS = 5000;
const SHOT_TTL_MS = 30 * 60 * 1000;
const MAX_SCREENSHOT_BYTES = 12 << 20;

function bad(message) { return Object.assign(new Error(message), { status: 400 }); }

const KEY_ALIASES = {
  command: 'cmd', super: 'cmd', meta: 'cmd', win: 'cmd', '⌘': 'cmd',
  control: 'ctrl', option: 'alt', opt: 'alt',
  return: 'enter', escape: 'esc', page_up: 'pageup', page_down: 'pagedown',
};

export function normalizeKeys(keys) {
  const list = Array.isArray(keys) ? keys : String(keys ?? '').split('+');
  const out = list.map((k) => String(k).trim()).filter(Boolean).map((k) => {
    const lower = k.toLowerCase();
    return KEY_ALIASES[lower] ?? lower;
  });
  if (!out.length) throw bad('keypress needs keys, e.g. ["cmd","s"] or "cmd+s"');
  return out;
}

function xy(a, i) {
  let x = a.x; let y = a.y;
  if (Array.isArray(a.coordinate)) [x, y] = a.coordinate;
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw bad(`actions[${i}] (${a.type || a.action}) needs x,y (pixels of the latest screenshot)`);
  return { x: Math.round(x), y: Math.round(y) };
}

function backgroundClick(a, i, type) {
  if (!Number.isInteger(a.pid) || a.pid <= 0) throw bad(`actions[${i}] ${type} needs a positive pid`);
  if (!Number.isInteger(a.window_id) || a.window_id <= 0) throw bad(`actions[${i}] ${type} needs a positive CGWindowID`);
  if (a.bundle_id !== undefined && (typeof a.bundle_id !== 'string' || !a.bundle_id)) {
    throw bad(`actions[${i}] ${type} bundle_id must be a non-empty string`);
  }
  const button = a.button || 'left';
  if (!['left', 'right', 'middle'].includes(button)) throw bad(`actions[${i}] ${type} button must be left|right|middle`);
  return {
    type,
    ...xy(a, i),
    ...(a.bundle_id ? { bundle_id: a.bundle_id } : {}),
    pid: a.pid,
    window_id: a.window_id,
    button,
  };
}

function backgroundTarget(a, i, type) {
  if (!Number.isInteger(a.pid) || a.pid <= 0) throw bad(`actions[${i}] ${type} needs a positive pid`);
  if (!Number.isInteger(a.window_id) || a.window_id <= 0) throw bad(`actions[${i}] ${type} needs a positive CGWindowID`);
  if (a.bundle_id !== undefined && (typeof a.bundle_id !== 'string' || !a.bundle_id)) throw bad(`actions[${i}] ${type} bundle_id must be a non-empty string`);
  return { ...(a.bundle_id ? { bundle_id: a.bundle_id } : {}), pid: a.pid, window_id: a.window_id };
}

const SCROLL_STEP = 1; // one notch per scroll_amount unit; down/right positive

const EXPECT_FIELDS = new Set([
  'role', 'subrole', 'title', 'label', 'bundle_id', 'pid', 'window_id', 'cg_window_id',
  'enabled', 'focused', 'selected', 'expanded', 'checked',
  'title_contains', 'label_contains', 'numeric_value', 'numeric_value_not',
]);

function normalizeExpect(a, i) {
  if (a.expect === undefined) return {};
  const raw = a.expect;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad(`actions[${i}].expect must be an object`);
  const match = raw.match;
  if (!match || typeof match !== 'object' || Array.isArray(match)) throw bad(`actions[${i}].expect.match must be an object`);
  const entries = Object.entries(match);
  if (entries.length < 1 || entries.length > 8) throw bad(`actions[${i}].expect.match needs 1..8 fields`);
  for (const [key, value] of entries) {
    if (!EXPECT_FIELDS.has(key) || !['string', 'number', 'boolean'].includes(typeof value)) throw bad(`actions[${i}].expect.match has unsupported field ${key}`);
    if (key.endsWith('_contains') && (typeof value !== 'string' || !value)) throw bad(`actions[${i}].expect.match.${key} must be a non-empty string`);
  }
  const expect = { match: Object.fromEntries(entries) };
  if (raw.value_equals !== undefined) {
    if (typeof raw.value_equals !== 'string') throw bad(`actions[${i}].expect.value_equals must be a string`);
    expect.value_equals = raw.value_equals;
  }
  if (raw.exists === false) expect.exists = false;
  if (raw.timeout_ms !== undefined) {
    if (!Number.isFinite(raw.timeout_ms)) throw bad(`actions[${i}].expect.timeout_ms must be finite`);
    expect.timeout_ms = Math.max(0, Math.min(5000, Math.trunc(raw.timeout_ms)));
  }
  if (raw.poll_ms !== undefined) {
    if (!Number.isFinite(raw.poll_ms)) throw bad(`actions[${i}].expect.poll_ms must be finite`);
    expect.poll_ms = Math.max(50, Math.min(1000, Math.trunc(raw.poll_ms)));
  }
  return { expect };
}

function normalizeUntil(a, i) {
  if (a.until === undefined) return {};
  if (!a.until || typeof a.until !== 'object' || Array.isArray(a.until)) throw bad(`actions[${i}].until must be an object`);
  const until = normalizeExpect({ expect: a.until }, i).expect;
  return {
    until,
    ...(typeof a.bundle_id === 'string' && a.bundle_id ? { bundle_id: a.bundle_id } : {}),
    ...(Number.isInteger(a.pid) && a.pid > 0 ? { pid: a.pid } : {}),
    ...((typeof a.window_id === 'string' && a.window_id) || (Number.isInteger(a.window_id) && a.window_id >= 0) ? { window_id: a.window_id } : {}),
    ...(Number.isFinite(a.poll_ms) ? { poll_ms: Math.max(50, Math.min(1000, Math.trunc(a.poll_ms))) } : {}),
  };
}

export function normalizeAction(a, i = 0) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw bad(`actions[${i}] must be an object`);
  const t = a.type || a.action;
  rejectUnboundScrollPosition({ ...a, type: t });
  if (Object.hasOwn(a, 'visual_feedback') && !['observe_window', 'act_window'].includes(t)) throw bad('visual_feedback is only supported by observe_window and act_window');
  if (Object.hasOwn(a, 'input_method')) throw bad('input_method belongs inside a bound act_window action');
  if (Object.hasOwn(a, 'scroll_unit')) throw bad('scroll_unit is supported only on a bound act_window scroll action');
  if (t !== 'act_window' && Object.hasOwn(a.action || {}, 'scroll_unit')) throw bad('scroll_unit is supported only on a bound act_window scroll action');
  if (Object.hasOwn(a, 'capture_only') && !['get_window', 'observe_window'].includes(t)) throw bad('capture_only is only supported by get_window and observe_window');
  if (Object.hasOwn(a, 'ax_read_only') && !['get_window', 'observe_window'].includes(t)) throw bad('ax_read_only is only supported by get_window and observe_window');
  if (Object.hasOwn(a, 'element')) {
    validateElementFields(a, i);
    // Element-indexed addressing: the gateway maps the index onto the ref of
    // the latest AX snapshot in this session (see compact-observe.js).
    if (!Number.isInteger(a.element) || a.element < 0) throw bad(`actions[${i}].element must be a non-negative integer`);
    const base = { element: a.element, ...normalizeExpect(a, i), ...(Number.isInteger(a.snapshot_id) ? { snapshot_id: a.snapshot_id } : {}) };
    switch (t) {
      case 'click': case 'left_click': return { type: 'click', ...base };
      case 'ax_action': return { type: 'ax_action', ...base, action: a.ax_action ?? a.name ?? (a.type ? a.action : undefined) ?? 'press' };
      case 'type': case 'ax_type':
        if (typeof a.text !== 'string' || a.text === '') throw bad(`actions[${i}] type needs non-empty text`);
        return { type: 'type', ...base, text: a.text };
      case 'ax_set_value':
        if (typeof a.value !== 'string') throw bad(`actions[${i}] ax_set_value needs value`);
        return { type: 'ax_set_value', ...base, value: a.value };
      default: throw bad(`actions[${i}] ${t} does not accept element; use click, type, ax_action or ax_set_value`);
    }
  }
  if (WINDOW_ACTIONS.has(t)) return normalizeWindowAction({ ...a, type: t });
  switch (t) {
    case 'screenshot': return { type: 'screenshot' };
    case 'click': return { type: 'click', ...xy(a, i), button: a.button || 'left' };
    case 'background_click': return { ...backgroundClick(a, i, 'background_click'), ...normalizeExpect(a, i) };
    case 'background_double_click': return { ...backgroundClick(a, i, 'background_double_click'), ...normalizeExpect(a, i) };
    case 'background_move': return { type: t, ...xy(a, i), ...backgroundTarget(a, i, t) };
    case 'background_drag': {
      if (!Array.isArray(a.path) || a.path.length !== 2) throw bad(`actions[${i}] background_drag needs exactly two path points`);
      return { type: t, path: a.path.map((point, j) => xy(point, `${i}].path[${j}`)), ...backgroundTarget(a, i, t), button: a.button || 'left', ...normalizeExpect(a, i) };
    }
    case 'background_scroll': {
      const target = backgroundTarget(a, i, t);
      const p = xy(a, i);
      const scroll_x = Number(a.scroll_x) || 0; const scroll_y = Number(a.scroll_y) || 0;
      if (!scroll_x && !scroll_y) throw bad(`actions[${i}] background_scroll needs non-zero scroll_x or scroll_y`);
      return { type: t, ...p, ...target, scroll_x, scroll_y, ...normalizeExpect(a, i) };
    }
    case 'background_keypress': return { type: t, ...backgroundTarget(a, i, t), keys: normalizeKeys(a.keys ?? a.text), ...normalizeExpect(a, i) };
    case 'background_type': {
      if (typeof a.text !== 'string' || !a.text) throw bad(`actions[${i}] background_type needs non-empty text`);
      return { type: t, ...backgroundTarget(a, i, t), text: a.text, ...normalizeExpect(a, i) };
    }
    case 'ax_click': return { type: 'ax_click', ...xy(a, i) };
    case 'ax_inspect': {
      if (a.ref) throw bad(`actions[${i}] ax_inspect acquires a ref and does not accept ref`);
      return Number.isFinite(a.x) || Array.isArray(a.coordinate) ? { type: 'ax_inspect', ...xy(a, i) } : { type: 'ax_inspect' };
    }
    case 'ax_snapshot': {
      if (a.bundle_id !== undefined && (typeof a.bundle_id !== 'string' || !a.bundle_id)) {
        throw bad(`actions[${i}] ax_snapshot bundle_id must be a non-empty string`);
      }
      if (a.pid !== undefined && (!Number.isInteger(a.pid) || a.pid <= 0)) {
        throw bad(`actions[${i}] ax_snapshot pid must be a positive integer`);
      }
      if (a.window_id !== undefined && (typeof a.window_id !== 'string' || !a.window_id)) {
        throw bad(`actions[${i}] ax_snapshot window_id must be a non-empty AX window id`);
      }
      return {
        type: 'ax_snapshot',
        max_depth: Number.isInteger(a.max_depth) ? Math.max(0, Math.min(32, a.max_depth)) : 5,
        max_nodes: Number.isInteger(a.max_nodes) ? Math.max(1, Math.min(1024, a.max_nodes)) : 128,
        ...(a.bundle_id ? { bundle_id: a.bundle_id } : {}),
        ...(Number.isInteger(a.pid) ? { pid: a.pid } : {}),
        ...(a.window_id ? { window_id: a.window_id } : {}),
        ...(Number.isFinite(a.timeout_ms) ? { timeout_ms: Math.max(100, Math.min(8000, Math.trunc(a.timeout_ms))) } : {}),
      };
    }
    case 'list_windows': {
      if (a.bundle_id !== undefined && (typeof a.bundle_id !== 'string' || !a.bundle_id)) {
        throw bad(`actions[${i}] list_windows bundle_id must be a non-empty string`);
      }
      return { type: 'list_windows', ...(a.bundle_id ? { bundle_id: a.bundle_id } : {}) };
    }
    case 'ax_action': {
      if (typeof a.ref !== 'string' || !a.ref) throw bad(`actions[${i}] ax_action needs ref`);
      // `action` is also accepted as the top-level type alias.  When callers
      // provide an explicit `type: "ax_action"`, preserve their wire-level
      // `action: "focus"` instead of silently falling back to `press`.
      const action = a.ax_action || a.name || (a.type === 'ax_action' ? a.action : null) || 'press';
      if (!['press', 'focus', 'show_menu', 'confirm', 'cancel', 'increment', 'decrement', ...AX_PAGE_ACTIONS].includes(action)) throw bad(`actions[${i}] ax_action has unsupported action`);
      if (isAxPageAction(action)) {
        validateAxPageRequest({ ...a, type: 'ax_action', action });
        return { type: 'ax_action', ref: a.ref, action,
          ...(a.bundle_id !== undefined ? { bundle_id: a.bundle_id } : {}),
          ...(a.pid !== undefined ? { pid: a.pid } : {}),
          ...(a.window_id !== undefined ? { window_id: a.window_id } : {}), ...normalizeExpect(a, i) };
      }
      return { type: 'ax_action', ref: a.ref, action };
    }
    case 'ax_set_value': {
      if (typeof a.value !== 'string') throw bad(`actions[${i}] ax_set_value needs value`);
      const target = typeof a.ref === 'string' && a.ref ? { ref: a.ref } : Number.isFinite(a.x) || Array.isArray(a.coordinate) ? xy(a, i) : {};
      return { type: 'ax_set_value', ...target, value: a.value };
    }
    case 'ax_type': {
      if (typeof a.text !== 'string' || a.text === '') throw bad(`actions[${i}] ax_type needs non-empty text`);
      return { type: 'ax_type', ...(typeof a.ref === 'string' && a.ref ? { ref: a.ref } : {}), text: a.text };
    }
    case 'left_click': return { type: 'click', ...xy(a, i), button: 'left' };
    case 'right_click': return { type: 'click', ...xy(a, i), button: 'right' };
    case 'middle_click': return { type: 'click', ...xy(a, i), button: 'middle' };
    case 'double_click': return { type: 'double_click', ...xy(a, i) };
    case 'move': case 'mouse_move': return { type: 'move', ...xy(a, i) };
    case 'drag': {
      if (!Array.isArray(a.path) || a.path.length < 2) throw bad(`actions[${i}] drag needs path:[{x,y},{x,y},...]`);
      return { type: 'drag', path: a.path.map((p, j) => xy(p, `${i}].path[${j}`)) };
    }
    case 'left_click_drag': {
      if (!Array.isArray(a.start_coordinate)) throw bad(`actions[${i}] left_click_drag needs start_coordinate and coordinate`);
      return { type: 'drag', path: [xy({ coordinate: a.start_coordinate }, i), xy(a, i)] };
    }
    case 'scroll': {
      const p = xy(a, i);
      if (a.scroll_direction) {
        const n = (Number.isFinite(a.scroll_amount) ? a.scroll_amount : 3) * SCROLL_STEP;
        const d = { up: [0, -n], down: [0, n], left: [-n, 0], right: [n, 0] }[a.scroll_direction];
        if (!d) throw bad(`actions[${i}] scroll_direction must be up|down|left|right`);
        return { type: 'scroll', ...p, scroll_x: d[0], scroll_y: d[1] };
      }
      return { type: 'scroll', ...p, scroll_x: Number(a.scroll_x) || 0, scroll_y: Number(a.scroll_y) || 0 };
    }
    case 'keypress': return { type: 'keypress', keys: normalizeKeys(a.keys ?? a.text) };
    case 'key': return { type: 'keypress', keys: normalizeKeys(a.keys ?? a.text) };
    case 'type': {
      if (typeof a.text !== 'string' || a.text === '') throw bad(`actions[${i}] type needs non-empty text`);
      if (a.mode !== undefined && !['insert', 'replace'].includes(a.mode)) throw bad(`actions[${i}] type mode must be insert|replace`);
      if (a.delivery_mode !== undefined && !['auto', 'foreground'].includes(a.delivery_mode)) throw bad(`actions[${i}] type delivery_mode must be auto|foreground`);
      if (a.ref !== undefined && (typeof a.ref !== 'string' || !a.ref)) throw bad(`actions[${i}] type ref must be a non-empty string`);
      if (a.bundle_id !== undefined && (typeof a.bundle_id !== 'string' || !a.bundle_id)) throw bad(`actions[${i}] type bundle_id must be a non-empty string`);
      if (a.pid !== undefined && (!Number.isInteger(a.pid) || a.pid <= 0)) throw bad(`actions[${i}] type pid must be a positive integer`);
      if (a.window_id !== undefined && (!Number.isInteger(a.window_id) || a.window_id <= 0)) throw bad(`actions[${i}] type window_id must be a positive CGWindowID`);
      return {
        type: 'type', text: a.text,
        ...(a.mode ? { mode: a.mode } : {}),
        ...(a.delivery_mode ? { delivery_mode: a.delivery_mode } : {}),
        ...(a.ref ? { ref: a.ref } : {}),
        ...(a.bundle_id ? { bundle_id: a.bundle_id } : {}),
        ...(Number.isInteger(a.pid) ? { pid: a.pid } : {}),
        ...(Number.isInteger(a.window_id) ? { window_id: a.window_id } : {}),
        ...normalizeExpect(a, i),
      };
    }
    case 'wait': {
      const ms = a.ms ?? (Number.isFinite(a.duration) ? a.duration * 1000 : undefined);
      if (!Number.isFinite(ms) || ms < 0 || ms > MAX_WAIT_MS) throw bad(`actions[${i}] wait needs ms in 0..${MAX_WAIT_MS}`);
      if (a.bundle_id !== undefined && (typeof a.bundle_id !== 'string' || !a.bundle_id)) throw bad(`actions[${i}] wait bundle_id must be a non-empty string`);
      if (a.pid !== undefined && (!Number.isInteger(a.pid) || a.pid <= 0)) throw bad(`actions[${i}] wait pid must be a positive integer`);
      if (a.window_id !== undefined && !((typeof a.window_id === 'string' && a.window_id) || (Number.isInteger(a.window_id) && a.window_id >= 0))) throw bad(`actions[${i}] wait window_id must be a semantic window id or CGWindowID`);
      if (a.poll_ms !== undefined && !Number.isFinite(a.poll_ms)) throw bad(`actions[${i}] wait poll_ms must be finite`);
      return { type: 'wait', ms: Math.round(ms), ...normalizeUntil(a, i) };
    }
    case 'focus_app': {
      if (!a.bundle_id) throw bad(`actions[${i}] focus_app needs bundle_id (see computer.js apps)`);
      return { type: 'focus_app', bundle_id: a.bundle_id };
    }
    default:
      throw bad(`actions[${i}]: unsupported type "${t}"`);
  }
}

export function buildBatchParams(p) {
  if (p.target_app !== undefined && (typeof p.target_app !== 'string' || !p.target_app.trim())) {
    throw bad('target_app must be a non-empty string');
  }
  const actions = p.actions;
  if (!Array.isArray(actions) || actions.length === 0) throw bad('actions must be a non-empty array');
  if (actions.length > MAX_BATCH) throw bad(`at most ${MAX_BATCH} actions per call - split the batch`);
  const normalized = actions.map(normalizeAction);
  if(normalized.some(a=>a.type==='get_foreground_owner')) {
    if(normalized.length!==1||p.target_app!==undefined||p.screenshot_after!==false
      ||(p.authorization_wait_ms!==undefined&&p.authorization_wait_ms!==0))
      throw bad('get_foreground_owner requires one action, no target_app, screenshot_after:false and no authorization wait');
  }
  for (let i = 0; i < normalized.length; i += 1) {
    if (['background_click', 'background_double_click', 'background_move', 'background_drag', 'background_scroll', 'background_keypress', 'background_type'].includes(normalized[i].type)
      && !normalized[i].bundle_id && !p.target_app) {
      throw bad(`actions[${i}] ${normalized[i].type} needs bundle_id or target_app`);
    }
  }
  const required = [...new Set([...requiredWindowCapabilities(normalized), ...requiredSemanticActionCapabilities(normalized), ...(normalized.some(a => a.type === 'type' && a.delivery_mode === 'foreground' && a.window_id !== undefined) ? ['foreground_window_text_v1'] : [])])];
  const out = { actions: normalized, ...(required.length ? { required_capabilities: required } : {}) };
  const policy = interactionPolicy(p.interaction_policy);
  if (policy !== undefined) out.interaction_policy = policy;
  if (p.target_app !== undefined) out.target_app = p.target_app;
  if (p.task_hint) out.task_hint = String(p.task_hint);
  if (p.screenshot_after === false) out.screenshot_after = false;
  if (p.post_state !== undefined) {
    if (!['ax', 'none'].includes(p.post_state)) throw bad('post_state must be ax|none');
    out.post_state = p.post_state;
  }
  if (p.compact !== undefined) {
    if (typeof p.compact !== 'boolean') throw bad('compact must be a boolean');
    out.compact = p.compact;
  }
  if (p.screenshot_options !== undefined) {
    const err = validateScreenshotOptions(p.screenshot_options);
    if (err) throw bad(err);
    out.screenshot_options = p.screenshot_options;
  }
  if (p.authorization_wait_ms !== undefined) {
    if (!Number.isInteger(p.authorization_wait_ms) || p.authorization_wait_ms < 0 || p.authorization_wait_ms > 60000) throw bad('authorization_wait_ms must be an integer from 0 to 60000');
    out.authorization_wait_ms = p.authorization_wait_ms;
    out.required_capabilities = [...new Set([...(out.required_capabilities || []), 'authorization_probe_v1'])];
  }
  return out;
}

const GUIDANCE = {
  ambiguous_target: 'Multiple targets match. If read-only recovery is permitted, inspect error.details.window_candidates or use list_windows for the intended bundle. For a uniquely verified window use get_window with bundle_id, pid and window_id. For ambiguous elements obtain a fresh AX snapshot. Never guess or choose the first match. If still ambiguous, leave the target untouched. Do not replay input.',
  stale_target: 'Discard stale IDs, handles, references and coordinates. If read-only recovery is permitted, rediscover the intended target with list_windows, bind its current pid and window_id with get_window and observe it again. Do not replay input or clear unresolved delivery or cleanup.',
  stale_handle: 'Discard the expired handle. If read-only recovery is permitted, get_window for the verified current target and observe_window with its new handle. Do not replay input or clear unresolved delivery or cleanup.',
  screen_locked: 'Screen is locked（屏幕已锁定）. Wait for the owner to unlock the Mac locally, then bind and observe the target again. Do not unlock automatically or replay input.',
  device_offline: 'The Mac is offline (menu-bar app closed, Mac asleep, or no network). Do not retry in a loop; tell the owner and ask them to open Coco Computer Use.',
  device_timeout: 'Delivery and cleanup may be unknown. Do not replay the mutation or infer Pause. Inspect fresh state read-only; block the conflicting write resource until its outcome is known.',
  delivery_uncertain: 'Input may already have reached the target. Do not repeat it or switch input routes. Inspect the exact target and expected effect read-only; unresolved delivery or cleanup keeps that resource blocked.',
  capture_geometry_mismatch: 'Capture-to-window geometry did not match. Rebind and observe the exact current window or sheet; do not reuse old pixels or coordinates.',
  rate_limited: 'Too many actions this minute. Wait ~60s or batch fewer, larger steps.',
  denied_by_user: 'The owner rejected this action on the Mac. Do not retry it; ask the owner how to proceed or change plan.',
  needs_app_grant: 'The target app is not authorized yet; the owner was asked on the Mac. Tell the owner, wait for them to allow it, then retry once.',
  blocked_by_policy: 'This action is blocked by local policy. Check the target, secure fields and any protected foreground app. Do not retry, change focus or bypass protection. Wait for the owner and observe again before planning new input.',
  paused: 'The owner paused or stopped Computer Use. Do not auto-Resume; wait for explicit user recovery.',
  cancelled: 'The call was cancelled (session end, permission loss, disconnect or local cancel); not a Mac failure and not proof of an owner pause. Some input may have landed: observe and verify the effect before re-planning. Do not replay automatically.',
  cancelled_after_delivery: 'Cancelled after input was delivered. Observe and verify the effect before re-planning. Do not replay automatically.',
  stale_element_index: 'Rejected locally by the gateway before dispatch (not a Mac failure). Observe again and use the new element numbers; do not replay automatically.',
  batch_target_required: 'Rejected locally before dispatch; no step ran. Give the later type a window_id or element index, or split the batch and observe the new target first.',
  error: 'The Mac failed to run the action. Take a fresh screenshot and re-plan; do not repeat blindly.',
  invalid_actions: 'The batch was rejected as invalid; fix the actions per the message.',
};

export function screenshotDir() {
  if (process.env.COMPUTER_REMOTE_SHOT_DIR) return process.env.COMPUTER_REMOTE_SHOT_DIR;
  // Core exec starts the CLI in the host-visible share. Inside the sandbox
  // ZYLOS_DIR is /zylos, while the share keeps its original host path.
  const suffix = path.join('workspace', 'share', 'computer-remote');
  const cwd = process.cwd();
  const share = cwd.endsWith(path.sep + suffix) ? cwd : path.join(zylosDir(), suffix);
  return path.join(share, 'screenshots');
}

function pruneOldShots(dir, now = Date.now()) {
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!/^shot-\d+-[A-Za-z0-9_-]+\.(png|jpg)$/.test(f)) continue;
      const fp = path.join(dir, f);
      try { if (now - fs.lstatSync(fp).mtimeMs > SHOT_TTL_MS) fs.unlinkSync(fp); } catch { /* ignore */ }
    }
  } catch { /* dir missing */ }
}

export function saveScreenshot(shot, callId) {
  const dir = screenshotDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw bad('refusing a symlink as the screenshot directory');
  pruneOldShots(dir);
  const ext = /jpe?g/i.test(shot.mime || '') ? 'jpg' : 'png';
  const safeId = String(callId || 'shot').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'shot';
  const file = path.join(dir, `shot-${Date.now()}-${safeId}-${randomUUID()}.${ext}`);
  if (typeof shot.b64 !== 'string') throw bad('screenshot payload is missing');
  const bytes = Buffer.from(shot.b64, 'base64');
  if (bytes.length > MAX_SCREENSHOT_BYTES) throw bad(`screenshot exceeds ${MAX_SCREENSHOT_BYTES} bytes`);
  fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
  return file;
}

/** Turn the execute envelope {status_code, body} into the agent-facing result. */
export function interpretExecute(data, { save = saveScreenshot, captureBackend, keyboardDiagnostics = false, foregroundOwner = false, strictAx = {}, captureOnly = {} } = {}) {
  const statusCode = Number(data?.status_code) || 0;
  let body = data?.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = { error: body }; } }
  body = body && typeof body === 'object' ? body : {};
  body = sanitizeCaptureOnlyResult(body, captureOnly);
  body = sanitizeStrictAxObservationResult(body, strictAx);
  body = sanitizeKeyboardDiagnosticResult(body, keyboardDiagnostics);
  body = sanitizeForegroundOwnerResult(body, foregroundOwner);

  const status = body.status || (typeof body.error === 'string' ? body.error : null) || (statusCode === 200 ? 'ok' : 'error');
  const out = { ok: statusCode === 200 && status === 'ok', status_code: statusCode, status };
  if (body.executed !== undefined) out.executed = body.executed;
  if (body.phase_timing_ms !== undefined) out.phase_timing_ms = safePhaseTiming(body.phase_timing_ms);
  const keyboardTiming = keyboardTimingSteps(body.action_results);
  if (keyboardTiming.length) out.keyboard_timing_ms = keyboardTiming;
  for (const key of ['call_id', 'session_id', 'history', 'gateway_timing_ms', 'effect_reconciliation', 'diagnostics', 'recovery', 'incident', 'policy_contract', 'task_continuation', 'foreground_context', 'capabilities', 'gateway_capabilities', 'client_state', 'execution', 'dispatch_state', 'delivery_summary', 'requires_observation', 'automatic_replay_allowed', 'input_reset', 'retry_input', 'ax_text', 'ax_changes', 'element_snapshot_id', 'post_state_error', 'screenshot_options_applied', 'failure_origin', 'rejected_locally', 'retryable']) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  if (body.native_outcomes !== undefined) out.native_outcomes = safeNativeOutcomes(body.native_outcomes, { includeBundle: true });
  const focusTail = focusTailFeedbackSnapshot(body);
  if (focusTail) out.focus_tail_feedback = { version: focusTail.version, sequence: focusTail.sequence, state: focusTail.state };
  if (body.frontmost_app) out.frontmost_app = body.frontmost_app;
  if (body.foreground_owner) out.foreground_owner = body.foreground_owner;
  if (body.error && typeof body.error === 'object') {
    const captureSelection = exactCaptureFailure(body.error.details?.capture_selection, captureBackend);
    out.error = captureSelection ? { code: body.error.code, message: String(body.error.message || body.error.code).slice(0, 500), details: { capture_selection: captureSelection, ...exactCaptureDiagnostics(body.error.details) } } : body.error;
  }
  else if (body.message) out.error = { code: status, message: body.message };
  if (Array.isArray(body.apps)) out.apps = body.apps;
  if (Array.isArray(body.windows)) out.windows = body.windows;
  if (body.window_discovery && typeof body.window_discovery === 'object') out.window_discovery = body.window_discovery;
  if (Array.isArray(body.elements)) out.elements = body.elements;
  if (body.ax_snapshot && typeof body.ax_snapshot === 'object') out.ax_snapshot = body.ax_snapshot;
  if (body.post_ax_snapshot && typeof body.post_ax_snapshot === 'object') out.post_ax_snapshot = body.post_ax_snapshot;
  if (body.postcondition_error && typeof body.postcondition_error === 'object') out.postcondition_error = body.postcondition_error;
  if (Array.isArray(body.action_results)) out.action_results = body.action_results;
  if (Array.isArray(body.verifications)) out.verifications = body.verifications;
  for (const key of ['app_handle', 'window_handle']) {
    if (body[key] !== undefined) out[key] = body[key];
  }
  // Validate both proofs before saving any image or publishing a partial result.
  const sceneProof = maskedCaptureMetadata(body.screenshot?.capture_metadata);
  const nestedMetadata = body.observation?.screenshot?.capture_metadata;
  // Bound-window capture has a separate legacy routing contract. Only masked
  // scene proof uses this allowlist; do not misinterpret exact-window metadata.
  const hasSceneProof = nestedMetadata && ['order_source', 'membership_source', 'relative_order_proof',
    'scene_assurance', 'source_count', 'sources'].some(key => Object.hasOwn(nestedMetadata, key));
  const observationProof = hasSceneProof || nestedMetadata?.backend === 'authorized_window_composite'
    ? maskedCaptureMetadata(nestedMetadata) : null;
  // Verify canonical and nested exact-window evidence before saving any raster.
  const hasRaster = !!body.observation?.screenshot?.b64;
  // An explicit read-only refusal has no successful capture proof. Never let
  // its legacy/raw canonical object bypass the allowlist without a raster.
  if (captureBackend !== undefined && !hasRaster && (body.observation?.capture_metadata != null || nestedMetadata != null)) throw Object.assign(new Error('Explicit capture refusal contains unproved capture metadata'), { code: 'capture_failed' });
  const canonicalExact = exactCaptureMetadata(body.observation?.capture_metadata, hasRaster ? captureBackend : undefined);
  const nestedExact = exactCaptureMetadata(nestedMetadata, hasRaster ? captureBackend : undefined);
  if (canonicalExact || nestedExact) {
    if (!canonicalExact || !nestedExact || JSON.stringify(canonicalExact) !== JSON.stringify(nestedExact)) throw Object.assign(new Error('Exact-window capture metadata disagrees across observation'), { code: 'capture_failed' });
  }
  const selectionFailure = exactCaptureFailure(body.observation?.screenshot_error?.capture_selection, captureBackend);
  if (body.observation && typeof body.observation === 'object') {
    const { screenshot, ...metadata } = body.observation;
    if (canonicalExact) metadata.capture_metadata = canonicalExact;
    else if (captureBackend !== undefined) metadata.capture_metadata = null;
    if (metadata.screenshot_error) {
      const { capture_geometry, sck_sample, ...failure } = metadata.screenshot_error;
      metadata.screenshot_error = { ...failure, ...exactCaptureDiagnostics({capture_geometry,sck_sample}), ...(selectionFailure ? {capture_selection:selectionFailure} : {}) };
    }
    out.observation = metadata;
    if (screenshot?.b64) out.observation.screenshot = {
      path: save(screenshot, body.call_id), width: screenshot.width, height: screenshot.height,
      scale: screenshot.scale, mime: screenshot.mime || 'image/png',
      ...(observationProof || nestedExact ? { capture_metadata: observationProof || nestedExact } : {}),
    };
  }
  if (body.screenshot_error != null) {
    const { code } = body.screenshot_error;
    const validCode = typeof code === 'string' && code.length >= 1 && code.length <= 64 && !/[^a-z_]/.test(code);
    out.screenshot_error = { code: validCode ? code : 'capture_failed' };
  }
  if (body.screenshot?.b64) {
    const s = body.screenshot;
    out.screenshot = {
      path: save(s, body.call_id),
      width: s.width, height: s.height, scale: s.scale, mime: s.mime || 'image/png',
      ...(s.app ? { app: s.app } : {}),
      ...(s.app && s.capture_source === 'app_stream' ? { capture_source: 'app_stream' } : {}),
      ...(sceneProof ? { capture_metadata: sceneProof } : {}),
    };
  }
  if (!out.ok) {
    const code = body.error?.code;
    // A window error never overrides a policy stop or pending approval.
    const byStatus = body.failure_origin === 'cancelled' && Object.hasOwn(GUIDANCE, code) ? GUIDANCE[code]
      : Object.hasOwn(GUIDANCE, status) && status !== 'error' ? GUIDANCE[status] : null;
    // Older Desktop builds wrap a native policy refusal in an internal error.
    // Keep the original receipt and only narrow the guidance for this case.
    const details = body.error?.details;
    const policyPreflight = status === 'error' && code === 'internal'
      && details?.preflight_code === 'blocked_by_policy'
      && details.delivery_state === 'not_sent' && details.automatic_replay_allowed === false;
    const guidanceCode = policyPreflight ? 'blocked_by_policy' : code;
    out.agent_instruction = byStatus || (Object.hasOwn(GUIDANCE, guidanceCode) ? GUIDANCE[guidanceCode] : GUIDANCE.error);
  }
  return out;
}
