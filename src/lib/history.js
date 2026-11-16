// Reference-only operation memory. Never stores input payloads, scene content,
// coordinates, handles, observations or authority. All records are reconstructed
// from explicit metadata allowlists on write, on load, and on query.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { actionKinds, resultDiagnostic, safeId, safePhaseTiming } from './diagnostics.js';

export const HISTORY_LIMITS = Object.freeze({ perDevice: 1000, global: 4000, bytes: 8 * 1024 * 1024, ttlMs: 30 * 24 * 60 * 60 * 1000, query: 100 });
const STATUSES = ['ok', 'error', 'paused', 'blocked_by_policy', 'denied_by_user', 'needs_app_grant', 'unknown'];
const TYPES = ['get_app','get_window','observe_window','act_window','launch_app','screenshot','click','double_click','move','drag','scroll','keypress','type','paste','wait','focus_app','list_apps','list_windows','ax_click','ax_inspect','ax_snapshot','ax_action','ax_set_value','ax_type','background_click','background_double_click','background_move','background_drag','background_scroll','background_keypress','background_type','file_roots','file_list','file_stat','file_upload'];
const KINDS = ['click','double_click','open','move','drag','scroll','press','type','paste','focus_field','choose_file'];
const ROUTES = ['background','foreground','accessibility','existing_background_pointer','ax_press','ax_open','ax_show_menu','native_pointer','native_keyboard','ax_selected_text'];
const MECHANISMS = ['AXPress','AXOpen','AXShowMenu','AXSelectedText','AXMenuItem','SLEventPostToPid','CGEventPostToPid','NSRunningApplicationActivate','NSWorkspaceActivate','CGEventUnicode','CGEventKey','AXFileChooser','SLEventPostToPid:paste'];
const DELIVERY = ['not_sent','sent','partial','uncertain','partial_or_uncertain','unknown'];
const pick = (value, allowed) => allowed.includes(value) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1e7 ? value : null;
const flag = value => typeof value === 'boolean' ? value : null;
export const safeBundle = value => typeof value === 'string' && value.length <= 255 && /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+$/.test(value) ? value : null;
const fail = (code, message = 'Operation history is unavailable') => Object.assign(new Error(message), { code, status: 503 });
const timing = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(
  ['validation','dispatch_roundtrip','result_processing','total'].filter(key => Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= 86_400_000).map(key => [key,value[key]])) : null;
