// Computer Use Brain task runner (pure; device, model, clock injected).
//
// One task = one locked target (device + app [+ pid/window]). Loop:
//   fast path (no model) | observe -> model plan (<=3 actions) -> per action:
//   freshness check -> safety gate -> dispatch -> receipt -> local check.
// Back to the model only when a local check fails, an element changed/stale,
// a new dialog appeared, or all steps ran but the goal is not verified.
// Evidence is kept as three separate facts per step: delivered / changed /
// goal_verified. "changed" never implies done. Unknown receipts block (no replay).
import { isDeepStrictEqual } from 'node:util';
import { diffAx, renderAxCompact } from '../compact-observe.js';
import { matchFastPath } from './fast-path.js';
import { parsePlan } from './plan.js';
import { activatesFocusedControl, ruleCheck } from './gate.js';
import { imageToWindow } from './coords.js';
import { elementsUsable, newDialogAppeared, focusedIndex, hitTest, sameElement, elementName } from './elements.js';
import { stepCheck, goalCheck } from './verify.js';

export const TASK_STATES = Object.freeze(['running', 'waiting_user', 'passed', 'failed', 'blocked', 'cancelled', 'budget_exhausted', 'user_timeout', 'planned']);
export const TERMINAL_STATES = Object.freeze(new Set(['passed', 'failed', 'blocked', 'cancelled', 'budget_exhausted', 'user_timeout', 'planned']));
// Loose by default: model-call / duration caps are only a runaway guard, and
// waiting for the user has no timeout (null) unless a caller sets one.
// maxNoProgress stays: it stops a loop that keeps failing to change anything.
export const DEFAULT_LIMITS = Object.freeze({ maxModelCalls: 50, maxDurationMs: 30 * 60_000, maxNoProgress: 3, userTimeoutMs: null,
  freshMs: 5_000, backoffMs: [1_000, 2_000, 4_000] });
export const SCROLL_LINE_POINTS = 40;
// act_window scroll deltas are window logical points: positive delta_y scrolls down, positive delta_x scrolls right.
// Verified on a real Mac (TextEdit, a17bc5d): down/up/right/left all moved the expected way.
const SCROLL_DOWN_SIGN = 1;

const isPixelAction = (a) => (a.type === 'click' || a.type === 'scroll') && a.x !== undefined;

function samePixelObservation(previous, fresh) {
  return !!previous.image && !!fresh.image && !!fresh.observation_id &&
    previous.image.b64 === fresh.image.b64 && previous.image.mime === fresh.image.mime &&
    previous.image.width === fresh.image.width && previous.image.height === fresh.image.height &&
    !!previous.mapping && !!fresh.mapping &&
    Object.keys(previous.mapping).every(key => previous.mapping[key] === fresh.mapping[key]) &&
    diffAx(previous.nodes, fresh.nodes).unchanged;
}
class Stop extends Error { constructor(state, reason, extra = {}) { super(reason); this.state = state; this.reason = reason; this.extra = extra; } }
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
const isAbort = (e) => e?.name === 'AbortError' || e?.code === 'ABORT_ERR';

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(abortError()); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Summaries safe for logs/model history: kinds, indices and lengths only. */
export function actionSummary(a) {
  const s = { kind: a.type };
  if (a.element !== undefined) s.element = a.element;
  if (a.type === 'key') s.key = a.key;
  if (a.type === 'scroll') s.direction = a.direction;
  if (a.type === 'click' || (a.type === 'scroll' && a.x !== undefined)) s.pixel = true;
  if (a.type === 'type') s.text_len = a.text.length;
  if (a.type === 'set_value') s.text_len = a.value.length;
  if (a.type === 'wait') s.ms = a.ms;
  return s;
}

