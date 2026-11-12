// Test helpers: spawn the real service on ephemeral ports with a temp data
// dir, run the real CLI, a JS simulated Mac client, and a tiny Caddy-like
// prefix-stripping reverse proxy (HTTP + WebSocket upgrade).

import { spawn, execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function startService(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-test-'));
  const shotDir = path.join(dir, 'shots');
  const env = {
    ...process.env,
    COMPUTER_REMOTE_DATA_DIR: dir,
    COMPUTER_REMOTE_SHOT_DIR: shotDir,
    COMPUTER_REMOTE_DEVICE_PORT: '0',
    COMPUTER_REMOTE_AGENT_PORT: '0',
    ...extraEnv,
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'src/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const ports = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`service did not start:\n${logs}`)), 10_000);
    const check = () => {
      const m = logs.match(/listening device=127\.0\.0\.1:(\d+) agent=127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(t); resolve({ device: Number(m[1]), agent: Number(m[2]) }); }
    };
    child.stdout.on('data', check);
    child.on('exit', (c) => reject(new Error(`service exited ${c}:\n${logs}`)));
  });
  return {
    dir, shotDir, env, ports, child,
    deviceURL: `http://127.0.0.1:${ports.device}`,
    agentURL: `http://127.0.0.1:${ports.agent}`,
    logs: () => logs,
    token: () => fs.readFileSync(path.join(dir, 'agent.token'), 'utf8').trim(),
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((r) => child.once('exit', r));
      }
    },
  };
}

/** Runs scripts/computer.js; resolves {code, json, stdout, stderr}. */
export function cli(svc, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [path.join(ROOT, 'scripts/computer.js'), ...args], { env: svc.env, timeout: 140_000 }, (err, stdout, stderr) => {
      let json = null;
      try { json = JSON.parse(stdout || stderr); } catch { /* not JSON */ }
      resolve({ code: err ? (err.code ?? 1) : 0, json, stdout, stderr });
    });
  });
}

export async function postJSON(url, body, headers = {}) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
}

// ------------------------------------------------------------ simulated Mac

// Real 2x1 PNG (red, blue) built with zlib so assertions can check the bytes.
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td));
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.from([0, 0, 0, 2, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
export const SIM_PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  pngChunk('IHDR', ihdr),
  pngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 255, 0, 0, 0, 0, 255]))),
  pngChunk('IEND', Buffer.alloc(0)),
]);

export class SimDevice {
  constructor({ baseURL, rawSig = false, rawKey = false } = {}) {
    this.baseURL = baseURL.replace(/\/+$/, '');
    this.rawSig = rawSig;
    this.rawKey = rawKey;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = privateKey;
    this.publicKey = publicKey;
    this.requests = [];
    this.frames = [];
    this.respond = null; // optional (req) => result fields
    this.autoPong = true;
  }

  publicKeyB64() {
    const spki = this.publicKey.export({ format: 'der', type: 'spki' });
    return (this.rawKey ? spki.subarray(spki.length - 65) : spki).toString('base64');
  }

  sign(msg) {
    return crypto.sign('sha256', Buffer.from(msg), { key: this.privateKey, dsaEncoding: this.rawSig ? 'ieee-p1363' : 'der' }).toString('base64');
  }

  async pair(code, name = 'Sim Mac') {
    const r = await postJSON(`${this.baseURL}/device/v1/pair`, {
      code, public_key: this.publicKeyB64(), device_name: name, os_version: 'Simulated 14.5', client_version: 'sim/1.0',
    });
    if (r.status === 200) this.deviceId = r.json.device_id;
    return r;
  }

  async unpair() {
    const ts = Math.floor(Date.now() / 1000);
    return postJSON(`${this.baseURL}/device/v1/unpair`, { device_id: this.deviceId, ts, sig: this.sign(`${this.deviceId}|${ts}`) });
  }

  send(type, fields = {}) {
    this.ws.send(JSON.stringify({ ...fields, v: 1, type, id: crypto.randomUUID() }));
  }

