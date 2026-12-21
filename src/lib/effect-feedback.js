// Link an agent's explicit semantic verdict to observed gateway provenance.
// This validates chronology/identity, never the meaning of UI pixels or AX data.
import crypto from 'node:crypto';
import { safeBundle } from './history.js';

const feedbackScopeReady = conn => conn && conn.pause && conn.pause.emergency_stop === false && conn.pause.reason === null
  && Number.isSafeInteger(conn.pause.generation) && conn.pause.generation >= 0
  && typeof conn.pause.epoch === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(conn.pause.epoch)
  && ['idle','running'].includes(conn.state);

// This marker affects feedback eligibility only. It never controls or clears
// native/input readiness and is never reset by an idle status or late reply.
export function markFeedbackUncertain(conn) { if (conn) conn.effectFeedbackUncertain = true; }
export const feedbackReady = conn => feedbackScopeReady(conn) && conn.state === 'idle'
  && conn.pending instanceof Map && conn.pending.size === 0 && conn.effectFeedbackUncertain !== true
  && conn.focusTailFeedbackPending !== true;

function accessibilityEvidence(r, target) {
  const ax = r.ax;
  return Boolean(r.ax_error == null && ax && !Array.isArray(ax) && ax.complete === true
    && Array.isArray(ax.nodes) && ax.nodes.length > 0 && ax.nodes.length <= 256
    && ['bundle_id','pid','window_id'].every(k => ax.target?.[k] === target[k])
    && ax.nodes.some(n => n && typeof n.ref === 'string' && n.ref.length > 0
      && typeof n.role === 'string' && /^AX[A-Za-z]+$/.test(n.role) && n.role !== 'AXUnknown'
      && n.diagnostic_only !== true && n.is_secure !== true));
}

export function feedbackNativeOutcomesSafe(result) {
  return result?.native_outcomes === undefined || Array.isArray(result.native_outcomes)
    && result.native_outcomes.every(o => o?.state === 'terminal' && o.mutation_blocked === false
      && o.cleanup?.completed === true && o.cleanup.tail_pending === false);
}

// Only the new Desktop contract can certify that a pending record describes an
// already delivered input with a detached owner-focus worker.
export function pendingFocusTailOutcome(outcome) {
  return outcome?.state === 'awaiting_focus_tail' && outcome.delivery_state === 'sent'
    && outcome.mutation_blocked === false && outcome.automatic_replay_allowed === false
    && outcome.error_code === null && Number.isSafeInteger(outcome.protection_lineage)
    && outcome.protection_lineage > 0 && outcome.cleanup?.completed === null
    && outcome.cleanup.target_cleanup_completed === true && outcome.cleanup.tail_pending === true;
}

export function focusTailFeedbackSnapshot(result) {
  const snapshot = result?.focus_tail_feedback;
  if (snapshot?.version !== 1 || !Number.isSafeInteger(snapshot.sequence) || snapshot.sequence <= 0
    || !['clear', 'pending', 'uncertain'].includes(snapshot.state)) return null;
  const outcomes = result.native_outcomes ?? [];
  if (!Array.isArray(outcomes)) return null;
  const pending = outcomes.some(pendingFocusTailOutcome);
  if (snapshot.state !== 'uncertain' && pending !== (snapshot.state === 'pending')) return null;
  const releasedWithoutRestoration = o => snapshot.state === 'uncertain'
    && o?.state === 'tail_authority_released'
    && (o.target_process_changed === true || o.owner_restoration_unverified === true)
    && o.owner_tail_disposition === 'revoked_clean' && o.mutation_blocked === false
    && o.automatic_replay_allowed === false && o.delivery_state === 'sent'
    && o.cleanup?.completed === null && o.cleanup.tail_pending === false
    && o.cleanup.target_cleanup_completed === true && o.cleanup.owner_restoration_verified === false;
  if (!outcomes.every(o => pendingFocusTailOutcome(o) || releasedWithoutRestoration(o)
    || feedbackNativeOutcomesSafe({ native_outcomes: [o] }))) return null;
  return snapshot;
}

export function createFeedbackProvenance() {
  const key = crypto.randomBytes(32), scopes = new WeakMap();
  function scope(conn) {
    if (!feedbackScopeReady(conn) || conn.effectFeedbackUncertain === true) return null;
    const pause = JSON.stringify(conn.pause), previous = scopes.get(conn);
    if (previous?.pause === pause) return previous.id;
    const id = crypto.randomUUID(); scopes.set(conn,{pause,id}); return id;
  }
  function context(actions,result,scopeId,startedAt) {
    if (!scopeId || !Array.isArray(actions) || actions.length !== 1) return undefined;
    const a = actions[0];
    if (!['act_window','observe_window'].includes(a.type) || typeof a.handle !== 'string' || !a.handle || a.handle.length > 256) return undefined;
    const observation = a.type === 'observe_window', r = observation ? result?.observation : result?.action_results?.length === 1 ? result.action_results[0] : null;
    // Strict diagnostic reads never acquire feedback or input provenance.
    if (r?.ax_read_only === true || r?.diagnostic_only === true || r?.input_authority === false) return undefined;
    const target = r?.target;
    if (r?.handle !== a.handle || !safeBundle(target?.bundle_id) || !Number.isSafeInteger(target?.pid) || target.pid <= 0
      || !Number.isSafeInteger(target?.window_id) || target.window_id <= 0) return undefined;
    const binding_hash = crypto.createHmac('sha256',key).update(JSON.stringify([scopeId,a.handle,target.bundle_id,target.pid,target.window_id])).digest('hex');
    const visual = observation && r.visual_actionable === true && typeof r.screenshot?.b64 === 'string' && r.screenshot.b64.length > 0
      && r.capture_metadata?.on_current_space === true;
    const accessibility = observation && accessibilityEvidence(r, target);
    const execution = r.execution;
    const delivery = execution?.delivery_state ?? r.delivery_state;
    const cleanup = execution?.cleanup?.completed ?? r.transaction?.cleanup?.completed;
    const safeMutation = !observation && r.type === 'act_window' && delivery === 'sent' && cleanup === true
      && result?.task_continuation?.current_resource_mutation_allowed !== false
      && !result?.execution?.mutation_blocked;
    return { scope_id:scopeId,binding_hash,kind:observation?'bound_observation':'bound_mutation',started_at_ms:startedAt,
      usable:result?.status==='ok' && result.executed===1 && feedbackNativeOutcomesSafe(result) && (!result.focus_tail_feedback || result.focus_tail_feedback.state === 'clear') && (observation ? (visual || accessibility)
        && r.content_freshness?.status !== 'may_be_stale' && r.capture_metadata?.on_current_space !== false : safeMutation),
      methods:observation?[...(visual?['visual']:[]),...(accessibility?['accessibility']:[])]:[] };
  }
  return {scope,context};
}
