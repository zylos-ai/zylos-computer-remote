// Agent-side action normalization and result interpretation. Copied (not
// imported) from zylos-openmax-computer-use src/cli/computer.js so both
// surfaces accept the same shapes: wire-protocol §6 actions pass through, and
// Claude computer-tool names (left_click + coordinate, key "cmd+s",
// scroll_direction, ...) are mapped onto them.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MAX_BATCH = 10;
export const MAX_WAIT_MS = 5000;
const SHOT_TTL_MS = 30 * 60 * 1000;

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

const SCROLL_STEP = 1; // one notch per scroll_amount unit; down/right positive

export function normalizeAction(a, i = 0) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw bad(`actions[${i}] must be an object`);
  const t = a.type || a.action;
  switch (t) {
    case 'screenshot': return { type: 'screenshot' };
    case 'click': return { type: 'click', ...xy(a, i), button: a.button || 'left' };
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
      return { type: 'type', text: a.text };
    }
    case 'wait': {
      const ms = a.ms ?? (Number.isFinite(a.duration) ? a.duration * 1000 : undefined);
      if (!Number.isFinite(ms) || ms < 0 || ms > MAX_WAIT_MS) throw bad(`actions[${i}] wait needs ms in 0..${MAX_WAIT_MS}`);
      return { type: 'wait', ms: Math.round(ms) };
    }
    case 'focus_app': {
      if (!a.bundle_id) throw bad(`actions[${i}] focus_app needs bundle_id (see computer.js apps)`);
      return { type: 'focus_app', bundle_id: a.bundle_id };
    }
    default:
      throw bad(`actions[${i}]: unsupported type "${t}" (screenshot|click|double_click|move|drag|scroll|keypress|type|wait|focus_app)`);
  }
}

export function buildBatchParams(p) {
  const actions = p.actions;
  if (!Array.isArray(actions) || actions.length === 0) throw bad('actions must be a non-empty array');
  if (actions.length > MAX_BATCH) throw bad(`at most ${MAX_BATCH} actions per call - split the batch`);
  const out = { actions: actions.map(normalizeAction) };
  if (p.target_app) out.target_app = String(p.target_app);
  if (p.task_hint) out.task_hint = String(p.task_hint);
  if (p.screenshot_after === false) out.screenshot_after = false;
  return out;
}

const GUIDANCE = {
  device_offline: 'The Mac is offline (menu-bar app closed, Mac asleep, or no network). Do not retry in a loop; tell the owner and ask them to open Coco Computer Use.',
  device_timeout: 'The Mac did not answer in time (a local confirmation prompt may be pending). Take one fresh screenshot; if that also times out, ask the owner.',
  rate_limited: 'Too many actions this minute. Wait ~60s or batch fewer, larger steps.',
  denied_by_user: 'The owner rejected this action on the Mac. Do not retry it; ask the owner how to proceed or change plan.',
  needs_app_grant: 'The target app is not authorized yet; the owner was asked on the Mac. Tell the owner, wait for them to allow it, then retry once.',
  blocked_by_policy: 'This app/action is blocked by local policy (Terminal, password managers, System Settings, password fields). Do not retry; pick another approach.',
  paused: 'The owner paused Computer Use, hit the emergency stop, or the call ran out of time. Stop and wait for the owner to resume.',
  error: 'The Mac failed to run the action. Take a fresh screenshot and re-plan; do not repeat blindly.',
  invalid_actions: 'The batch was rejected as invalid; fix the actions per the message.',
};

export function screenshotDir() {
  return process.env.COMPUTER_REMOTE_SHOT_DIR || path.join(os.tmpdir(), `zylos-computer-remote-${process.getuid?.() ?? 'u'}`);
}

function pruneOldShots(dir, now = Date.now()) {
  try {
    for (const f of fs.readdirSync(dir)) {
      const fp = path.join(dir, f);
      try { if (now - fs.statSync(fp).mtimeMs > SHOT_TTL_MS) fs.unlinkSync(fp); } catch { /* ignore */ }
    }
  } catch { /* dir missing */ }
}

export function saveScreenshot(shot, callId) {
  const dir = screenshotDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  pruneOldShots(dir);
  const ext = /jpe?g/i.test(shot.mime || '') ? 'jpg' : 'png';
  const safeId = String(callId || 'shot').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'shot';
  const file = path.join(dir, `${Date.now()}-${safeId}.${ext}`);
  fs.writeFileSync(file, Buffer.from(shot.b64, 'base64'), { mode: 0o600 });
  return file;
}

/** Turn the execute envelope {status_code, body} into the agent-facing result. */
export function interpretExecute(data, { save = saveScreenshot } = {}) {
  const statusCode = Number(data?.status_code) || 0;
  let body = data?.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = { error: body }; } }
  body = body && typeof body === 'object' ? body : {};

  const status = body.status || (typeof body.error === 'string' ? body.error : null) || (statusCode === 200 ? 'ok' : 'error');
  const out = { ok: statusCode === 200 && status === 'ok', status_code: statusCode, status };
  if (body.executed !== undefined) out.executed = body.executed;
  if (body.frontmost_app) out.frontmost_app = body.frontmost_app;
  if (body.error && typeof body.error === 'object') out.error = body.error;
  else if (body.message) out.error = { code: status, message: body.message };
  if (Array.isArray(body.apps)) out.apps = body.apps;
  if (body.screenshot?.b64) {
    const s = body.screenshot;
    out.screenshot = {
      path: save(s, body.call_id),
      width: s.width, height: s.height, scale: s.scale, mime: s.mime || 'image/png',
      ...(s.app ? { app: s.app } : {}),
    };
  }
  if (!out.ok) out.agent_instruction = GUIDANCE[status] || GUIDANCE.error;
  return out;
}
