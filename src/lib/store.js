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

export function ensureDataDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

export class DeviceStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'devices.json');
    this.devices = new Map();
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
    for (const d of data.devices || []) {
      if (d && d.device_id && d.public_key) this.devices.set(d.device_id, d);
    }
  }

  save() {
    writeJsonAtomic(this.file, { version: 1, devices: [...this.devices.values()] });
  }

  get(id) { return this.devices.get(id) || null; }
  list() { return [...this.devices.values()]; }

  /** point = 65-byte uncompressed public key. */
  add({ point, name, osVersion, clientVersion, now }) {
    const d = {
      device_id: crypto.randomUUID(),
      name: name || 'Mac',
      public_key: point.toString('base64'),
      os_version: osVersion || '',
      client_version: clientVersion || '',
      created_at: new Date(now).toISOString(),
      last_seen_at: null,
    };
    this.devices.set(d.device_id, d);
    this.save();
    return d;
  }

  remove(id) {
    const had = this.devices.delete(id);
    if (had) this.save();
    return had;
  }

  /** Persisted on connect/disconnect only (not every heartbeat). */
  touch(id, now, extra = {}) {
    const d = this.devices.get(id);
    if (!d) return;
    d.last_seen_at = new Date(now).toISOString();
    Object.assign(d, extra);
    this.save();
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