export class BrainTask {
  constructor({ id, goal, target, mode = 'background', device, model = null, log = null, limits = {},
    now = Date.now, sleep = defaultSleep, deviceId = null }) {
    if (typeof goal !== 'string' || !goal.trim() || goal.length > 2000) throw Object.assign(new Error('goal must be 1..2000 characters'), { status: 400, code: 'invalid_goal' });
    if (!target || typeof target.bundle_id !== 'string' || !target.bundle_id) throw Object.assign(new Error('target_app (bundle id) is required'), { status: 400, code: 'invalid_target' });
    if (!['dry_run', 'background'].includes(mode)) throw Object.assign(new Error('mode must be dry_run|background'), { status: 400, code: 'invalid_mode' });
    Object.assign(this, { id, goal: goal.trim(), mode, device, model, log, now, sleep, deviceId });
    this.target = { bundle_id: target.bundle_id, ...(target.pid !== undefined ? { pid: target.pid } : {}), ...(target.window_id !== undefined ? { window_id: target.window_id } : {}) };
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.state = 'running';
    this.reason = null;
    this.question = null;
    this.proposal = null;
    this.goalVerified = null;
    this.ledger = [];
    this.rounds = [];
    this.modelCalls = 0;
    this.noProgress = 0;
    this.dispatched = 0;
    this.startedAt = now();
    this.finishedAt = null;
    this.controller = new AbortController();
    this.waiter = null;
    this.done = null;
  }

  get signal() { return this.controller.signal; }

  view() {
    return { task_id: this.id, device_id: this.deviceId, state: this.state, reason: this.reason, mode: this.mode,
      target: this.target, goal_length: this.goal.length,
      ...(this.question ? { question: this.question } : {}),
      ...(this.proposal ? { proposal: this.proposal } : {}),
      goal_verified: this.goalVerified,
      counters: { model_calls: this.modelCalls, dispatched: this.dispatched, no_progress_rounds: this.noProgress, steps: this.ledger.length },
      rounds: this.rounds, ledger: this.ledger,
      started_at: new Date(this.startedAt).toISOString(), ...(this.finishedAt ? { finished_at: new Date(this.finishedAt).toISOString(), duration_ms: this.finishedAt - this.startedAt } : {}) };
  }

  emit(event, data) {
    try { this.log?.info?.(`brain ${JSON.stringify({ event, task_id: this.id, ...data })}`); } catch { /* logging never breaks a task */ }
  }

  start() { this.done = this.run(); return this.done; }

  /** Abort model calls and waits; already-dispatched input keeps its receipt. Resolves when the loop has exited. */
  async stop() {
    if (!TERMINAL_STATES.has(this.state)) this.controller.abort();
    await this.done;
    return this.view();
  }

  /** User answer to a pending question. */
  answer({ decision, note } = {}) {
    if (this.state !== 'waiting_user' || !this.waiter) throw Object.assign(new Error('task is not waiting for the user'), { status: 409, code: 'not_waiting' });
    if (!['approve', 'cancel'].includes(decision)) throw Object.assign(new Error('decision must be approve|cancel'), { status: 400, code: 'invalid_answer' });
    if (note !== undefined && (typeof note !== 'string' || note.length > 500)) throw Object.assign(new Error('note must be a string up to 500 characters'), { status: 400, code: 'invalid_answer' });
    this.waiter({ decision, note });
    return this.view();
  }

  finish(state, reason, extra = {}) {
    if (TERMINAL_STATES.has(this.state)) return;
    this.state = state; this.reason = reason; this.finishedAt = this.now();
    if (extra.goal_verified !== undefined) this.goalVerified = extra.goal_verified;
    this.emit('task_end', { state, reason, model_calls: this.modelCalls, dispatched: this.dispatched, duration_ms: this.finishedAt - this.startedAt });
  }

  checkStop() { if (this.signal.aborted) throw new Stop('cancelled', 'stopped_by_user'); }

  checkBudget() {
    this.checkStop();
    if (this.now() - this.startedAt >= this.limits.maxDurationMs) throw new Stop('budget_exhausted', 'time_budget');
    if (this.noProgress >= this.limits.maxNoProgress) throw new Stop('budget_exhausted', 'no_progress');
  }

  async run() {
    try {
      await this.loop();
    } catch (e) {
      if (e instanceof Stop) this.finish(e.state, e.reason, e.extra);
      else if (isAbort(e) || this.signal.aborted) this.finish('cancelled', 'stopped_by_user');
      else { this.emit('task_error', { message: String(e?.message || e).slice(0, 200) }); this.finish('failed', `internal:${String(e?.code || 'error').slice(0, 60)}`); }
    }
    return this.view();
  }