  /** Connects and authenticates. Resolves {authOK} or {closeCode}. */
  connect({ deviceId = this.deviceId, tamper = false, skipAuth = false, capabilities = ['background_preferred_policy_v1'], clientBuild, clientVersion = 'sim/1.0' } = {}) {
    const wsURL = this.baseURL.replace(/^http/, 'ws') + '/device/v1/ws';
    this.ws = new WebSocket(wsURL);
    this.closed = new Promise((r) => this.ws.once('close', (code, reason) => r({ code, reason: reason.toString() })));
    return new Promise((resolve, reject) => {
      this.ws.once('error', reject);
      this.closed.then((c) => resolve({ closeCode: c.code }));
      this.ws.on('message', (data) => {
        const m = JSON.parse(data.toString());
        this.frames.push(m.type);
        if (m.type === 'hello') {
          if (skipAuth) return;
          const ts = Math.floor(Date.now() / 1000);
          let sig = this.sign(`${m.nonce}|${deviceId}|${ts}`);
          if (tamper) sig = this.sign(`other-nonce|${deviceId}|${ts}`);
          this.send('auth', { device_id: deviceId, sig, ts, client_version: clientVersion, ...(clientBuild ? { client_build: clientBuild } : {}), capabilities, permissions: { screen: true, ax: true }, displays: [{ id: 1, w: 1440, h: 900, scale: 2 }] });
        } else if (m.type === 'auth_ok') {
          this.authOK = m;
          this.send('status', { state: 'idle', permissions: { screen: true, ax: true } });
          resolve({ authOK: m });
        } else if (m.type === 'ping') {
          if (this.autoPong) this.send('pong');
        } else if (m.type === 'action.request') {
          this.requests.push(m);
          const res = this.respond ? this.respond(m) : this.defaultResult(m);
          if (res) this.send('action.result', { call_id: m.call_id, ...res });
        }
      });
    });
  }

  defaultResult(req) {
    const out = { status: 'ok', executed: req.actions.length, frontmost_app: 'com.apple.TextEdit' };
    let shot = req.screenshot_after;
    for (const a of req.actions) {
      if (a.type === 'screenshot') shot = true;
      if (a.type === 'list_apps') out.apps = [{ bundle_id: 'com.apple.TextEdit', name: 'TextEdit', granted: true }, { bundle_id: 'com.apple.Terminal', name: 'Terminal', granted: false }];
    }
    if (shot) out.screenshot = { mime: 'image/png', b64: SIM_PNG.toString('base64'), width: 2, height: 1, scale: 2, ...(req.target_app ? { app: req.target_app } : {}) };
    return out;
  }

  close() { try { this.ws?.close(); } catch { /* gone */ } }
}

// --------------------------------------------- Caddy-like prefix proxy

/**
 * Emulates the production route: `handle /computer-remote/* { uri strip_prefix
 * /computer-remote; reverse_proxy 127.0.0.1:<device> }` incl. WebSocket
 * upgrades and the X-Forwarded-* headers Caddy adds.
 */
export function startPrefixProxy(targetPort, prefix = '/computer-remote') {
  const strip = (url) => (url.startsWith(prefix + '/') ? url.slice(prefix.length) : null);
  const fwd = (req) => ({ ...req.headers, 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https', 'x-forwarded-host': req.headers.host, 'x-forwarded-prefix': prefix });
  const server = http.createServer((req, res) => {
    const p = strip(req.url);
    if (p === null) { res.writeHead(404); res.end(); return; }
    const up = http.request({ host: '127.0.0.1', port: targetPort, method: req.method, path: p, headers: fwd(req) }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  server.on('upgrade', (req, socket, head) => {
    const p = strip(req.url);
    if (p === null) { socket.destroy(); return; }
    const up = net.connect(targetPort, '127.0.0.1', () => {
      const h = fwd(req);
      up.write(`${req.method} ${p} HTTP/1.1\r\n` + Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server,
    baseURL: `http://127.0.0.1:${server.address().port}${prefix}`,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  })));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
