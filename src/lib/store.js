// Paired-device store: one JSON file (devices.json, mode 0600) in the data
// dir, written atomically (tmp + rename). The service process is the only
// writer; the CLI goes through the agent lane.
//
// Pairing codes live in memory only (hash + expiry): they are one-shot and
// short-lived, and a restart simply invalidates outstanding codes.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { hashPairingCode, newPairingCode, normalizePairingCode, PAIRING_CODE_LEN } from './crypto.js';

import { safeAccountIdentity } from './account-session.js';

const WORKSPACE_FENCE_RETENTION_MS = 24 * 60 * 60_000;
const WORKSPACE_UNPAIR_REPORT_RETENTION_MS = 7 * WORKSPACE_FENCE_RETENTION_MS;
const WORKSPACE_UNPAIR_PAGE_SIZE = 50;

function workspaceFence(state, requestId, now) {
  return { state, request_id: requestId, remove_after: now + WORKSPACE_FENCE_RETENTION_MS };
}

export function ensureDataDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export class DeviceStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'devices.json');
    this.devices = new Map();
    this.workspace = new Map();
    this.load();
  }

  load() {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw new Error(`cannot read ${this.file}: ${err.message}`);
    }
    for (const [connectionId, record] of Object.entries(data.workspace_enrollments || {})) {
      this.workspace.set(connectionId, record);
    }
    for (const d of data.devices || []) {
      if (d && d.device_id && d.public_key) this.devices.set(d.device_id, d);
    }
  }

  save(devices = this.devices, workspace = this.workspace) {
    writeJsonAtomic(this.file, {
      version: 1, devices: [...devices.values()],
      ...(workspace.size ? { workspace_enrollments: Object.fromEntries(workspace) } : {}),
    });
    this.devices = devices;
    this.workspace = workspace;
  }

  workspaceEnrollment(connectionId) { return this.workspace.get(connectionId) || null; }

  setWorkspaceEnrollment(connectionId, record) {
    const workspace = new Map(this.workspace).set(connectionId, record);
    this.save(this.devices, workspace);
  }

  expireWorkspaceEnrollment(connectionId, requestId, now) {
    this.setWorkspaceEnrollment(connectionId, workspaceFence('expired', requestId, now));
  }

  pruneWorkspaceEnrollments(now) {
    const workspace = new Map(this.workspace);
    let changed = false;
    for (const [id, record] of workspace) {
      if (record.state === 'pending') {
        // Legacy pending records have no persisted deadline or surviving ticket.
        const expiredAt = Number.isFinite(record.expires_at) ? record.expires_at : now;
        if (expiredAt > now) continue;
        workspace.set(id, workspaceFence('expired', record.request_id, expiredAt));
        changed = true;
      }
      const fence = workspace.get(id);
      if (fence.state !== 'expired' && fence.state !== 'revoked') continue;
      if (!Number.isFinite(fence.remove_after)) {
        workspace.set(id, workspaceFence(fence.state, fence.request_id, now));
        changed = true;
      } else if (fence.remove_after <= now) {
        workspace.delete(id);
        changed = true;
      }
    }
    if (changed) this.save(this.devices, workspace);
  }

  revokeWorkspaceEnrollment(connectionId, requestId, now) {
    const existing = this.workspaceEnrollment(connectionId);
    if (existing?.state === 'revoked') return null;
    const workspace = new Map(this.workspace).set(connectionId,
      workspaceFence('revoked', existing?.request_id || requestId, now));
    const devices = new Map(this.devices);
    if (existing?.device_id) devices.delete(existing.device_id);
    this.save(devices, workspace);
    return existing?.device_id || null;
  }

  get(id) { return this.devices.get(id) || null; }
  list() { return [...this.devices.values()]; }

  /** point = 65-byte uncompressed public key. */
  add({ point, name, osVersion, clientVersion, accountIdentity, now, workspaceReceipt, manual = false }) {
    const d = {
      device_id: crypto.randomUUID(),
      name: name || 'Mac',
      public_key: point.toString('base64'),
      os_version: osVersion || '',
      client_version: clientVersion || '',
      ...safeAccountIdentity(accountIdentity),
      created_at: new Date(now).toISOString(),
      last_seen_at: null,
      ...(manual ? { pairing_source: 'manual' } : {}),
    };
    const devices = new Map(this.devices).set(d.device_id, d);
    if (workspaceReceipt) {
      const { connectionId, ticketHash, expiresAt } = workspaceReceipt;
      const pending = this.workspaceEnrollment(connectionId);
      if (pending?.state !== 'pending') throw new Error('workspace enrollment is no longer pending');
      const workspace = new Map(this.workspace).set(connectionId, {
        state: 'paired', request_id: pending.request_id, device_id: d.device_id,
        ticket_hash: ticketHash, receipt_expires_at: expiresAt,
        ...(pending.org_id ? { org_id: pending.org_id } : {}),
      });
      this.save(devices, workspace);
    } else {
      this.save(devices);
    }
    return d;
  }

  remove(id, now = Date.now(), { reportWorkspaceUnpair = false } = {}) {
    if (!this.devices.has(id)) return false;
    const devices = new Map(this.devices);
    devices.delete(id);
    const workspace = new Map(this.workspace);
    for (const [connectionId, record] of workspace) {
      if (record.device_id !== id) continue;
      const fence = workspaceFence('revoked', record.request_id, now);
      if (reportWorkspaceUnpair && record.state === 'paired') {
        // Commit the report with device removal so a restart cannot lose it
        // between disconnecting the device and notifying Workspace.
        fence.remove_after = now + WORKSPACE_UNPAIR_REPORT_RETENTION_MS;
        fence.unpair_report = {
          connection_id: connectionId, request_id: record.request_id, device_id: id,
          ...(record.org_id ? { org_id: record.org_id } : {}),
        };
      }
      workspace.set(connectionId, fence);
      break;
    }
    this.save(devices, workspace);
    return true;
  }

  workspaceUnpairReports(after = '', now = Date.now()) {
    const reports = [...this.workspace.entries()]
      .filter(([id, record]) => id > after && record.unpair_report && record.remove_after > now)
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, WORKSPACE_UNPAIR_PAGE_SIZE + 1)
      .map(([, record]) => record.unpair_report);
    const hasMore = reports.length > WORKSPACE_UNPAIR_PAGE_SIZE;
    if (hasMore) reports.pop();
    return { reports, ...(hasMore ? { next_cursor: reports.at(-1).connection_id } : {}) };
  }

  acknowledgeWorkspaceUnpair(connectionId, requestId, deviceId) {
    const record = this.workspace.get(connectionId);
    const report = record?.unpair_report;
    if (!report || report.request_id !== requestId || report.device_id !== deviceId) return false;
    const fence = workspaceFence('revoked', record.request_id, record.remove_after - WORKSPACE_UNPAIR_REPORT_RETENTION_MS);
    this.save(this.devices, new Map(this.workspace).set(connectionId, fence));
    return true;
  }

  /** Persisted on connect/disconnect only (not every heartbeat). */
  touch(id, now, extra = {}) {
    const d = this.devices.get(id);
    if (!d) return;
    const devices = new Map(this.devices).set(id, { ...d, last_seen_at: new Date(now).toISOString(), ...extra });
    this.save(devices);
  }
}