  async observe(image, round) {
    this.checkStop();
    const t0 = this.now();
    let obs;
    try { obs = await this.device.observe({ image }, { signal: this.signal }); }
    catch (e) {
      if (isAbort(e) || this.signal.aborted) throw new Stop('cancelled', 'stopped_by_user');
      throw new Stop('blocked', `observe_failed:${String(e?.code || 'error').slice(0, 60)}`);
    }
    this.checkStop();
    if (round) { round.observe_ms = (round.observe_ms || 0) + (this.now() - t0); round.image = round.image || !!obs.image; }
    this.lockTarget(obs);
    return obs;
  }

  // Lock pid/window on the first observation; any later mismatch blocks (never follow another window).
  // An observation without pid or window_id cannot be bound, so it pauses the task instead of guessing.
  lockTarget(obs) {
    const t = obs?.target || {};
    if (obs?.device_id != null && this.deviceId != null && String(obs.device_id) !== String(this.deviceId)) throw new Stop('blocked', 'device_changed');
    if (t.bundle_id !== this.target.bundle_id) throw new Stop('blocked', 'window_changed');
    for (const k of ['pid', 'window_id']) {
      if (t[k] === undefined || t[k] === null) throw new Stop('blocked', 'window_identity_missing');
      if (this.target[k] === undefined) this.target[k] = t[k];
      else if (String(this.target[k]) !== String(t[k])) throw new Stop('blocked', 'window_changed');
    }
  }

  async loop() {
    const fast = matchFastPath(this.goal);
    if (fast) return this.runFastPath(fast);
    if (!this.model) throw new Stop('failed', 'model_unavailable');
    let round = this.newRound('model');
    let obs = await this.observe(false, round);
    let note = null, wantImage = false;
    for (;;) {
      this.checkBudget();
      if ((wantImage || !elementsUsable(obs)) && !obs.image) {
        obs = await this.observe(true, round);
        if (wantImage && !obs.image) {
          this.noProgress++;
          note = 'a screenshot is unavailable for the bound window';
        }
      }
      wantImage = false;
      const plan = await this.callModel(obs, note, round);
      note = null;
      if (!plan.ok) {
        this.noProgress++; note = `previous output rejected: ${plan.error}`; round.plan = 'invalid';
        round = this.newRound('model'); continue;
      }
      const p = plan.plan;
      round.plan = p.ask_user ? 'ask_user' : p.done ? 'done' : p.need_image ? 'need_image' : 'actions';
      round.actions = p.actions.map(actionSummary);
      if (this.mode === 'dry_run') return this.finishDryRun(p, obs);
      if (p.need_image) {
        if (obs.image) {
          this.noProgress++;
          note = 'a screenshot was already included';
        } else {
          wantImage = true;
        }
        round = this.newRound('model');
        continue;
      }
      if (p.ask_user) {
        const ans = await this.waitUser({ kind: 'model_question', text: p.ask_user });
        round = this.newRound('model');
        obs = await this.observe(false, round);
        note = `user answered ${ans.decision}${ans.note ? `: ${ans.note}` : ''}`;
        this.noProgress = 0;
        continue;
      }
      if (p.done) {
        if (p.verify) {
          const v = goalCheck(p.verify, obs.nodes, obs.nodes);
          if (!v.ok) { this.noProgress++; note = `finish refused: local check ${v.reason}`; round = this.newRound('model'); continue; }
          throw new Stop('passed', 'goal_verified', { goal_verified: { by: 'local_ax', check: v.reason } });
        }
        throw new Stop('passed', 'model_finished_on_fresh_observation', { goal_verified: { by: 'model_on_fresh_observation', snapshot_id: obs.snapshot_id ?? null } });
      }
      const r = await this.executePlan(p, obs, round);
      if (r.verified) throw new Stop('passed', 'goal_verified', { goal_verified: { by: 'local_ax', check: r.verified } });
      if (r.progress) this.noProgress = 0; else this.noProgress++;
      obs = r.obs; note = r.note;
      round = this.newRound('model');
    }
  }

  newRound(source) {
    const r = { round: this.rounds.length + 1, source, observe_ms: 0, infer_ms: 0, image: false };
    this.rounds.push(r);
    return r;
  }

