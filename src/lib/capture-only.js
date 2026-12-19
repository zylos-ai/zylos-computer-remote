import { keyboardDiagnosticFailure } from './keyboard-diagnostics-result.js';
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const token = v => typeof v === 'string' && v.length > 0 && v.length <= 256;
const marked = v => object(v) && Object.hasOwn(v, 'capture_only');
const bad = () => { throw Object.assign(new Error('Malformed capture-only observation'), { code: 'bad_request', status: 400 }); };
function flags(v) {
  if (!object(v) || v.capture_only !== true || v.input_authority !== false || v.diagnostic_only !== true
    || Object.hasOwn(v, 'ax_read_only')) bad();
}
// Validate before raster writes, publication, history and effect feedback.
// This is a pixel-only contract, independent of strict AX diagnostics.
export function sanitizeCaptureOnlyResult(result, { bindRequested = false, observeRequested = false } = {}) {
  if (!object(result)) { if (bindRequested || observeRequested) bad(); return result; }
  if (Object.hasOwn(result, 'capture_only')) bad();
  const binding = result.window_handle, observation = result.observation;
  const success = result.status === 'ok' || result.status === undefined && !result.error;
  if (bindRequested && (success || binding !== undefined) || marked(binding)) {
    flags(binding);
    if (!token(binding.handle)) bad();
  }
  if (observeRequested && (success || observation !== undefined) || marked(observation)) {
    flags(observation);
    if (observation.observation_id !== null || observation.visual_actionable !== false
      || observation.ax !== null || observation.keyboard_diagnostics != null) bad();
  }
  if (marked(binding) || marked(observation)) {
    const c = result.task_continuation;
    if (!object(c) || c.current_resource_mutation_allowed !== false || c.automatic_replay_allowed !== false
      || c.foreground_escalation !== 'forbidden') bad();
  }
  return result;
}
export function captureOnlyFailure(raw) {
  return { ...keyboardDiagnosticFailure(raw), error: { code: 'bad_request', message: 'Malformed capture-only observation' },
    task_continuation: { current_resource_mutation_allowed: false, automatic_replay_allowed: false, foreground_escalation: 'forbidden' } };
}
// Session-local immutable mode. Control/revocation changes and reconnect discard
// scope; desktop bindings independently retain their own authoritative mode.
export class CaptureOnlyScope {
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
        throw Object.assign(new Error('Capture-only handles cannot accept input'), { code: 'unsupported_action', status: 400 });
      if (action.type === 'get_window' && action.capture_only === true && state?.handles.size >= this.limit)
        throw Object.assign(new Error('Capture-only handle scope is full; begin a new session'), { code: 'bad_request', status: 400 });
      if (action.type === 'observe_window' && state?.handles.has(action.handle)) {
        if (action.ax_read_only === true || action.keyboard_diagnostics === true)
          throw Object.assign(new Error('Capture-only handles cannot collect AX or keyboard diagnostics'), { code: 'bad_request', status: 400 });
        return { ...action, capture_only: true };
      }
      return action;
    });
  }
  accept(connection, sessionId, actions, result, expectedState) {
    const bind = actions.filter(a => a.type === 'get_window').at(-1);
    const observe = actions.filter(a => a.type === 'observe_window').at(-1);
    result = sanitizeCaptureOnlyResult(result, { bindRequested: bind?.capture_only === true, observeRequested: observe?.capture_only === true });
    const state = this.state(connection, sessionId);
    if (!state) return result;
    if (expectedState && state !== expectedState && (bind?.capture_only === true || observe?.capture_only === true || marked(result.window_handle) || marked(result.observation))) bad();
    const handles = [];
    if (result.window_handle?.capture_only === true) handles.push(result.window_handle.handle);
    if (result.observation?.capture_only === true && observe) handles.push(observe.handle);
    if (handles.some(h => !token(h))) bad();
    if (state.handles.size + handles.filter(h => !state.handles.has(h)).length > this.limit) bad();
    for (const h of handles) state.handles.add(h);
    return result;
  }
}
