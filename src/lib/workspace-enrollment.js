import crypto from 'node:crypto';
import { parseDevicePublicKey, publicKeyFromPoint } from './crypto.js';
import { CLOSE_UNPAIRED } from './hub.js';

const TICKET_TTL_MS = 5 * 60_000;
const MAX_PENDING_TICKETS = 128;
const ONLINE_WAIT_MS = 75_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const TICKET = /^[A-Za-z0-9_-]{43}$/;

function refusal(status, code) {
  return Object.assign(new Error(code), { status, code });
}

function validUuid(value) {
  return typeof value === 'string' && UUID.test(value) && value !== NIL_UUID;
}

function operation(input) {
  if (!validUuid(input?.connection_id) || !validUuid(input.request_id)) {
    throw refusal(400, 'invalid_enrollment_operation');
  }
  return { connectionId: input.connection_id, requestId: input.request_id };
}

function publicPoint(input) {
  if (typeof input !== 'string' || input.length !== 124) return null;
  const point = parseDevicePublicKey(input);
  return point && publicKeyFromPoint(point).export({ format: 'der', type: 'spki' }).toString('base64') === input
    ? point
    : null;
}

function ticketHash(ticket) {
  return crypto.createHash('sha256').update(ticket).digest();
}

function signatureValid(point, input) {
  if (typeof input.proof !== 'string' || input.proof.length > 104) return false;
  const proof = Buffer.from(input.proof, 'base64');
  if (!proof.length || proof.toString('base64') !== input.proof) return false;
  const message = ['openmax-desktop-enrollment-v1', input.connection_id, input.request_id, input.ticket, input.public_key].join('\n');
  try {
    return crypto.verify('sha256', Buffer.from(message), publicKeyFromPoint(point), proof);
  } catch {
    return false;
  }
}

/** Owns enrollment tickets in memory and commits a redeemed device and its binding together. */
export class WorkspaceEnrollment {
  constructor(store, hub, now = Date.now, onlineWaitMs = ONLINE_WAIT_MS) {
    this.store = store;
    this.hub = hub;
    this.now = now;
    this.onlineWaitMs = Math.min(onlineWaitMs, ONLINE_WAIT_MS);
    this.tickets = new Map();
    this.waiters = new Set();
  }