  async runFastPath(fast) {
    const round = this.newRound('fast_path');
    round.plan = 'actions'; round.actions = fast.actions.map(actionSummary);
    const obs = await this.observe(fast.actions.some(a => a.type === 'scroll'), round);
    const plan = { actions: fast.actions, expected_result: fast.expected_result, verify: null };
    if (this.mode === 'dry_run') return this.finishDryRun(plan, obs, 'fast_path');
    const r = await this.executePlan(plan, obs, round, { fastPath: true });
    if (r.allDelivered) throw new Stop('passed', 'fast_path_delivered', { goal_verified: { by: 'fast_path_receipt' } });
    throw new Stop('blocked', r.note || 'fast_path_not_completed');
  }

  finishDryRun(plan, obs, source = 'model') {
    // Same binding checks as a real dispatch; dry-run just never sends.
    this.checkStop();
    this.lockTarget(obs);
    this.proposal = { source, expected_result: plan.expected_result ?? null, done: !!plan.done, ask_user: plan.ask_user ?? null,
      verify: plan.verify ?? null, snapshot_id: obs.snapshot_id ?? null, image_sent: !!obs.image,
      actions: plan.actions.map(a => ({ ...a, gate: this.previewGate(a, obs) })) };
    throw new Stop('planned', 'dry_run_no_input');
  }

  previewGate(a, obs) {
    return { note: 'evaluated again before any real dispatch', ...this.ruleOnly(a, obs) };
  }

  ruleOnly(a, obs) {
    try {
      const { node } = this.resolveTarget(a, obs);
      return { ...ruleCheck({ action: a, node, target: this.target, obsTarget: obs.target }) };
    } catch (e) { return { verdict: 'deny', reason: e.code || 'invalid' }; }
  }

  async callModel(obs, note, round) {
    let attempt = 0;
    for (;;) {
      this.checkBudget();
      if (this.modelCalls >= this.limits.maxModelCalls) throw new Stop('budget_exhausted', 'model_call_budget');
      this.modelCalls++;
      const remaining = Math.max(1, this.limits.maxDurationMs - (this.now() - this.startedAt));
      const timeout = AbortSignal.timeout(remaining);
      const signal = AbortSignal.any([this.signal, timeout]);
      const t0 = this.now();
      let raw;
      try {
        raw = await this.model.plan({ goal: this.goal, elements_text: renderAxCompact({ snapshot_id: obs.snapshot_id, target: obs.target, nodes: obs.nodes, complete: obs.complete }),
          image: obs.image ? { mime: obs.image.mime, b64: obs.image.b64, width: obs.image.width, height: obs.image.height } : null,
          history: this.ledger.slice(-12).map(s => ({ round: s.round, ...s.action, gate: s.gate.verdict, delivery: s.delivery, changed: s.changed, local: s.local })),
          expected: note }, { signal });
      } catch (e) {
        round.infer_ms += this.now() - t0;
        if (this.signal.aborted) throw new Stop('cancelled', 'stopped_by_user');
        if (timeout.aborted) throw new Stop('budget_exhausted', 'time_budget');
        if (e?.status === 429 || e?.code === 'rate_limited') {
          if (attempt >= this.limits.backoffMs.length) throw new Stop('budget_exhausted', 'model_rate_limited');
          const wait = Math.min(this.limits.backoffMs[attempt++], Math.max(0, Number(e.retryAfterMs) || 0) || Infinity);
          this.emit('model_backoff', { ms: wait, attempt });
          await this.sleep(wait, this.signal).catch(() => { throw new Stop('cancelled', 'stopped_by_user'); });
          // Re-observe before retrying: the window may have changed while waiting.
          const fresh = await this.observe(!!obs.image, round);
          Object.assign(obs, { image: undefined, observation_id: undefined, mapping: undefined, consumed: false }, fresh);
          continue;
        }
        if (['model_unauthorized', 'model_unavailable'].includes(e?.code)) throw new Stop('failed', e.code);
        if (['model_bad_response', 'model_output_oversized'].includes(e?.code)) return { ok: false, error: e.code };
        throw new Stop('failed', `model_error:${String(e?.code || 'error').slice(0, 60)}`);
      }
      round.infer_ms += this.now() - t0;
      // A proposal that arrives after Stop is discarded.
      if (this.signal.aborted) throw new Stop('cancelled', 'stopped_by_user');
      return parsePlan(raw, { elementCount: obs.nodes.length, image: obs.image ? { width: obs.image.width, height: obs.image.height } : null });
    }
  }

