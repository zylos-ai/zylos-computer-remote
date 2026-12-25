// Strict validation of model output. Anything malformed, oversized or outside
// the allowlist yields {ok:false} and nothing is dispatched.
import { normalizeKey, keyAllowed } from './keys.js';

export const MAX_PLAN_BYTES = 16 * 1024;
export const MAX_ACTIONS = 3;
export const MAX_TEXT = 1000;
export const MAX_WAIT_MS = 2000;
export const PLAN_ACTION_TYPES = Object.freeze(['press', 'type', 'set_value', 'click', 'scroll', 'key', 'wait', 'finish', 'ask_user']);

const TOP = new Set(['actions', 'expected_result', 'done', 'ask_user', 'verify', 'need_image', 'reason']);
const FIELDS = {
  press: ['type', 'element'], type: ['type', 'element', 'text'], set_value: ['type', 'element', 'value'],
  click: ['type', 'x', 'y'], scroll: ['type', 'direction', 'amount', 'x', 'y', 'element'], key: ['type', 'key'],
  wait: ['type', 'ms'], finish: ['type'], ask_user: ['type', 'question'],
};
const VERIFY = new Set(['element', 'role', 'name', 'value_equals', 'value_contains', 'focused', 'exists']);

class PlanError extends Error { constructor(m) { super(m); this.code = 'invalid_plan'; } }
const fail = (m) => { throw new PlanError(m); };
const str = (v, max, name, min = 1) => { if (typeof v !== 'string' || v.length < min || v.length > max) fail(`${name} must be a string of ${min}..${max} characters`); return v; };
const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** Extract a JSON object from model text (tolerates one surrounding ```json fence only). */
function decode(raw) {
  if (plain(raw)) {
    const s = JSON.stringify(raw);
    if (s.length > MAX_PLAN_BYTES) fail('plan is oversized');
    return JSON.parse(s);
  }
  if (typeof raw !== 'string') fail('plan must be a JSON object');
  if (raw.length > MAX_PLAN_BYTES) fail('plan is oversized');
  let s = raw.trim();
  const fence = s.match(/^```(?:json)?\s*\n([\s\S]*)\n```$/);
  if (fence) s = fence[1];
  let v;
  try { v = JSON.parse(s); } catch { fail('plan is not valid JSON'); }
  if (!plain(v)) fail('plan must be a JSON object');
  return v;
}

/**
 * ctx: {elementCount, image:{width,height}|null}
 * Returns {ok:true, plan} | {ok:false, error}.
 */
export function parsePlan(raw, ctx = {}) {
  try { return { ok: true, plan: validate(decode(raw), ctx) }; }
  catch (e) { if (e instanceof PlanError) return { ok: false, error: e.message }; throw e; }
}

function element(v, ctx, name) {
  if (!Number.isInteger(v) || v < 0 || v >= (ctx.elementCount ?? 0)) fail(`${name} must be an element index from the current list`);
  return v;
}
function pixel(a, ctx, i) {
  if (!ctx.image) fail(`actions[${i}] uses pixels but no screenshot was sent; use element actions`);
  for (const k of ['x', 'y']) if (!Number.isFinite(a[k])) fail(`actions[${i}].${k} must be a finite number`);
  if (a.x < 0 || a.y < 0 || a.x >= ctx.image.width || a.y >= ctx.image.height) fail(`actions[${i}] pixel is outside the screenshot`);
}

function validate(v, ctx) {
  for (const k of Object.keys(v)) if (!TOP.has(k)) fail(`unexpected field ${k}`);
  const actions = v.actions === undefined ? [] : v.actions;
  if (!Array.isArray(actions)) fail('actions must be an array');
  if (actions.length > MAX_ACTIONS) fail(`at most ${MAX_ACTIONS} actions per plan`);
  const out = { actions: [], expected_result: null, done: v.done === true, ask_user: null, verify: null, need_image: v.need_image === true };
  for (const k of ['done', 'need_image']) if (v[k] !== undefined && typeof v[k] !== 'boolean') fail(`${k} must be boolean`);
  if (v.ask_user !== undefined && v.ask_user !== null) out.ask_user = str(v.ask_user, 300, 'ask_user');
  if (v.reason !== undefined) str(v.reason, 300, 'reason', 0);
  for (const [i, a] of actions.entries()) {
    if (!plain(a)) fail(`actions[${i}] must be an object`);
    const fields = FIELDS[a.type];
    if (!fields) fail(`actions[${i}].type is not allowed`);
    for (const k of Object.keys(a)) if (!fields.includes(k)) fail(`actions[${i}] has unexpected field ${k}`);
    switch (a.type) {
      case 'press': out.actions.push({ type: 'press', element: element(a.element, ctx, `actions[${i}].element`) }); break;
      case 'type': out.actions.push({ type: 'type', element: element(a.element, ctx, `actions[${i}].element`), text: str(a.text, MAX_TEXT, `actions[${i}].text`) }); break;
      case 'set_value': out.actions.push({ type: 'set_value', element: element(a.element, ctx, `actions[${i}].element`), value: str(a.value, MAX_TEXT, `actions[${i}].value`, 0) }); break;
      case 'click': pixel(a, ctx, i); out.actions.push({ type: 'click', x: a.x, y: a.y }); break;
      case 'scroll': {
        if (!['up', 'down', 'left', 'right'].includes(a.direction)) fail(`actions[${i}].direction must be up|down|left|right`);
        if (a.amount !== undefined && !(Number.isInteger(a.amount) && a.amount >= 1 && a.amount <= 10)) fail(`actions[${i}].amount must be 1..10`);
        if (a.element !== undefined) fail(`actions[${i}] element scroll is not supported; give x,y or omit for window centre`);
        const s = { type: 'scroll', direction: a.direction, amount: a.amount ?? 3 };
        if (a.x !== undefined || a.y !== undefined) { pixel(a, ctx, i); s.x = a.x; s.y = a.y; }
        out.actions.push(s); break;
      }
      case 'key': {
        const k = normalizeKey(a.key);
        if (!k || !keyAllowed(k)) fail(`actions[${i}].key is not in the allowlist`);
        out.actions.push({ type: 'key', key: k }); break;
      }
      case 'wait':
        if (!(Number.isInteger(a.ms) && a.ms >= 0 && a.ms <= MAX_WAIT_MS)) fail(`actions[${i}].ms must be 0..${MAX_WAIT_MS}`);
        out.actions.push({ type: 'wait', ms: a.ms }); break;
      case 'finish':
        if (i !== actions.length - 1) fail('finish must be the last action');
        out.done = true; break;
      case 'ask_user':
        if (actions.length !== 1) fail('ask_user must be the only action');
        out.ask_user = str(a.question, 300, `actions[${i}].question`); break;
    }
  }
  if (out.ask_user && (out.actions.length || out.done)) fail('ask_user cannot be combined with actions or done');
  if (out.done && out.actions.length) fail('done cannot be combined with actions; verify on a fresh observation first');
  if (out.need_image && (out.actions.length || out.done || out.ask_user)) fail('need_image must be alone');
  if (v.expected_result !== undefined && v.expected_result !== null) out.expected_result = str(v.expected_result, 300, 'expected_result', 0);
  else if (out.actions.length) fail('expected_result is required with actions');
  if (v.verify !== undefined && v.verify !== null) {
    if (!plain(v.verify)) fail('verify must be an object');
    for (const k of Object.keys(v.verify)) if (!VERIFY.has(k)) fail(`verify has unexpected field ${k}`);
    const ver = {};
    if (v.verify.element !== undefined) ver.element = element(v.verify.element, ctx, 'verify.element');
    for (const k of ['role', 'name', 'value_equals', 'value_contains']) if (v.verify[k] !== undefined) ver[k] = str(v.verify[k], MAX_TEXT, `verify.${k}`, k === 'value_equals' ? 0 : 1);
    for (const k of ['focused', 'exists']) if (v.verify[k] !== undefined) { if (typeof v.verify[k] !== 'boolean') fail(`verify.${k} must be boolean`); ver[k] = v.verify[k]; }
    if (ver.element === undefined && ver.name === undefined) fail('verify needs element or name');
    if (!['value_equals', 'value_contains', 'focused', 'exists'].some(k => k in ver)) fail('verify needs value_equals, value_contains, focused or exists');
    out.verify = ver;
  }
  if (!out.actions.length && !out.done && !out.ask_user && !out.need_image) fail('plan proposes nothing');
  return out;
}