const safeError = value => resultDiagnostic({ status: 'error', error: { code: value } }).error_code;
function clean(record) {
  return { history_id: safeId(record?.history_id), call_id: safeId(record?.call_id), session_id: safeId(record?.session_id), device_id: safeId(record?.device_id),
    recorded_at_ms: Number.isSafeInteger(record?.recorded_at_ms) && record.recorded_at_ms >= 0 ? record.recorded_at_ms : null,
    app_bundles: [...new Set((Array.isArray(record?.app_bundles) ? record.app_bundles : []).slice(0, 32).map(safeBundle).filter(Boolean))].slice(0,11),
    interaction_policy: pick(record?.interaction_policy, ['background_only','background_preferred','foreground_allowed']),
    actions: (Array.isArray(record?.actions) ? record.actions : []).slice(0, 10).map(a => ({ type: pick(a?.type, TYPES) || 'unknown', ...(a?.type === 'act_window' ? { action: pick(a.action, KINDS) || 'unknown' } : {}), ...((a?.type === 'type' || a?.type === 'act_window' && a.action === 'press') && ['auto','foreground'].includes(a.delivery_mode) ? { delivery_mode: a.delivery_mode } : {}), ...(a?.type === 'file_upload' && ['begin','commit','abort'].includes(a.operation) ? { operation: a.operation } : {}) })),
    status: pick(record?.status, STATUSES) || 'unknown', error_code: record?.error_code === null ? null : safeError(record?.error_code) || 'unknown', executed: count(record?.executed),
    receipts: (Array.isArray(record?.receipts) ? record.receipts : []).slice(0, 10).map(r => ({ type: pick(r?.type, TYPES) || 'unknown', route: pick(r?.route, ROUTES), mechanism: pick(r?.mechanism, MECHANISMS), delivery_state: pick(r?.delivery_state, DELIVERY), events_posted: count(r?.events_posted), ax_actions_attempted: count(r?.ax_actions_attempted), cleanup_completed: flag(r?.cleanup_completed) })),
    delivery_state: pick(record?.delivery_state, DELIVERY), cleanup_completed: flag(record?.cleanup_completed),
    phase_timing_ms: safePhaseTiming(record?.phase_timing_ms), gateway_timing_ms: timing(record?.gateway_timing_ms),
    effect_verified: false, automatic_replay_allowed: false, requires_fresh_observation: true };
}
export function historyRecord({ deviceId, actions, result, app, policy, now = Date.now() }) {
  const d = resultDiagnostic(result);
  return clean({ history_id: crypto.randomUUID(), call_id: result?.call_id, session_id: result?.session_id, device_id: deviceId, recorded_at_ms: now,
    app_bundles: [app, ...(Array.isArray(actions) ? actions : []).slice(0, 10).map(a => a?.bundle_id), result?.window_handle?.target?.bundle_id, result?.observation?.target?.bundle_id, ...(Array.isArray(result?.action_results) ? result.action_results : []).slice(0,10).map(r => r?.target?.bundle_id)].filter(Boolean), interaction_policy: policy, actions: actionKinds(actions).map((a,i) => ({ ...(actions?.[i]?.type?.startsWith('file_') && TYPES.includes(actions[i].type) ? {type:actions[i].type,...(actions[i].type==='file_upload'?{operation:actions[i].operation}:{})} : a), ...(a.type === 'type' && ['auto','foreground'].includes(actions?.[i]?.delivery_mode) ? { delivery_mode: actions[i].delivery_mode } : {}), ...(a.type === 'act_window' && a.action === 'press' && ['auto','foreground'].includes(actions?.[i]?.action?.delivery_mode) ? { delivery_mode: actions[i].action.delivery_mode } : {}) })),
    status: d.status, error_code: d.error_code, executed: d.executed, receipts: d.receipts,
    delivery_state: result?.execution?.delivery_state ?? result?.delivery_state,
    cleanup_completed: result?.execution?.cleanup?.completed, phase_timing_ms: result?.phase_timing_ms, gateway_timing_ms: result?.gateway_timing_ms });
}
export function validateHistoryQuery(search) {
  const allowed = new Set(['device','app','action','status','limit','call_id']);
  const q = {};
  for (const [key, value] of search) {
    if (!allowed.has(key) || Object.hasOwn(q, key)) throw Object.assign(new Error('Invalid history query fields'), { status: 400, code: 'invalid_history_query' });
    q[key] = value;
  }
  if (q.device !== undefined && !safeId(q.device)) throw Object.assign(new Error('device must be a paired device ID'), { status: 400, code: 'invalid_history_query' });
  if (q.app !== undefined && !safeBundle(q.app)) throw Object.assign(new Error('app must be an exact bundle ID'), { status: 400, code: 'invalid_history_query' });
  if (q.action !== undefined && ![...TYPES, ...KINDS].includes(q.action)) throw Object.assign(new Error('Unsupported history action'), { status: 400, code: 'invalid_history_query' });
  if (q.status !== undefined && !STATUSES.includes(q.status)) throw Object.assign(new Error('Unsupported history status'), { status: 400, code: 'invalid_history_query' });
  if (q.call_id !== undefined && !safeId(q.call_id)) throw Object.assign(new Error('call_id must be a reference ID'), { status: 400, code: 'invalid_history_query' });
  const limit = q.limit === undefined ? 20 : /^\d+$/.test(q.limit) ? Number(q.limit) : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMITS.query) throw Object.assign(new Error('History limit must be 1..100'), { status: 400, code: 'invalid_history_query' });
  return { ...q, limit };
}