  /** Resolve the element/point an action targets in `obs`. Throws {code} for local refusals. */
  resolveTarget(a, obs) {
    if (['press', 'type', 'set_value'].includes(a.type)) return { node: obs.nodes[a.element] ?? null };
    if (a.type === 'click' || (a.type === 'scroll' && a.x !== undefined)) {
      if (!obs.image || !obs.observation_id || obs.consumed) throw Object.assign(new Error('pixel action needs the unconsumed observation it was planned on'), { code: 'stale_observation' });
      const point = imageToWindow(a.x, a.y, obs.mapping);
      return { node: hitTest(obs.nodes, point.x, point.y), point };
    }
    if (a.type === 'key') { const i = focusedIndex(obs.nodes); return { node: i >= 0 ? obs.nodes[i] : null }; }
    return { node: null };
  }

  toDeviceStep(a, obs, resolved) {
    switch (a.type) {
      case 'press': return { kind: 'element', op: 'press', element: a.element, snapshot_id: obs.snapshot_id };
      case 'type': return { kind: 'element', op: 'type', element: a.element, snapshot_id: obs.snapshot_id, text: a.text };
      case 'set_value': return { kind: 'element', op: 'set_value', element: a.element, snapshot_id: obs.snapshot_id, value: a.value };
      case 'key': return { kind: 'key', key: a.key };
      case 'click': return { kind: 'pointer', op: 'click', x: resolved.point.x, y: resolved.point.y, observation_id: obs.observation_id };
      case 'scroll': {
        const n = (a.amount ?? 3) * SCROLL_LINE_POINTS;
        const delta = { up: [0, -SCROLL_DOWN_SIGN * n], down: [0, SCROLL_DOWN_SIGN * n], left: [-n, 0], right: [n, 0] }[a.direction];
        const p = resolved.point;
        return { kind: 'pointer', op: 'scroll', ...(p ? { x: p.x, y: p.y, observation_id: obs.observation_id } : { at: 'window_center' }), delta_x: delta[0], delta_y: delta[1] };
      }
    }
    return null;
  }

  record(entry) {
    this.ledger.push(entry);
    this.emit('step', { round: entry.round, action: entry.action, gate: entry.gate, delivery: entry.delivery, changed: entry.changed, local: entry.local, timings_ms: entry.timings_ms });
    return entry;
  }

