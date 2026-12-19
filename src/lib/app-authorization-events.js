import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
export const APP_AUTHORIZATION_EVENTS = 'app_authorization_events_v1';
const validId = v => typeof v === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(v);
const controls = c => c && c.paused !== true && c.pause?.paused !== true && ['idle', 'running'].includes(c.state)
  && validId(c.pause?.epoch) && Number.isSafeInteger(c.pause.generation)
  && c.pause.generation >= 0 && c.pause.emergency_stop === false && c.pause.reason === null;

// C4 currently targets one local runtime queue, not arbitrary agent sessions.
// Opt-in asserts this gateway belongs exclusively to that origin runtime.
export function createC4GrantNotifier({ script, singleOrigin = false, run = execFile } = {}) {
  let available = false;
  if (singleOrigin === true && typeof script === 'string' && script.startsWith('/')) {
    try {
      if (fs.statSync(script).isFile()) {
        fs.accessSync(script, fs.constants.R_OK);
        available = true;
      }
    } catch {
      // The optional adapter cannot deliver without a readable script.
    }
  }
  return { available, async notify(event) {
    if (!available) return { status: 'unavailable' };
    const content = 'Computer app authorization outcome (notification only): ' + JSON.stringify(event)
      + '\nCheck whether the original user task is still active. Freshly query controls and authorization, rebind and observe before planning any next action. Never replay the original mutation, resume controls, or clear an uncertainty barrier from this notification.';
    return new Promise(resolve => run(process.execPath, [script, 'enqueue', '--content', content,
      '--priority', '3', '--no-ack-suffix'], { timeout: 5000, maxBuffer: 4096, windowsHide: true }, (error, stdout) => {
      resolve(!error && /^OK: enqueued control \d+/m.test(stdout || '') ? { status: 'queued' } : { status: 'failed' });
    }));
  } };
}

export class GrantWatchRegistry {
  constructor({ hub, notifier = { available: false }, now = Date.now, ttlMs = 600_000, max = 64 }) {
    Object.assign(this, { hub, notifier, now, ttlMs, max }); this.watches = new Map(); this.results = new Map();
  }
  current(w) {
    return w.expires > this.now() && this.hub.live(w.conn.deviceId) === w.conn
      && this.hub.sessions.get(w.conn.deviceId)?.id === w.session && controls(w.conn)
      && w.conn.pause.epoch === w.epoch && w.conn.pause.generation === w.generation;
  }
  prune() {
    for (const [id, w] of this.watches) if (!this.current(w)) this.watches.delete(id);
    for (const [id, r] of this.results) if (r.expires <= this.now()) this.results.delete(id);
  }
  begin(conn, req) {
    this.prune();
    if (!this.notifier.available || !conn.capabilities.includes(APP_AUTHORIZATION_EVENTS) || !controls(conn)
      || !Number.isSafeInteger(conn.authorization?.revision)) return null;
    if (this.watches.size >= this.max) this.watches.delete(this.watches.keys().next().value);
    const id = crypto.randomUUID();
    const w = { id, conn, call: req.call_id, session: req.session_id, epoch: conn.pause.epoch,
      generation: conn.pause.generation, revision: conn.authorization.revision, expires: this.now() + this.ttlMs };
    this.watches.set(id, w); req.authorization_watch_id = id; return w;
  }
  result(w, result) {
    if (!w || !this.watches.has(w.id)) return;
    const proof = result?.app_authorization_watch;
    const bundle = result?.error?.details?.app_grant?.bundle_id;
    if (!this.current(w) || result?.status !== 'needs_app_grant' || result?.error?.code !== 'app_not_granted'
      || proof?.id !== w.id || typeof bundle !== 'string' || bundle.length > 255 || proof.bundle_id !== bundle) {
      this.watches.delete(w.id); return;
    }
    w.bundle = bundle; w.proved = true;
    if (w.event) this.consume(w, w.event);
  }
  event(conn, event) {
    this.prune();
    const w = this.watches.get(event.watch_id);
    if (!w || w.conn !== conn || event.call_id !== w.call || event.session_id !== w.session
      || !validId(event.event_id) || typeof event.bundle_id !== 'string' || event.bundle_id.length > 255 || !['allowed', 'denied', 'cancelled', 'revoked'].includes(event.outcome)
      || event.automatic_replay_allowed !== false || event.pause?.epoch !== w.epoch
      || event.pause?.generation !== w.generation || !Number.isSafeInteger(event.authorization_revision)
      || event.authorization_revision < w.revision || event.authorization_revision !== conn.authorization.revision) return false;
    if (!w.proved) {
      if (!w.event) w.event = { event_id: event.event_id, call_id: w.call, session_id: w.session,
        watch_id: w.id, bundle_id: event.bundle_id, outcome: event.outcome,
        authorization_revision: event.authorization_revision,
        pause: { epoch: w.epoch, generation: w.generation }, automatic_replay_allowed: false };
      return true;
    }
    return this.consume(w, event);
  }
  consume(w, event) {
    if (!this.current(w) || event.bundle_id !== w.bundle
      || event.authorization_revision !== w.conn.authorization.revision) { this.watches.delete(w.id); return false; }
    this.watches.delete(w.id); // consume before async queue, no retries
    const record = { call_id: w.call, session_id: w.session, device_id: w.conn.deviceId,
      outcome: event.outcome, status: 'queueing', expires: this.now() + this.ttlMs };
    this.results.set(w.id, record);
    while (this.results.size > this.max) this.results.delete(this.results.keys().next().value);
    Promise.resolve().then(() => this.current(w) && event.authorization_revision === w.conn.authorization.revision ? this.notifier.notify({
      device_id: w.conn.deviceId, session_id: w.session, call_id: w.call,
      outcome: event.outcome, authorization_revision: event.authorization_revision, automatic_replay_allowed: false,
    }) : { status: 'cancelled' }).then(r => { record.status = ['queued', 'failed', 'unavailable', 'cancelled'].includes(r?.status) ? r.status : 'failed'; }, () => { record.status = 'failed'; });
    return true;
  }
  snapshot() {
    this.prune();
    return { available: this.notifier.available === true, target: this.notifier.available ? 'single_origin_runtime' : null,
      pending: this.watches.size, outcomes: [...this.results.values()].map(({ expires, ...r }) => r) };
  }
}