export class PairingCodes {
  constructor(ttlMs) {
    this.ttlMs = ttlMs;
    this.codes = new Map(); // hash -> {expiresAt, name}
  }

  create(now, name) {
    this.prune(now);
    const code = newPairingCode();
    const expiresAt = now + this.ttlMs;
    this.codes.set(hashPairingCode(code), { expiresAt, name: name || '' });
    return { code, expires_at: new Date(expiresAt).toISOString() };
  }

  /** One-shot: returns the entry and deletes it, or null. */
  consume(code, now) {
    this.prune(now);
    if (normalizePairingCode(code).length !== PAIRING_CODE_LEN) return null;
    const h = hashPairingCode(code);
    const e = this.codes.get(h);
    if (!e) return null;
    this.codes.delete(h);
    return now < e.expiresAt ? e : null;
  }

  prune(now) {
    for (const [h, e] of this.codes) if (now >= e.expiresAt) this.codes.delete(h);
  }
}

/** Sliding-window failure limiter (per key + global). */
export class FailLimiter {
  constructor({ perKey, global, windowMs }) {
    Object.assign(this, { perKey, global, windowMs });
    this.byKey = new Map();
    this.all = [];
  }

  _prune(list, now) { return list.filter((t) => now - t < this.windowMs); }

  allow(key, now) {
    this.all = this._prune(this.all, now);
    const k = this._prune(this.byKey.get(key) || [], now);
    if (k.length) this.byKey.set(key, k); else this.byKey.delete(key);
    return k.length < this.perKey && this.all.length < this.global;
  }

  fail(key, now) {
    const k = this._prune(this.byKey.get(key) || [], now);
    k.push(now);
    this.byKey.set(key, k);
    this.all.push(now);
  }
}
