// Agent lane: loopback-only API used by scripts/computer.js. It is never
// routed through Caddy, and it refuses (a) any non-loopback peer, (b) any
// request carrying proxy headers (X-Forwarded-*, Forwarded, X-Real-IP,
// CF-Connecting-IP) so a mis-pointed reverse proxy cannot expose it, and
// (c) requests without the local agent token (agent.token, 0600, readable
// only by this Unix user).
//
//   GET  /v1/devices                    paired devices + online/last-seen
//   POST /v1/pair-code {name?}          one-shot pairing code (TTL 10 min)
//   POST /v1/execute   {device?, action: computer.batch|computer.list_apps, params}
//                                       -> {device_id, status_code, body}
//   POST /v1/unpair    {device}         forget a device and close its socket (4001)

import http from 'node:http';
import crypto from 'node:crypto';
import { sendJSON, readJSON } from './device-lane.js';
import { CLOSE_UNPAIRED } from './hub.js';

const MAX_BODY = 1 << 20;
const PROXY_HEADERS = ['forwarded', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip', 'via'];

export const ACTION_TYPES = new Set(['screenshot', 'click', 'double_click', 'move', 'drag', 'scroll', 'keypress', 'type', 'wait', 'focus_app', 'list_apps']);
export const MAX_WAIT_MS = 5000;

export function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export function hasProxyHeaders(headers) {
  return Object.keys(headers).some((h) => h.startsWith('x-forwarded-') || PROXY_HEADERS.includes(h));
}

/** Server-side half of the batch validation (cws-connect validateDeviceActions). */
export function validateActions(actions, maxBatch) {
  if (!Array.isArray(actions) || actions.length === 0) return 'actions must be a non-empty array';
  if (actions.length > maxBatch) return `at most ${maxBatch} actions per call`;
  for (const [i, a] of actions.entries()) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return `actions[${i}] must be an object`;
    if (!ACTION_TYPES.has(a.type)) return `actions[${i}].type ${JSON.stringify(a.type)} is not supported`;
    if (a.type === 'wait' && !(Number.isFinite(a.ms) && a.ms >= 0 && a.ms <= MAX_WAIT_MS)) return `actions[${i}].ms must be 0..${MAX_WAIT_MS}`;
  }
  return '';
}

/** action.result.status -> HTTP-ish status_code (cws-connect mapDeviceResultStatus). */
export function mapResultStatus(status) {
  switch (status) {
    case 'ok': return 200;
    case 'denied_by_user': case 'needs_app_grant': case 'blocked_by_policy': return 403;
    default: return 500;
  }
}