export class OperationHistory {
  constructor(dataDir, { now = Date.now } = {}) {
    this.now = now; this.records = []; this.error = null; this.fileIdentity = null;
    try {
      this.base = fs.realpathSync(dataDir); this.baseStat = fs.statSync(this.base);
      if (!this.baseStat.isDirectory() || this.baseStat.uid !== process.getuid?.()) throw fail('history_unsafe_store');
      this.dir = path.join(this.base, 'operation-history');
      try { fs.mkdirSync(this.dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      this.dirStat = this._statDirectory(); this.file = path.join(this.dir, 'calls.json');
      this._load();
    } catch (e) { this.error = e.code?.startsWith('history_') ? e.code : 'history_unavailable'; this.records = []; }
  }
  _statDirectory() {
    const s = fs.lstatSync(this.dir);
    if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.mode & 0o777) !== 0o700) throw fail('history_unsafe_store');
    return s;
  }
  _checkDirectory() {
    if (this.error) throw fail(this.error);
    const base = fs.lstatSync(this.base), current = this._statDirectory();
    if (base.dev !== this.baseStat.dev || base.ino !== this.baseStat.ino || current.dev !== this.dirStat.dev || current.ino !== this.dirStat.ino) throw fail('history_store_changed');
  }
  _validFile(s) { return s.isFile() && s.uid === process.getuid?.() && (s.mode & 0o777) === 0o600 && s.nlink === 1 && s.size <= HISTORY_LIMITS.bytes; }
  _checkFile(expected = this.fileIdentity) {
    let s;
    try { s = fs.lstatSync(this.file); } catch (e) { if (e.code === 'ENOENT' && !expected) return null; throw fail('history_store_changed'); }
    if (!this._validFile(s) || !expected || s.dev !== expected.dev || s.ino !== expected.ino || s.size !== expected.size || s.mtimeMs !== expected.mtimeMs || s.ctimeMs !== expected.ctimeMs) throw fail('history_store_changed');
    return s;
  }
  _load() {
    this._checkDirectory(); let fd;
    try { fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
    catch (e) { if (e.code === 'ENOENT') return; throw fail('history_unsafe_store'); }
    try {
      const before = fs.fstatSync(fd);
      if (!this._validFile(before)) throw fail('history_unsafe_store');
      const buffer = Buffer.alloc(HISTORY_LIMITS.bytes + 1); let length = 0;
      while (length < buffer.length) { const n = fs.readSync(fd, buffer, length, buffer.length - length, length); if (!n) break; length += n; }
      if (length > HISTORY_LIMITS.bytes || length !== before.size) throw fail('history_corrupt');
      const parsed = JSON.parse(buffer.subarray(0,length).toString('utf8'));
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.calls) || parsed.calls.length > HISTORY_LIMITS.global || Object.keys(parsed).sort().join() !== 'calls,version') throw fail('history_corrupt');
      const ids = new Set();
      for (const raw of parsed.calls) {
        const r = clean(raw);
        if (!r.history_id || !r.device_id || r.recorded_at_ms === null || r.recorded_at_ms > this.now() || ids.has(r.history_id) || !isDeepStrictEqual(raw, r)) throw fail('history_corrupt');
        ids.add(r.history_id);
      }
      this.fileIdentity = before; this._checkFile(before);
      const after = fs.fstatSync(fd);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw fail('history_store_changed');
      this.records = this._bounded(parsed.calls);
      if (!isDeepStrictEqual(this.records, parsed.calls)) this._persist(this.records);
    } catch (e) { throw e.code?.startsWith('history_') ? e : fail('history_corrupt'); }
    finally { fs.closeSync(fd); }
  }
  _bounded(records) {
    const counts = new Map(), now = this.now();
    const kept = []; let bytes = Buffer.byteLength('{"version":1,"calls":[]}\n');
    for (const r of [...records].sort((a,b) => b.recorded_at_ms - a.recorded_at_ms)) {
      const n = counts.get(r.device_id) || 0;
      if (r.recorded_at_ms > now || now - r.recorded_at_ms >= HISTORY_LIMITS.ttlMs || n >= HISTORY_LIMITS.perDevice || kept.length >= HISTORY_LIMITS.global) continue;
      const size = Buffer.byteLength(JSON.stringify(r)) + 1;
      if (bytes + size > HISTORY_LIMITS.bytes) break;
      kept.push(r); bytes += size; counts.set(r.device_id,n+1);
    }
    return kept;
  }
  append(record) {
    const r = clean(record);
    if (!r.history_id || !r.device_id || r.recorded_at_ms === null || !isDeepStrictEqual(record,r)) return null;
    return this._persist(this._bounded([r, ...this.records])) ? r.history_id : null;
  }
  _persist(next) {
    let temp, fd;
    try {
      this._checkDirectory(); this._checkFile();
      const data = JSON.stringify({ version: 1, calls: next }) + '\n';
      temp = path.join(this.dir, `.calls-${crypto.randomUUID()}.tmp`);
      fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      fs.writeFileSync(fd,data); fs.fsyncSync(fd); const tempStat = fs.fstatSync(fd);
      this._checkDirectory(); this._checkFile();
      const namedTemp = fs.lstatSync(temp);
      if (namedTemp.dev !== tempStat.dev || namedTemp.ino !== tempStat.ino || !this._validFile(namedTemp)) throw fail('history_store_changed');
      fs.renameSync(temp,this.file); temp = null;
      this.fileIdentity = fs.fstatSync(fd); this._checkFile();
      const directory = fs.openSync(this.dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
      this.records = next; return true;
    } catch (e) { this.error = e.code?.startsWith('history_') ? e.code : 'history_unavailable'; this.records = []; return null; }
    finally {
      if (temp && fd !== undefined) { try { const a = fs.fstatSync(fd), b = fs.lstatSync(temp); if (a.dev === b.dev && a.ino === b.ino) fs.unlinkSync(temp); } catch { /* Only our own failed temporary file may be removed. */ } }
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  prune() {
    if (this.error) return false;
    const next = this._bounded(this.records);
    return next.length === this.records.length || this._persist(next);
  }
  query({ device, app, action, status, call_id, limit = 20 }) {
    if (!safeId(device) || !Number.isInteger(limit) || limit < 1 || limit > HISTORY_LIMITS.query) throw Object.assign(new Error('Invalid history query bounds'), { status: 400, code: 'invalid_history_query' });
    try { this._checkDirectory(); this._checkFile(); if (!this.prune()) throw fail(this.error || 'history_unavailable'); }
    catch (e) { this.error = e.code?.startsWith('history_') ? e.code : 'history_unavailable'; this.records = []; throw fail(this.error); }
    return this._bounded(this.records).filter(r => r.device_id === device && (!app || r.app_bundles.includes(app)) && (!status || r.status === status)
      && (!call_id || r.call_id === call_id || r.history_id === call_id) && (!action || r.actions.some(a => a.type === action || a.action === action))).slice(0,limit).map(r => clean(r));
  }
}
