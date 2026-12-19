import { COMMAND_EXEC_CAPABILITY } from './command-exec.js';
import { CLIENT_HISTORY_DETAIL } from './client-history-detail.js';
import { CLIENT_HISTORY } from './history.js';
import { requiredSemanticActionCapabilities } from './semantic-action-contract.js';
// Device session table + dispatch. Mirrors cws-connect
// internal/transport/device/hub.go: one live socket per device (a newer one
// replaces the older, close 4000), one agent session per device (idle-ended
// with session.end), per-session actions/minute cap, call_id-correlated
// action.request / action.result.

import crypto from 'node:crypto';
import { GrantWatchRegistry } from './app-authorization-events.js';
import { EventEmitter } from 'node:events';
import { requiredWindowCapabilities } from './window-actions.js';
import { diagnostic, safeId, requiredPolicyCapabilities } from './diagnostics.js';
import { UPDATER_DIAGNOSTICS_CAPABILITY } from './updater-diagnostics.js';
import { markFeedbackUncertain, feedbackNativeOutcomesSafe, focusTailFeedbackSnapshot } from './effect-feedback.js';

const FEEDBACK_READS = new Set(['get_app','get_window','observe_window','screenshot','list_apps','list_windows','ax_inspect','ax_snapshot','wait']);
function safeMutationFeedbackResult(result, focusTailSnapshot) {
  const receipts = result?.execution ? [result] : result?.action_results;
  const noDispatch = Array.isArray(receipts) && receipts.length > 0
    && ['stale_observation','stale_handle'].includes(result?.error?.code)
    && receipts.every(r => r.type === 'act_window' && r.failed === true
      && r.execution?.cleanup?.requirement === 'not_required'
      && r.execution.cleanup.reason === 'bound_window_rejected_before_native_mutation_dispatch'
      && r.execution.cleanup.attempted === false && r.execution.cleanup.completed === true
      && r.execution.delivery_state === 'not_sent' && r.execution.events_posted === 0
      && r.execution.events_posted_known === true && r.execution.mutation_dispatch?.attempted === false
      && r.execution.mutation_dispatch?.proof === 'bound_window_delivery_callback_not_entered');
  return Array.isArray(receipts) && receipts.length > 0 && receipts.every(r => {
    const e = r?.execution;
    const c = e?.cleanup;
    const activationWithoutCleanup = c?.requirement === 'not_required'
      && c.reason === 'synchronous_running_app_activation_has_no_release_or_restore_scope'
      && c.attempted === false && r.type === 'focus_app' && r.mechanism === 'NSRunningApplicationActivate'
      && e.delivery_state === 'sent';
    const boundRejectedBeforeDispatch = ['stale_observation','stale_handle'].includes(result?.error?.code)
      && c?.requirement === 'not_required'
      && c.reason === 'bound_window_rejected_before_native_mutation_dispatch' && c.attempted === false
      && r.type === 'act_window' && r.failed === true && e.delivery_state === 'not_sent'
      && e.events_posted === 0 && e.events_posted_known === true
      && e.mutation_dispatch?.attempted === false && e.mutation_dispatch?.proof === 'bound_window_delivery_callback_not_entered';
    const typedCleanup = c?.requirement === undefined || activationWithoutCleanup || boundRejectedBeforeDispatch;
    const detachedTail = focusTailSnapshot && result.status === 'ok' && r.failed !== true
      && c?.completed === null && c.requirement === undefined && e.delivery_state === 'sent'
      && e.automatic_replay_allowed === false && e.mutation_blocked !== true
      && e.background_tail?.pending === true && e.background_tail.state === 'pending'
      && e.background_tail.admission === 'native_pre_mutation_drain_v1'
      && e.background_tail.restoration_verified === false;
    if (detachedTail) return true;
    return c?.completed === true && typedCleanup && ['sent','not_sent'].includes(e.delivery_state)
      && (e.delivery_state === 'not_sent' || result.status === 'ok')
      && e.mutation_blocked !== true && e.background_tail?.pending !== true;
  }) && (result?.task_continuation?.current_resource_mutation_allowed !== false || noDispatch);
}

export const CLOSE_REPLACED = 4000;
export const CLOSE_UNPAIRED = 4001;
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_HEARTBEAT_TIMEOUT = 4408;

export function envelope(type, fields = {}) {
  return JSON.stringify({ ...fields, v: 1, type, id: crypto.randomUUID() });
}

export class DeviceConn {
  constructor(ws, deviceId) {
    this.ws = ws;
    this.deviceId = deviceId;
    this.pending = new Map(); // call_id -> resolve
    this.closed = false;
    this.lastSeen = Date.now();
    this.connectedAt = Date.now();
    this.state = 'idle';
    this.permissions = {};
    this.authorization = {};
    this.displays = [];
    this.clientVersion = '';
    this.capabilities = [];
  }