function tokenOK(req, token) {
  const got = req.headers['x-computer-remote-token'];
  if (typeof got !== 'string') return false;
  const a = Buffer.from(got);
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function createAgentLane({ cfg, store, codes, hub, token, log, now = Date.now }) {
  function deviceView(d) {
    const c = hub.live(d.device_id);
    return {
      device_id: d.device_id,
      name: d.name,
      online: !!c,
      ...(c ? { state: c.state, permissions: c.permissions, displays: c.displays, connected_at: new Date(c.connectedAt).toISOString() } : {}),
      last_seen_at: c ? new Date(c.lastSeen).toISOString() : d.last_seen_at,
      os_version: d.os_version,
      client_version: d.client_version,
      paired_at: d.created_at,
    };
  }

  function resolveDevice(explicit) {
    if (explicit) {
      const d = store.get(String(explicit));
      if (!d) throw Object.assign(new Error(`unknown device ${explicit}`), { status: 404, code: 'unknown_device' });
      return d;
    }
    const all = store.list();
    if (all.length === 0) throw Object.assign(new Error('no paired Mac - run `computer.js pair-code` and pair the menu-bar app'), { status: 404, code: 'no_device' });
    if (all.length === 1) return all[0];
    const online = all.filter((d) => hub.live(d.device_id));
    if (online.length === 1) return online[0];
    throw Object.assign(new Error(`several Macs are paired (${all.map((d) => `${d.name}=${d.device_id}`).join(', ')}) - pass --device <id>`), { status: 409, code: 'needs_selection' });
  }

  async function execute(body) {
    const d = resolveDevice(body.device);
    const p = body.params && typeof body.params === 'object' ? body.params : {};
    let actions;
    let screenshotAfter = p.screenshot_after !== false;
    if (body.action === 'computer.list_apps') {
      actions = [{ type: 'list_apps' }];
      screenshotAfter = false;
    } else if (body.action === 'computer.batch') {
      actions = p.actions;
    } else {
      return { device_id: d.device_id, status_code: 400, body: { error: 'unknown_action', message: `unknown action ${JSON.stringify(body.action)}` } };
    }
    const invalid = validateActions(actions, cfg.maxBatch);
    if (invalid) return { device_id: d.device_id, status_code: 400, body: { error: 'invalid_actions', message: invalid } };

    const t = now();
    const s = hub.session(d.device_id, actions.length, t);
    if (s.rateLimited) return { device_id: d.device_id, status_code: 429, body: { error: 'rate_limited' } };

    const callId = crypto.randomUUID();
    const req = {
      call_id: callId,
      session_id: s.id,
      agent: { member_id: 'local-agent', display_name: process.env.COMPUTER_REMOTE_AGENT_NAME || 'Zylos agent' },
      ...(p.task_hint ? { task_hint: String(p.task_hint).slice(0, 200) } : {}),
      ...(p.target_app ? { target_app: String(p.target_app) } : {}),
      actions,
      screenshot_after: screenshotAfter,
    };
    const started = Date.now();
    const r = await hub.dispatch(d.device_id, req);
    const types = actions.map((a) => a.type).join(',');
    if (r.error) {
      const code = r.error === 'device_timeout' ? 504 : 503;
      log.info(`execute: device=${d.device_id} call=${callId} actions=[${types}] -> ${r.error} (${Date.now() - started}ms)`);
      return { device_id: d.device_id, status_code: code, body: { error: r.error, ...(r.message ? { message: r.message } : {}) } };
    }
    const status = typeof r.result.status === 'string' ? r.result.status : 'error';
    // Metadata only: never the screenshot payload or typed text.
    log.info(`execute: device=${d.device_id} call=${callId} actions=[${types}] -> ${status} executed=${r.result.executed ?? '?'}`
      + `${r.result.screenshot ? ` screenshot=${r.result.screenshot.width}x${r.result.screenshot.height}` : ''} (${Date.now() - started}ms)`);
    return { device_id: d.device_id, status_code: mapResultStatus(status), body: r.result };
  }

  const server = http.createServer(async (req, res) => {
    if (!isLoopback(req.socket.remoteAddress) || hasProxyHeaders(req.headers)) {
      return sendJSON(res, 403, { error: 'forbidden', message: 'agent lane is loopback-only and refuses proxied requests' });
    }
    if (!tokenOK(req, token)) return sendJSON(res, 401, { error: 'unauthorized' });
    let p;
    try { p = new URL(req.url, 'http://x').pathname; } catch { p = ''; }
    try {
      if (req.method === 'GET' && p === '/v1/health') return sendJSON(res, 200, { ok: true });
      if (req.method === 'GET' && p === '/v1/devices') return sendJSON(res, 200, { devices: store.list().map(deviceView) });
      if (req.method === 'POST' && p === '/v1/pair-code') {
        const body = await readJSON(req, MAX_BODY);
        const c = codes.create(now(), String(body.name || '').slice(0, 120));
        log.info(`pair-code: issued (expires ${c.expires_at})`);
        return sendJSON(res, 200, { ...c, ttl_s: Math.round(cfg.pairingTtlMs / 1000) });
      }
      if (req.method === 'POST' && p === '/v1/execute') return sendJSON(res, 200, await execute(await readJSON(req, MAX_BODY)));
      if (req.method === 'POST' && p === '/v1/unpair') {
        const body = await readJSON(req, MAX_BODY);
        const d = store.get(String(body.device || ''));
        if (!d) return sendJSON(res, 404, { error: 'unknown_device' });
        store.remove(d.device_id);
        hub.kick(d.device_id, CLOSE_UNPAIRED, 'unpaired');
        log.info(`unpair: device ${d.device_id} removed by agent`);
        return sendJSON(res, 200, { ok: true, device_id: d.device_id });
      }
      return sendJSON(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err.status) return sendJSON(res, err.status, { error: err.code || err.message, message: err.message });
      log.error(`agent-lane: ${req.method} ${p} failed: ${err.message}`);
      return sendJSON(res, 500, { error: 'internal' });
    }
  });
  return { server };
}
