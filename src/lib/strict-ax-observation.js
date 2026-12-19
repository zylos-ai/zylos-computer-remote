import { keyboardDiagnosticFailure } from './keyboard-diagnostics-result.js';

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const token = v => typeof v === 'string' && v.length > 0 && v.length <= 256;
const bad = () => { throw Object.assign(new Error('Malformed strict AX observation'), { code: 'bad_request', status: 400 }); };
const marked = v => object(v) && (Object.hasOwn(v, 'ax_read_only') || v.capture_only !== true && Object.hasOwn(v, 'diagnostic_only'));
function strictFlags(value) {
  if (!object(value) || value.ax_read_only !== true || value.diagnostic_only !== true || value.input_authority !== false || Object.hasOwn(value, 'capture_only')) bad();
}

function strictNativeAck(value) {
  if (!object(value) || value.read_only !== true || value.provider_opt_in_attempted !== false
    || value.web_content !== 'not_requested') bad();
  return { read_only: true, provider_opt_in_attempted: false, web_content: 'not_requested' };
}

// Run before image writes, result publication, history or effect feedback.
// An inherited strict result is validated even if the current action omits the
// explicit option. Strict metadata consists only of fixed booleans/null.
export function sanitizeStrictAxObservationResult(result, { bindRequested = false, observeRequested = false } = {}) {
  if (!object(result)) { if (bindRequested || observeRequested) bad(); return result; }
  if (Object.hasOwn(result, 'ax_read_only') || Object.hasOwn(result, 'diagnostic_only')) bad();
  const binding = result.window_handle, observation = result.observation;
  const success = result.status === 'ok' || result.status === undefined && !result.error;
  if (bindRequested && (success || binding !== undefined) || marked(binding)) {
    strictFlags(binding);
    if (!token(binding.handle)) bad();
  }
  if (observeRequested && (success || observation !== undefined) || marked(observation)) {
    strictFlags(observation);
    if (observation.observation_id !== null || observation.visual_actionable !== false) bad();
  }
  const strict = marked(binding) || marked(observation);
  if (strict) {
    if (!object(result.task_continuation) || result.task_continuation.current_resource_mutation_allowed !== false
      || result.task_continuation.automatic_replay_allowed !== false
      || result.task_continuation.foreground_escalation !== 'forbidden') bad();
  }
  if (marked(binding) && binding.discovery?.accessibility_enablement != null) {
    result = { ...result, window_handle: { ...binding, discovery: { ...binding.discovery,
      accessibility_enablement: strictNativeAck(binding.discovery.accessibility_enablement) } } };
  }
  if (marked(observation) && observation.ax != null) {
    const ax = observation.ax;
    if (!object(ax) || !Array.isArray(ax.nodes) || ax.nodes.length > 1024
      || ax.nodes.some(node => !object(node) || node.diagnostic_only !== true
        || Object.hasOwn(node, 'ref') || Object.hasOwn(node, 'parent_ref')
        || !Array.isArray(node.actions) || node.actions.length !== 0)) bad();
    result = { ...result, observation: { ...observation, ax: { ...ax,
      accessibility_enablement: strictNativeAck(ax.accessibility_enablement) } } };
  }
  return result;
}

export function strictAxObservationFailure(raw) {
  return { ...keyboardDiagnosticFailure(raw), error: { code: 'bad_request', message: 'Malformed strict AX observation' },
    task_continuation: { current_resource_mutation_allowed: false, automatic_replay_allowed: false, foreground_escalation: 'forbidden' } };
}

// Opaque handles stay only in this bounded in-memory connection scope. No
// history/audit persistence. Reconnect, session end or control changes discard
// the scope; the desktop remains authoritative for handle validity.
export class StrictAxObservationScope {
  constructor({ limit = 128 } = {}) { this.limit = limit; this.connections = new WeakMap(); }
  state(connection, sessionId) {
    if (!connection || !sessionId) return null;
    const p = connection.pause, a = connection.authorization, permissions = connection.permissions;
    const key = JSON.stringify([sessionId, p?.generation, p?.epoch, p?.reason, p?.emergency_stop,
      a?.revision, a?.grants_revision, a?.credential, permissions?.screen, permissions?.ax]);
    let state = this.connections.get(connection);
    if (!state || state.key !== key) { state = { key, handles: new Set() }; this.connections.set(connection, state); }
    return state;
  }
  prepare(connection, sessionId, actions) {
    const state = this.state(connection, sessionId);
    return actions.map(action => {
      if (action.type === 'act_window' && state?.handles.has(action.handle))
        throw Object.assign(new Error('Strict AX diagnostic handles cannot accept input'), { code: 'unsupported_action', status: 400 });
      if (action.type === 'get_window' && action.ax_read_only === true && state?.handles.size >= this.limit)
        throw Object.assign(new Error('Strict AX diagnostic handle scope is full; begin a new session'), { code: 'bad_request', status: 400 });
      if (action.type === 'observe_window' && state?.handles.has(action.handle) && action.capture_only === true)
        throw Object.assign(new Error('Strict AX handles cannot change to capture-only mode'), { code: 'bad_request', status: 400 });
      return action.type === 'observe_window' && state?.handles.has(action.handle) ? { ...action, ax_read_only: true } : action;
    });
  }
  accept(connection, sessionId, actions, result, expectedState) {
    const bind = actions.filter(a => a.type === 'get_window').at(-1);
    const observe = actions.filter(a => a.type === 'observe_window').at(-1);
    result = sanitizeStrictAxObservationResult(result, { bindRequested: bind?.ax_read_only === true, observeRequested: observe?.ax_read_only === true });
    const state = this.state(connection, sessionId);
    if (!state) return result;
    if (expectedState && state !== expectedState && (bind?.ax_read_only === true || observe?.ax_read_only === true || marked(result.window_handle) || marked(result.observation))) bad();
    const handles = [];
    if (result.window_handle?.ax_read_only === true) handles.push(result.window_handle.handle);
    if (result.observation?.ax_read_only === true && observe) handles.push(observe.handle);
    if (handles.some(h => !token(h))) bad();
    if (state.handles.size + handles.filter(h => !state.handles.has(h)).length > this.limit) bad();
    for (const h of handles) state.handles.add(h);
    return result;
  }
}