  pruneTickets(now) {
    for (const [id, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(id);
    }
  }

  prune() {
    const now = this.now();
    this.pruneTickets(now);
    this.store.pruneWorkspaceEnrollments(now);
    this.recheckWaiters();
  }

  issue(input) {
    const { connectionId, requestId } = operation(input);
    const point = publicPoint(input.public_key);
    if (!point || typeof input.device_name !== 'string' || !input.device_name.trim() ||
        input.device_name.length > 120 || /[\x00-\x1f\x7f]/.test(input.device_name)) {
      throw refusal(400, 'invalid_enrollment_device');
    }
    const current = this.store.workspaceEnrollment(connectionId);
    const now = this.now();
    this.pruneTickets(now);
    if (current) {
      if (current.state === 'revoked') throw refusal(410, 'enrollment_revoked');
      if (current.request_id !== requestId) throw refusal(409, 'enrollment_request_mismatch');
      if (current.state === 'paired') throw refusal(409, 'enrollment_already_paired');
      const ticket = this.tickets.get(connectionId);
      if (!ticket) throw refusal(410, 'enrollment_expired');
      if (!ticket.point.equals(point) || ticket.name !== input.device_name.trim()) {
        throw refusal(409, 'enrollment_device_mismatch');
      }
      return { ticket: ticket.value, expires_at: new Date(ticket.expiresAt).toISOString() };
    }
    if (this.tickets.size >= MAX_PENDING_TICKETS) throw refusal(503, 'enrollment_capacity');
    const ticket = {
      value: crypto.randomBytes(32).toString('base64url'),
      expiresAt: now + TICKET_TTL_MS,
      point,
      name: input.device_name.trim(),
    };
    this.store.setWorkspaceEnrollment(connectionId, {
      state: 'pending', request_id: requestId, expires_at: ticket.expiresAt,
      ...(validUuid(input.org_id) ? { org_id: input.org_id } : {}),
    });
    this.tickets.set(connectionId, ticket);
    return { ticket: ticket.value, expires_at: new Date(ticket.expiresAt).toISOString() };
  }

  unpairReports(after) {
    if (after !== null && !validUuid(after)) throw refusal(400, 'invalid_unpair_report_cursor');
    return this.store.workspaceUnpairReports(after ?? '', this.now());
  }

  acknowledgeUnpair(input) {
    const { connectionId, requestId } = operation(input);
    if (!validUuid(input.device_id)) throw refusal(400, 'invalid_unpair_report_device');
    return { acknowledged: this.store.acknowledgeWorkspaceUnpair(connectionId, requestId, input.device_id) };
  }

  status(input) {
    const { connectionId, requestId } = operation(input);
    const current = this.store.workspaceEnrollment(connectionId);
    if (!current) throw refusal(404, 'enrollment_not_found');
    if (current.state === 'revoked') return { state: 'revoked', online: false };
    if (current.request_id !== requestId) throw refusal(409, 'enrollment_request_mismatch');
    if (current.state === 'paired') {
      return { state: 'paired', device_id: current.device_id, online: Boolean(this.hub.live(current.device_id)) };
    }
    const ticket = this.tickets.get(connectionId);
    if (!ticket || this.now() >= ticket.expiresAt) throw refusal(410, 'enrollment_expired');
    return { state: 'pending', online: false, expires_at: new Date(ticket.expiresAt).toISOString() };
  }

  async waitOnline(input, signal) {
    signal?.throwIfAborted();
    const initial = this.status(input);
    if (initial.online || initial.state === 'revoked') return initial;
    if (this.waiters.size >= MAX_PENDING_TICKETS) throw refusal(503, 'enrollment_wait_capacity');

    return new Promise((resolve, reject) => {
      const settle = (error, result) => {
        clearTimeout(timer);
        clearTimeout(expiryTimer);
        signal?.removeEventListener('abort', onAbort);
        this.waiters.delete(recheck);
        if (error) reject(error);
        else resolve(result);
      };
      const onAbort = () => settle(signal.reason);
      const recheck = (timedOut = false) => {
        try {
          const current = this.status(input);
          if (timedOut || current.online || current.state === 'revoked') settle(null, current);
        } catch (err) {
          settle(err);
        }
      };
      const timer = setTimeout(() => recheck(true), this.onlineWaitMs);
      const expiryTimer = initial.state === 'pending'
        ? setTimeout(recheck, Date.parse(initial.expires_at) - this.now()) : null;
      this.waiters.add(recheck);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  recheckWaiters() {
    for (const recheck of this.waiters) recheck();
  }

  redeem(input) {
    const { connectionId, requestId } = operation(input);
    const current = this.store.workspaceEnrollment(connectionId);
    const ticket = this.tickets.get(connectionId);
    const now = this.now();
    if (current?.state !== 'pending' || current.request_id !== requestId || !ticket || now >= ticket.expiresAt ||
        typeof input.ticket !== 'string' || !TICKET.test(input.ticket) ||
        !crypto.timingSafeEqual(Buffer.from(ticket.value), Buffer.from(input.ticket))) {
      throw refusal(401, 'invalid_enrollment_ticket');
    }
    const point = publicPoint(input.public_key);
    if (!point || !ticket.point.equals(point) || !signatureValid(point, input)) {
      throw refusal(401, 'invalid_enrollment_ticket');
    }
    const device = this.store.add({
      point, name: ticket.name, now,
      workspaceReceipt: { connectionId, ticketHash: ticketHash(ticket.value).toString('hex'), expiresAt: ticket.expiresAt },
      osVersion: typeof input.os_version === 'string' ? input.os_version.slice(0, 200) : '',
      clientVersion: typeof input.client_version === 'string' ? input.client_version.slice(0, 64) : '',
    });
    this.tickets.delete(connectionId);
    return { device_id: device.device_id };
  }

  receipt(input) {
    const { connectionId, requestId } = operation(input);
    const current = this.store.workspaceEnrollment(connectionId);
    if (current?.state !== 'paired' || current.request_id !== requestId ||
        !Number.isFinite(current.receipt_expires_at) || this.now() >= current.receipt_expires_at ||
        typeof current.ticket_hash !== 'string' || !/^[0-9a-f]{64}$/.test(current.ticket_hash) ||
        typeof input.ticket !== 'string' || !TICKET.test(input.ticket) ||
        !crypto.timingSafeEqual(ticketHash(input.ticket), Buffer.from(current.ticket_hash, 'hex'))) {
      throw refusal(401, 'invalid_enrollment_ticket');
    }
    const device = this.store.get(current.device_id);
    const point = publicPoint(input.public_key);
    if (!device || !point || device.public_key !== point.toString('base64') || !signatureValid(point, input)) {
      throw refusal(401, 'invalid_enrollment_ticket');
    }
    return { device_id: device.device_id };
  }

  discard(input) {
    const { connectionId, requestId } = operation(input);
    const current = this.store.workspaceEnrollment(connectionId);
    if (current?.state !== 'pending' || current.request_id !== requestId) return { discarded: false };
    this.store.expireWorkspaceEnrollment(connectionId, requestId, this.now());
    this.tickets.delete(connectionId);
    this.recheckWaiters();
    return { discarded: true };
  }

  revoke(input) {
    const { connectionId, requestId } = operation(input);
    const deviceId = this.store.revokeWorkspaceEnrollment(connectionId, requestId, this.now());
    this.tickets.delete(connectionId);
    if (deviceId) this.hub.kick(deviceId, CLOSE_UNPAIRED, 'unpaired');
    else this.recheckWaiters();
    return { revoked: true };
  }
}
