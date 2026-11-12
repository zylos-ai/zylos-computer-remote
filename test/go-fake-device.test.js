// End-to-end against the reference Go client: builds cws-connect's
// cmd/fake-device from branch feat/computer-use-device-gateway (git archive
// into a temp dir, so the checkout is never touched), pairs it through a
// Caddy-like /computer-remote prefix proxy, drives it with our CLI.
//
// Skipped when Go or the cws-connect repo is unavailable. Overrides:
//   CWS_CONNECT_DIR (default ~/zylos/workspace/cws-connect)
//   CWS_CONNECT_REF (default feat/computer-use-device-gateway)
//   GO_BIN          (default /usr/local/go/bin/go, then `go` on PATH)

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';

// The prefix proxy runs in this process: device commands must be async.
const run = async (...a) => (await promisify(execFile)(...a)).stdout;
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { startService, cli, postJSON, startPrefixProxy, sleep } from './helpers.js';

const REPO = process.env.CWS_CONNECT_DIR || path.join(os.homedir(), 'zylos/workspace/cws-connect');
const REF = process.env.CWS_CONNECT_REF || 'feat/computer-use-device-gateway';

function findGo() {
  for (const g of [process.env.GO_BIN, '/usr/local/go/bin/go', 'go'].filter(Boolean)) {
    try { execFileSync(g, ['version'], { stdio: 'ignore' }); return g; } catch { /* next */ }
  }
  return null;
}

// internal/devicesim tinyPNG (the canned screenshot DefaultHandler returns).
const GO_TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4' +
  '890000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082', 'hex');

const GO = findGo();
let skip = false;
if (!GO) skip = 'go toolchain not found';
else {
  try { execFileSync('git', ['-C', REPO, 'rev-parse', '--verify', REF], { stdio: 'ignore' }); } catch { skip = `${REPO} has no ref ${REF}`; }
}

describe('computer-remote e2e (cws-connect Go fake-device)', { skip }, () => {
  let work; let bin; let svc; let proxy; let device; let deviceLog = '';

  before(async () => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-go-'));
    const src = path.join(work, 'src');
    fs.mkdirSync(src);
    execFileSync('sh', ['-c', `git -C "${REPO}" archive "${REF}" | tar -x -C "${src}"`]);
    bin = path.join(work, 'fake-device');
    execFileSync(GO, ['build', '-o', bin, './cmd/fake-device'], {
      cwd: src, stdio: 'inherit', env: { ...process.env, PATH: `${path.dirname(GO)}:${process.env.PATH}` },
    });
    svc = await startService();
    proxy = await startPrefixProxy(svc.ports.device);
  });

  after(async () => {
    device?.kill('SIGINT');
    await proxy?.close();
    await svc?.stop();
    if (work) fs.rmSync(work, { recursive: true, force: true });
    if (svc) fs.rmSync(svc.dir, { recursive: true, force: true });
  });

  const state = () => path.join(work, 'fake-device.json');

  test('pair with a CLI-issued code via https://<host>/computer-remote style base URL', async () => {
    const pc = await cli(svc, ['pair-code']);
    assert.equal(pc.code, 0, pc.stderr);
    const out = await run(bin, ['-server', proxy.baseURL, '-state', state(), 'pair', '-code', pc.json.code, '-name', 'go-fake'], { encoding: 'utf8' });
    console.log(`# fake-device pair: ${out.trim()}`);
    const id = JSON.parse(fs.readFileSync(state(), 'utf8')).device_id;
    assert.match(out, new RegExp(`paired: device_id=${id}`));
    const ls = await cli(svc, ['devices']);
    assert.deepEqual(ls.json.devices.map((d) => [d.device_id, d.name, d.client_version]), [[id, 'go-fake', 'fake-device/0.1']]);
  });

  test('run: ws auth succeeds and the device shows online', async () => {
    device = spawn(bin, ['-server', proxy.baseURL, '-state', state(), 'run'], { stdio: ['ignore', 'pipe', 'pipe'] });
    device.stderr.on('data', (d) => { deviceLog += d; });
    device.stdout.on('data', (d) => { deviceLog += d; });
    for (let i = 0; i < 50 && !/online:/.test(deviceLog); i++) await sleep(100);
    console.log(`# fake-device: ${deviceLog.trim().split('\n').at(-1)}`);
    assert.match(deviceLog, /online: heartbeat_s=20 max_batch=10 call_timeout_s=120/);
    const d = (await cli(svc, ['devices'])).json.devices[0];
    assert.equal(d.online, true);
    assert.equal(d.state, 'idle');
    assert.deepEqual(d.displays, [{ id: 1, w: 1440, h: 900, scale: 2 }]);
  });

  test('screenshot returns the Go client PNG, saved to a temp file', async () => {
    // The reference Go client predates background_preferred_policy_v1, so the
    // default policy would be refused (426 capability_unavailable); use the
    // explicit legacy foreground policy it does support.
    const r = await cli(svc, ['act', '{"actions":[{"type":"screenshot"}],"screenshot_after":false}', '--allow-foreground']);
    console.log(`# computer.js screenshot -> ${r.stdout.replace(/\s+/g, ' ')}`);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.json.status, 'ok');
    assert.equal(r.json.frontmost_app, 'com.apple.finder');
    assert.deepEqual([r.json.screenshot.width, r.json.screenshot.height, r.json.screenshot.mime], [1, 1, 'image/png']);
    const png = fs.readFileSync(r.json.screenshot.path);
    assert.deepEqual(png, GO_TINY_PNG);
  });

  test('click: the Go client receives the normalized action.request', async () => {
    const r = await cli(svc, ['act', '[{"action":"left_click","coordinate":[640,360]}]', '--allow-foreground']);
    console.log(`# computer.js act click -> ${r.stdout.replace(/\s+/g, ' ')}`);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual([r.json.ok, r.json.executed], [true, 1]);
    assert.ok(fs.existsSync(r.json.screenshot.path));
    const line = deviceLog.split('\n').reverse().find((l) => l.includes('<- action.request'));
    console.log(`# fake-device saw: ${line.replace(/.*<- /, '<- ')}`);
    const req = JSON.parse(line.slice(line.indexOf('{')));
    assert.deepEqual(req.actions, [{ type: 'click', x: 640, y: 360, button: 'left' }]);
    assert.equal(req.screenshot_after, true);
  });

  test('apps', async () => {
    const r = await postJSON(`${svc.agentURL}/v1/execute`, { action: 'computer.list_apps', params: { interaction_policy: 'foreground_allowed' } },
      { 'X-Computer-Remote-Token': svc.token() });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.body.apps.map((a) => a.bundle_id), ['com.apple.finder', 'com.apple.Terminal']);
  });

  test('signed device unpair through the prefix kicks the socket', async () => {
    const out = await run(bin, ['-server', proxy.baseURL, '-state', state(), 'unpair'], { encoding: 'utf8' });
    assert.match(out, /unpaired/);
    assert.deepEqual((await cli(svc, ['devices'])).json.devices, []);
    for (let i = 0; i < 30 && !/disconnected/.test(deviceLog); i++) await sleep(100);
    console.log(`# fake-device: ${deviceLog.trim().split('\n').find((l) => l.includes('disconnected'))}`);
    assert.match(deviceLog, /disconnected: .*4001/);
  });
});
