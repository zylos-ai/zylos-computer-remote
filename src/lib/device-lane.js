// Device lane: the public surface (Caddy /computer-remote/* strips the prefix
// and proxies here). Serves exactly the cws-connect device gateway paths:
//   POST /device/v1/pair    {code, public_key, device_name, os_version, client_version} -> {device_id, agent_name?}
//   POST /device/v1/workspace-pair  one-time, device-signed Workspace enrollment
//   POST /device/v1/unpair  {device_id, ts, sig=ES256("device_id|ts")}                 -> {ok:true}
//   GET  /device/v1/ws      hello -> auth -> auth_ok, ping/pong, status,
//                           action.request/action.result, session.event, session.end
// Everything else is 404. No agent operation is reachable from here.

import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { parseDevicePublicKey, verifyDeviceSignature, authMessage, unpairMessage, keyFingerprint } from './crypto.js';
import { DeviceConn, CLOSE_UNAUTHORIZED, CLOSE_UNPAIRED, CLOSE_HEARTBEAT_TIMEOUT } from './hub.js';
import { diagnostic, safeId, safeVersion, safeBuild, safeCallContext } from './diagnostics.js';

import { ACCOUNT_SESSION_CAPABILITY, safeAccountIdentity, safeAccountSession } from './account-session.js';

const PATH_PAIR = '/device/v1/pair';
const PATH_WORKSPACE_PAIR = '/device/v1/workspace-pair';
const PATH_WORKSPACE_RECEIPT = '/device/v1/workspace-pair/receipt';
const PATH_UNPAIR = '/device/v1/unpair';
const PATH_WS = '/device/v1/ws';
const MAX_FRAME = 16 << 20;
const MAX_BODY = 64 << 10;

export function safeAuthorization(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  if (Number.isSafeInteger(value.revision) && value.revision >= 0) out.revision = value.revision;
  if (Number.isSafeInteger(value.grants_revision) && value.grants_revision >= 0) out.grants_revision = value.grants_revision;
  if (typeof value.credential === 'string' && ['unknown', 'checking', 'ready', 'missing', 'unreadable'].includes(value.credential)) {
    out.credential = value.credential;
  }
  return out;
}

export function safePause(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out = {};
  if (Number.isSafeInteger(value.generation) && value.generation >= 0) out.generation = value.generation;
  if (typeof value.epoch === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(value.epoch)) out.epoch = value.epoch;
  if (value.reason === null || ['local_pause', 'user_takeover', 'emergency_stop'].includes(value.reason)) out.reason = value.reason;
  if (typeof value.emergency_stop === 'boolean') out.emergency_stop = value.emergency_stop;
  return out;
}

export function sendJSON(res, status, body) {
  const b = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b), 'Cache-Control': 'no-store' });
  res.end(b);
}