  send(type, fields) {
    if (this.closed || this.ws.readyState !== 1) return false;
    this.ws.send(envelope(type, fields));
    return true;
  }

  close(code, reason) {
    if (this.closed) return;
    this.closed = true;
    for (const resolve of this.pending.values()) resolve({ lost: true });
    this.pending.clear();
    try { this.ws.close(code, reason); } catch { /* already closing */ }
    // A peer that never completes the close handshake must not linger.
    setTimeout(() => { try { this.ws.terminate(); } catch { /* gone */ } }, 2000).unref();
  }
}

export class Hub extends EventEmitter {
  constructor(cfg, log, grantNotifier) {
    super();
    this.cfg = cfg;
    this.log = log;
    this.grantEvents = new GrantWatchRegistry({ hub: this, notifier: grantNotifier });
    this.conns = new Map();    // device_id -> DeviceConn
    this.sessions = new Map(); // device_id -> {id, lastUsed, actions[]}
  }

  register(conn) {
    const old = this.conns.get(conn.deviceId);
    this.conns.set(conn.deviceId, conn);
    if (old && old !== conn) old.close(CLOSE_REPLACED, 'replaced by a newer connection');
    this.emit('device-connection-changed');
  }

  unregister(conn) {
    if (this.conns.get(conn.deviceId) === conn) {
      this.conns.delete(conn.deviceId);
      this.emit('device-connection-changed');
    }
  }

  live(deviceId) {
    const c = this.conns.get(deviceId);
    return c && !c.closed ? c : null;
  }

  kick(deviceId, code, reason) {
    const c = this.conns.get(deviceId);
    this.conns.delete(deviceId);
    this.sessions.delete(deviceId);
    if (c) c.close(code, reason);
    this.emit('device-connection-changed');
  }

  /** Returns {id} or {id, rateLimited:true}. */
  session(deviceId, n, now) {
    let s = this.sessions.get(deviceId);
    if (!s || now - s.lastUsed >= this.cfg.sessionIdleMs) {
      if (s) diagnostic(this.log, 'session_ended', { device_id: safeId(deviceId), session_id: safeId(s.id), reason: 'idle', pending_call_ids: this.pendingCallIds(deviceId, s.id) });
      s = { id: crypto.randomUUID(), lastUsed: now, actions: [] };
      this.sessions.set(deviceId, s);
      diagnostic(this.log, 'session_created', { device_id: safeId(deviceId), session_id: s.id });
    }
    s.actions = s.actions.filter((t) => now - t < 60_000);
    if (s.actions.length + n > this.cfg.actionsPerMinute) return { id: s.id, rateLimited: true };
    for (let i = 0; i < n; i++) s.actions.push(now);
    s.lastUsed = now;
    return { id: s.id };
  }

  endSession(deviceId, sessionId, reason, notify) {
    const s = this.sessions.get(deviceId);
    if (!s || (sessionId && s.id !== sessionId)) return;
    diagnostic(this.log, 'session_ended', { device_id: safeId(deviceId), session_id: safeId(s.id),
      reason: ['idle', 'user_takeover', 'kill_switch', 'permission_lost', 'unpaired'].includes(reason) ? reason : 'other',
      pending_call_ids: this.pendingCallIds(deviceId, s.id) });
    this.sessions.delete(deviceId);
    if (notify) this.live(deviceId)?.send('session.end', { session_id: s.id, reason });
  }

  pendingCallIds(deviceId, sessionId) {
    const pending = this.live(deviceId)?.pending;
    return pending ? [...pending.entries()].filter(([, r]) => r.sessionId === sessionId)
      .map(([id]) => safeId(id)).filter(Boolean).slice(0, 10) : [];
  }

  endIdleSessions(deviceId, now) {
    const s = this.sessions.get(deviceId);
    if (s && now - s.lastUsed >= this.cfg.sessionIdleMs) this.endSession(deviceId, s.id, 'idle', true);
  }