  /**
   * Execute up to 3 planned actions one at a time.
   * Returns {obs, note, progress, verified?, allDelivered}.
   */
  async executePlan(plan, planObs, round, { fastPath = false } = {}) {
    let cur = planObs, progress = false, delivered = 0;
    const replan = (note) => ({ obs: cur, note, progress, allDelivered: false });
    for (let i = 0; i < plan.actions.length; i++) {
      const a = plan.actions[i];
      this.checkStop();
      if (this.now() - this.startedAt >= this.limits.maxDurationMs) throw new Stop('budget_exhausted', 'time_budget');
      const entry = { round: round.round, index: i, source: fastPath ? 'fast_path' : 'model', action: actionSummary(a), gate: null,
        delivery: 'not_attempted', changed: null, local: null, timings_ms: {} };
      if (a.type === 'wait') {
        entry.gate = { verdict: 'allow', reason: 'no_input' };
        await this.sleep(a.ms, this.signal).catch(() => { throw new Stop('cancelled', 'stopped_by_user'); });
        entry.delivery = 'local_wait'; this.record(entry); continue;
      }
      const planNode = a.element !== undefined ? planObs.nodes[a.element] : null;
      // Freshness: element actions are re-checked against the newest snapshot.
      if (a.element !== undefined && (cur !== planObs || this.now() - cur.at > this.limits.freshMs)) {
        if (cur === planObs) cur = await this.observe(false, round);
        if (!sameElement(planNode, cur.nodes[a.element])) {
          entry.gate = { verdict: 'refused', reason: 'stale_element' }; entry.delivery = 'not_sent'; this.record(entry);
          return replan(`step ${i + 1} refused: element [${a.element}] changed before execution (nothing sent); remaining steps dropped`);
        }
      }
      const pixel = isPixelAction(a);
      if (pixel && (cur !== planObs || cur.consumed || this.now() - cur.at > this.limits.freshMs)) {
        const canRefresh = cur === planObs && !cur.consumed;
        cur = await this.observe(true, round);
        // A refreshed id may carry the old point only when the visual and AX
        // evidence still agree. Never carry a point forward after input.
        if (!canRefresh || !samePixelObservation(planObs, cur)) {
          entry.gate = { verdict: 'refused', reason: 'stale_observation' }; entry.delivery = 'not_sent'; this.record(entry);
          return replan('screenshot changed or was consumed; replan on the new observation (nothing sent)');
        }
      }
      if (activatesFocusedControl(a) && this.now() - cur.at > this.limits.freshMs) cur = await this.observe(false, round);
      let resolved;
      try { resolved = this.resolveTarget(a, cur); }
      catch (e) {
        entry.gate = { verdict: 'refused', reason: e.code || 'invalid_target' }; entry.delivery = 'not_sent'; this.record(entry);
        return replan(`step ${i + 1} refused locally (${e.code}); nothing sent; remaining steps dropped`);
      }
      let gate = { ...ruleCheck({ action: a, node: resolved.node, target: this.target, obsTarget: cur.target }), source: 'rules' };
      entry.gate = gate;
      if (gate.verdict === 'deny') {
        this.record(entry);
        return replan(`step ${i + 1} denied by safety gate (${gate.reason}); nothing sent; remaining steps dropped`);
      }
      if (gate.verdict === 'ask_user') {
        this.record(entry);
        const ans = await this.waitUser({ kind: 'confirm_action', reason: gate.reason, action: actionSummary(a), element: resolved.node ? { role: resolved.node.role, name: elementName(resolved.node) } : null });
        if (ans.decision !== 'approve') throw new Stop('cancelled', 'user_cancelled');
        const approved = gate.reason;
        const approvedNode = resolved.node;
        const beforeApproval = cur;
        cur = await this.observe(pixel, round);
        if (pixel && (cur.observation_id === beforeApproval.observation_id || !samePixelObservation(beforeApproval, cur))) {
          return replan('the screenshot evidence changed or could not be refreshed after confirmation (nothing sent)');
        }
        if (a.element !== undefined && !sameElement(planNode, cur.nodes[a.element])) return { obs: cur, note: `user approved step ${i + 1} but the element changed; nothing sent`, progress: true, allDelivered: false };
        const again = { ...entry, gate: null, timings_ms: {} };
        resolved = this.resolveTarget(a, cur);
        if (pixel) {
          // AX refs are scoped to a snapshot. Compare the remaining target evidence,
          // including its frame and window identity, before honoring approval.
          const { ref: approvedRef, ...approvedEvidence } = approvedNode;
          const { ref: freshRef, ...freshEvidence } = resolved.node ?? {};
          if (!isDeepStrictEqual(approvedEvidence, freshEvidence)) {
            return replan('the pixel target changed after confirmation (nothing sent)');
          }
        }
        if (activatesFocusedControl(a) && !sameElement(approvedNode, resolved.node)) {
          return replan('the focused control changed after confirmation (nothing sent)');
        }
        gate = { ...ruleCheck({ action: a, node: resolved.node, target: this.target, obsTarget: cur.target, approved }), source: 'rules' };
        again.gate = gate;
        if (gate.verdict !== 'allow') { this.record(again); return { obs: cur, note: `step ${i + 1} still gated after approval (${gate.reason})`, progress: true, allDelivered: false }; }
        Object.assign(entry, again);
        // Remaining planned steps were dropped when the gate stopped; run only this one.
        plan = { ...plan, actions: plan.actions.slice(0, i + 1) };
      }
      // Check Stop and the device/window binding immediately before dispatch.
      this.checkStop();
      if (this.now() - this.startedAt >= this.limits.maxDurationMs) throw new Stop('budget_exhausted', 'time_budget');
      this.lockTarget(cur);
      const step = this.toDeviceStep(a, cur, resolved);
      const t0 = this.now();
      let receipt;
      try { receipt = await this.device.act(step, cur, this.signal); }
      catch { receipt = { delivery: 'unknown', error_code: 'device_error' }; }
      entry.timings_ms.dispatch = this.now() - t0;
      entry.delivery = receipt?.delivery || 'unknown';
      if (receipt?.error_code) entry.error_code = String(receipt.error_code).slice(0, 60);
      if (receipt?.call_id) entry.call_id = receipt.call_id;
      if (step.kind === 'pointer' && step.observation_id) cur.consumed = true;
      if (entry.delivery === 'delivered') { this.dispatched++; delivered++; }
      if (entry.delivery === 'not_sent' && this.signal.aborted) {
        this.record(entry);
        this.checkStop();
      }
      if (entry.delivery === 'unknown') { this.record(entry); throw new Stop('blocked', 'receipt_unconfirmed'); }
      if (entry.delivery === 'stale') {
        this.record(entry);
        cur = await this.observe(pixel, round);
        return replan(`step ${i + 1} refused by the device as stale (nothing sent); remaining steps dropped`);
      }
      if (entry.delivery === 'rate_limited') {
        this.record(entry);
        await this.sleep(this.limits.backoffMs[0], this.signal).catch(() => { throw new Stop('cancelled', 'stopped_by_user'); });
        cur = await this.observe(pixel, round);
        return replan(`step ${i + 1} not sent (device rate limit); re-observed`);
      }
      if (entry.delivery !== 'delivered') { this.record(entry); throw new Stop('blocked', `not_sent:${entry.error_code || 'device_refused'}`); }
      // Delivered. A stop now keeps this receipt and sends nothing more.
      if (this.signal.aborted) { this.record(entry); throw new Stop('cancelled', 'stopped_by_user'); }
      const v0 = this.now();
      let next = receipt.post && Array.isArray(receipt.post.nodes) ? receipt.post : null;
      if (!next) next = await this.observe(false, round);
      else this.lockTarget(next);
      const diff = diffAx(cur.nodes, next.nodes);
      entry.changed = !diff.unchanged;
      if (entry.changed) progress = true;
      const local = stepCheck(a, planNode, a.element, next.nodes, entry.changed);
      entry.local = local.reason;
      const dialog = newDialogAppeared(cur.nodes, next.nodes);
      entry.timings_ms.verify = this.now() - v0;
      this.record(entry);
      cur = next;
      if (dialog) return replan(`a new dialog appeared after step ${i + 1}`);
      if (!local.ok && !fastPath) return replan(`step ${i + 1} local check failed (${local.reason}); remaining steps dropped`);
    }
    if (plan.verify) {
      const t0 = this.now();
      const v = goalCheck(plan.verify, planObs.nodes, cur.nodes);
      if (this.ledger.length) this.ledger.at(-1).timings_ms.goal_verify = this.now() - t0;
      if (v.ok) return { obs: cur, verified: v.reason, progress: true, allDelivered: true };
      if (v.reason === 'value_unverifiable') return { obs: cur, note: 'all planned steps were delivered; the field exposes no value so the text cannot be read back - do NOT type it again; finish if nothing else is needed', progress: true, allDelivered: delivered > 0 };
      return { obs: cur, note: `all planned steps ran; goal check failed (${v.reason})`, progress, allDelivered: delivered > 0 };
    }
    return { obs: cur, note: 'all planned steps ran; goal not verified yet - check the new observation', progress, allDelivered: true };
  }

  waitUser(question) {
    this.checkStop();
    this.state = 'waiting_user';
    this.question = question;
    this.emit('waiting_user', { kind: question.kind, reason: question.reason ?? null });
    return new Promise((resolve, reject) => {
      const done = (fn) => { clearTimeout(timer); this.signal.removeEventListener('abort', onAbort); this.waiter = null; this.question = null; fn(); };
      const ms = this.limits.userTimeoutMs;
      const timer = Number.isFinite(ms) && ms > 0 ? setTimeout(() => done(() => reject(new Stop('user_timeout', 'no_answer'))), ms) : null;
      const onAbort = () => done(() => reject(new Stop('cancelled', 'stopped_by_user')));
      this.signal.addEventListener('abort', onAbort, { once: true });
      this.waiter = (ans) => done(() => {
        this.state = 'running';
        if (ans.decision === 'cancel') reject(new Stop('cancelled', 'user_cancelled'));
        else resolve(ans);
      });
    });
  }
}