export function readJSON(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(Object.assign(new Error('invalid_json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/**
 * Client IP for the bad-code limiter. Behind Cloudflare -> Caddy the socket
 * peer is always 127.0.0.1, so prefer CF-Connecting-IP, then the leftmost
 * X-Forwarded-For entry. Both are spoofable by a direct caller; the global
 * failure cap bounds brute force regardless.
 */
export function clientIP(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return cf.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function pathOf(req) {
  try { return new URL(req.url, 'http://x').pathname; } catch { return ''; }
}

function withinSkew(ts, now, skewMs) {
  return Number.isInteger(ts) && Math.abs(now - ts * 1000) <= skewMs;
}

export function createDeviceLane({ cfg, store, codes, limiter, hub, log, enrollment, now = Date.now }) {
  const server = http.createServer(async (req, res) => {
    const p = pathOf(req);
    try {
      if (p === PATH_PAIR && req.method === 'POST') return await pair(req, res);
      if (req.method === 'POST' && enrollment && (p === PATH_WORKSPACE_PAIR || p === PATH_WORKSPACE_RECEIPT)) {
        return await workspacePair(req, res, p === PATH_WORKSPACE_RECEIPT);
      }
      if (p === PATH_UNPAIR && req.method === 'POST') return await unpair(req, res);
      if (p === PATH_WS) return sendJSON(res, 426, { error: 'upgrade_required' });
      return sendJSON(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err.status) return sendJSON(res, err.status, { error: err.message });
      log.error(`device-lane: ${req.method} ${p} failed: ${err.message}`);
      return sendJSON(res, 500, { error: 'internal' });
    }
  });

  async function pair(req, res) {
    const ip = clientIP(req);
    const t = now();
    if (!limiter.allow(ip, t)) return sendJSON(res, 429, { error: 'rate_limited' });
    const body = await readJSON(req, MAX_BODY);
    const entry = codes.consume(body.code, t);
    if (!entry) {
      limiter.fail(ip, t);
      log.info(`pair: invalid code from ${ip}`);
      return sendJSON(res, 400, { error: 'invalid_code' });
    }
    const point = parseDevicePublicKey(body.public_key);
    if (!point) {
      // The code is already spent (one-shot, as in cws-connect): mint a new one.
      return sendJSON(res, 400, { error: 'invalid_public_key' });
    }
    const name = String(body.device_name || '').trim().slice(0, 120) || entry.name || 'Mac';
    const d = store.add({
      point, name, now: t, manual: true,
      osVersion: String(body.os_version || '').slice(0, 200),
      clientVersion: String(body.client_version || '').slice(0, 64),
      accountIdentity: safeAccountIdentity(body),
    });
    log.info(`pair: device ${d.device_id} "${d.name}" key=${keyFingerprint(point)}`);
    return sendJSON(res, 200, { device_id: d.device_id, ...(cfg.manualAgentName ? { agent_name: cfg.manualAgentName } : {}) });
  }

  async function workspacePair(req, res, receiptOnly) {
    const body = await readJSON(req, 4096);
    // Workspace uses a 256-bit ticket and bound device proof. Failure quotas
    // for short manual codes would let unrelated callers block valid grants.
    const result = receiptOnly ? enrollment.receipt(body) : enrollment.redeem(body);
    return sendJSON(res, 200, result);
  }

  async function unpair(req, res) {
    const body = await readJSON(req, MAX_BODY);
    const d = typeof body.device_id === 'string' ? store.get(body.device_id) : null;
    const t = now();
    if (!d || !withinSkew(body.ts, t, cfg.signatureSkewMs)
        || !verifyDeviceSignature(Buffer.from(d.public_key, 'base64'), unpairMessage(body.device_id, body.ts), body.sig)) {
      return sendJSON(res, 401, { error: 'unauthorized' });
    }
    store.remove(d.device_id, t, { reportWorkspaceUnpair: true });
    hub.kick(d.device_id, CLOSE_UNPAIRED, 'unpaired');
    log.info(`unpair: device ${d.device_id} unpaired itself`);
    return sendJSON(res, 200, { ok: true });
  }

  // ---------------------------------------------------------------- WebSocket

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });

  server.on('upgrade', (req, socket, head) => {
    if (pathOf(req) !== PATH_WS) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => serveWS(ws, clientIP(req)));
  });

  function serveWS(ws, ip) {
    const nonce = crypto.randomBytes(32).toString('base64url');
    let conn = null;
    let hbTimer = null;
    const authTimer = setTimeout(() => {
      log.info(`ws: auth timeout from ${ip}`);
      ws.close(CLOSE_UNAUTHORIZED, 'unauthorized');
    }, cfg.authTimeoutMs);

    ws.on('error', () => {});
    ws.send(JSON.stringify({ v: 1, type: 'hello', id: crypto.randomUUID(), nonce, server_time: Math.floor(now() / 1000) }));

    ws.on('message', (data, isBinary) => {
      let m;
      try { m = JSON.parse(isBinary ? Buffer.from(data).toString('utf8') : data.toString('utf8')); } catch { m = null; }
      if (!conn) return handshake(m);
      conn.lastSeen = now();
      if (!m || typeof m !== 'object') return;
      switch (m.type) {
        case 'ping': conn.send('pong'); break;
        case 'pong': break;
        case 'status':
          if (conn.capabilities.includes(ACCOUNT_SESSION_CAPABILITY)) conn.accountSession = safeAccountSession(m);
          if (m.client_build !== undefined) conn.clientBuild = safeBuild(m.client_build);
          conn.pause = safePause(m.pause);
          if (typeof m.state === 'string') conn.state = m.state;
          if (m.permissions && typeof m.permissions === 'object') conn.permissions = m.permissions;
          if (m.authorization && typeof m.authorization === 'object') {
            const next = safeAuthorization(m.authorization);
            // Ignore stale authorization revisions within this connection.
            if (!Number.isSafeInteger(conn.authorization.revision)
              || Number.isSafeInteger(next.revision) && next.revision >= conn.authorization.revision) conn.authorization = next;
          }
          if (hub.grantEvents.notifier.available) hub.grantEvents.prune();
          break;
        case 'exec.result':
          hub.deliver(conn, m, 'exec.result');
          break;
        case 'file.result':
          hub.deliver(conn, m, 'file.result');
          break;
        case 'history.result':
          hub.deliver(conn, m, 'history.result');
          break;
        case 'diagnostics.result':
          hub.deliver(conn, m, 'diagnostics.result');
          break;
        case 'action.result':
          if (!hub.deliver(conn, m)) diagnostic(log, 'unmatched_action_result', { device_id: safeId(conn.deviceId), call_id: safeId(m.call_id) });
          break;
        case 'session.event':
          if (m.event === 'app_authorization_outcome') { hub.grantEvents.event(conn, m); break; }
          diagnostic(log, 'session_event', { device_id: safeId(conn.deviceId), session_id: safeId(m.session_id),
            session_event: ['kill_switch', 'user_takeover', 'permission_lost', 'input_monitor_unavailable', 'foreground_yield'].includes(m.event) ? m.event : 'unknown',
            call_id: safeId(m.call_id), pending_call_ids: hub.pendingCallIds(conn.deviceId, m.session_id),
            reported_call_matches_pending: hub.pendingCallIds(conn.deviceId, m.session_id).includes(safeId(m.call_id)),
            client_version: safeVersion(conn.clientVersion), client_build: conn.clientBuild || null,
            context: safeCallContext(m) });
          if (['kill_switch', 'user_takeover', 'permission_lost'].includes(m.event)) hub.endSession(conn.deviceId, m.session_id, m.event, false);
          break;
        default: break;
      }
    });

    function handshake(m) {
      clearTimeout(authTimer);
      const t = now();
      const d = m && m.type === 'auth' && typeof m.device_id === 'string' ? store.get(m.device_id) : null;
      const ok = d && withinSkew(m.ts, t, cfg.signatureSkewMs)
        && verifyDeviceSignature(Buffer.from(d.public_key, 'base64'), authMessage(nonce, m.device_id, m.ts), m.sig);
      if (!ok) {
        log.info(`ws: auth rejected from ${ip}`);
        ws.close(CLOSE_UNAUTHORIZED, 'unauthorized');
        return;
      }
      conn = new DeviceConn(ws, d.device_id);
      conn.pause = safePause(m.pause);
      conn.lastSeen = t;
      conn.clientVersion = String(m.client_version || '').slice(0, 64);
      conn.clientBuild = safeBuild(m.client_build);
      conn.capabilities = Array.isArray(m.capabilities) ? m.capabilities.filter((x) => typeof x === 'string').slice(0, 128) : [];
      if (m.permissions && typeof m.permissions === 'object') conn.permissions = m.permissions;
      if (m.authorization && typeof m.authorization === 'object') conn.authorization = safeAuthorization(m.authorization);
      if (Array.isArray(m.displays)) conn.displays = m.displays.slice(0, 8);
      if (conn.capabilities.includes(ACCOUNT_SESSION_CAPABILITY)) conn.accountSession = safeAccountSession(m);
      const accountIdentity = safeAccountIdentity(conn.accountSession);
      store.touch(d.device_id, t, {
        ...(conn.clientVersion ? { client_version: conn.clientVersion } : {}),
        ...(accountIdentity.macos_user !== null && accountIdentity.macos_uid !== null ? accountIdentity : {}),
      });
      if (!conn.send('auth_ok', {
        ...(d.pairing_source === 'manual' && cfg.manualAgentName ? { agent_name: cfg.manualAgentName } : {}),
        remote_version: cfg.version,
        heartbeat_s: Math.max(1, Math.round(cfg.heartbeatMs / 1000)),
        policy: { max_batch: cfg.maxBatch, call_timeout_s: Math.round(cfg.callTimeoutMs / 1000) },
        capabilities: { command_exec_v1: true, command_exec_stdin_v1: true, app_authorization_events_v1: hub.grantEvents.notifier.available === true, screenshot_v1: { max_bytes: 12 << 20 }, transfer_v1: false, file_transfer_v1: { max_file_bytes: 100 * 1024 * 1024, chunk_bytes: 64 * 1024 } },
      })) return;
      hub.register(conn);
      diagnostic(log, 'device_online', { device_id: safeId(d.device_id), client_version: safeVersion(conn.clientVersion), client_build: conn.clientBuild });
      hbTimer = setInterval(() => {
        const n = now();
        if (n - conn.lastSeen > cfg.offlineAfterMs) {
          log.info(`ws: device ${conn.deviceId} heartbeat timeout`);
          conn.close(CLOSE_HEARTBEAT_TIMEOUT, 'heartbeat timeout');
          return;
        }
        conn.send('ping');
        hub.endIdleSessions(conn.deviceId, n);
      }, cfg.heartbeatMs);
    }

    ws.on('close', () => {
      clearTimeout(authTimer);
      clearInterval(hbTimer);
      if (conn) {
        if (!conn.closed) conn.close(1000, '');
        hub.unregister(conn);
        if (store.get(conn.deviceId)) store.touch(conn.deviceId, now());
        log.info(`ws: device ${conn.deviceId} offline`);
      }
    });
  }

  return { server, wss };
}