  /**
   * Sends action.request and waits for the matching action.result.
   * Resolves {result} | {error:'device_offline'|'device_timeout'}.
   */
  dispatch(deviceId, req, messageType = 'action.request') {
    const conn = this.live(deviceId);
    if (!conn) return Promise.resolve({ error: 'device_offline', dispatch_state: 'not_sent' });
    if (messageType === 'exec.request' && !conn.capabilities.includes(COMMAND_EXEC_CAPABILITY)) return Promise.resolve({ error: 'capability_unavailable', dispatch_state: 'not_sent' });
    if (messageType === 'history.request' && (!conn.capabilities.includes(CLIENT_HISTORY) ||
      req.history_id !== undefined && !conn.capabilities.includes(CLIENT_HISTORY_DETAIL))) {
      return Promise.resolve({ error: 'capability_unavailable', dispatch_state: 'not_sent' });
    }
    if (messageType === 'diagnostics.request' && !conn.capabilities.includes(UPDATER_DIAGNOSTICS_CAPABILITY)) return Promise.resolve({ error: 'capability_unavailable', dispatch_state: 'not_sent' });
    if (messageType === 'file.request' && (!conn.capabilities.includes('file_transfer_v1') || (req.op?.startsWith('upload_') && !conn.capabilities.includes('file_transfer_write_v1'))
      || ['request_root', 'request_status', 'request_cancel'].includes(req.op) && !conn.capabilities.includes('file_root_request_v1'))) return Promise.resolve({ error: 'capability_unavailable', dispatch_state: 'not_sent' });
    if (messageType === 'action.request') {
      const required = new Set([...requiredWindowCapabilities(req.actions || []), ...requiredSemanticActionCapabilities(req.actions || []), ...requiredPolicyCapabilities(req.interaction_policy), ...(req.required_capabilities || []), ...(req.authorization_wait_ms !== undefined ? ['authorization_probe_v1'] : []), ...((req.actions || []).some(a => a.type === 'type' && a.delivery_mode === 'foreground' && a.window_id !== undefined) ? ['foreground_window_text_v1'] : [])]);
      const missing = [...required].filter(capability => !conn.capabilities.includes(capability));
      if (missing.length) return Promise.resolve({ error: 'capability_unavailable', missing_capabilities: missing, dispatch_state: 'not_sent' });
    }
    const grantWatch = messageType === 'action.request' && this.grantEvents.notifier.available ? this.grantEvents.begin(conn, req) : null;
    const mutation = messageType === 'action.request' && (req.actions || []).some(a => !FEEDBACK_READS.has(a?.type))
      || messageType === 'file.request' && req.op?.startsWith('upload_');
    return new Promise((resolve) => {
      let dispatchState = 'not_sent';
      const timer = setTimeout(() => {
        conn.pending.delete(req.call_id);
        if (grantWatch) this.grantEvents.watches.delete(grantWatch.id);
        if (mutation && dispatchState !== 'not_sent') markFeedbackUncertain(conn);
        resolve({ error: 'device_timeout', dispatch_state: dispatchState });
      }, this.cfg.callTimeoutMs);
      const receive = (v) => {
        clearTimeout(timer);
        conn.pending.delete(req.call_id);
        if (grantWatch) this.grantEvents.result(grantWatch, v.result);
        const snapshot = conn.capabilities.includes('focus_tail_feedback_v1') && messageType === 'action.request' && !v.lost
          ? focusTailFeedbackSnapshot(v.result) : null;
        if (snapshot) {
          // Late replies cannot clear a newer pending snapshot. Any explicit
          // uncertainty still poisons the connection, even in an old reply.
          if (snapshot.state === 'uncertain') markFeedbackUncertain(conn);
          if (snapshot.sequence > (conn.focusTailFeedbackSequence ?? 0)) {
            conn.focusTailFeedbackSequence = snapshot.sequence;
            conn.focusTailFeedbackPending = snapshot.state === 'pending';
          }
        } else if (messageType !== 'history.request' && !v.lost && !feedbackNativeOutcomesSafe(v.result)) {
          markFeedbackUncertain(conn);
        }
        if (conn.capabilities.includes('focus_tail_feedback_v1') && v.result?.focus_tail_feedback !== undefined && !snapshot
          && messageType === 'action.request') markFeedbackUncertain(conn);
        if (mutation && (v.lost ? dispatchState !== 'not_sent'
          : messageType === 'file.request' ? v.result?.status !== 'ok' : !safeMutationFeedbackResult(v.result, snapshot))) markFeedbackUncertain(conn);
        resolve(v.lost ? { error: 'device_offline', message: 'connection lost during call', dispatch_state: dispatchState } : { result: v.result });
      };
      receive.responseType = {
        'exec.request': 'exec.result',
        'file.request': 'file.result',
        'diagnostics.request': 'diagnostics.result',
        'history.request': 'history.result',
      }[messageType] ?? 'action.result';
      receive.sessionId = req.session_id;
      conn.pending.set(req.call_id, receive);
      // A WebSocket send attempt cannot prove receipt or native delivery.
      // Only a refusal before send is evidence of zero input delivery.
      dispatchState = 'attempted';
      try {
        if (conn.send(messageType, req)) dispatchState = 'sent';
        else { dispatchState = 'not_sent'; conn.pending.get(req.call_id)?.({ lost: true }); }
      } catch {
        conn.pending.get(req.call_id)?.({ lost: true });
      }
    });
  }

  deliver(conn, result, responseType = 'action.result') {
    if (this.live(conn.deviceId) !== conn) return false;
    const resolve = conn.pending.get(result.call_id);
    if (!resolve || resolve.responseType !== responseType) return false;
    resolve({ result });
    return true;
  }
}
