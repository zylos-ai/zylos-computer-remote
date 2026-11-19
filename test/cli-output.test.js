import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ROOT } from './helpers.js';

const runFile = promisify(execFile);

test('CLI drains complete large observations to a pipe with success and device-error exit codes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cr-output-test-'));
  const token = 'owned-test-token';
  writeFileSync(join(dir, 'agent.token'), token, { mode: 0o600 });
  const nodes = Array.from({ length: 4096 }, (_, i) => ({ ref: `ax:owned:${i}`,
    role: 'AXStaticText', description: `owned observation ${i} ${'content '.repeat(16)}` }));
  const observation = { observation_id: 'owned-observation', ax: { nodes }, final_marker: 'complete-owned-response' };
  let status = 'ok';
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/execute');
    assert.equal(req.headers['x-computer-remote-token'], token);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    assert.equal(JSON.parse(raw).params.actions[0].type, 'observe_window');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ device_id: 'owned-device', status_code: status === 'ok' ? 200 : 500,
      body: { status, executed: 1, observation } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { ...process.env, COMPUTER_REMOTE_DATA_DIR: dir,
    COMPUTER_REMOTE_AGENT_URL: `http://127.0.0.1:${server.address().port}` };
  for (const expectedCode of [0, 2]) {
    status = expectedCode === 0 ? 'ok' : 'error';
    let stdout, stderr, code = 0;
    try {
      ({ stdout, stderr } = await runFile(process.execPath, [join(ROOT, 'scripts/computer.js'),
        'act', '[{"type":"observe_window","handle":"owned-handle"}]', '--device', 'owned-device', '--no-screenshot'],
      { env, timeout: 10_000, maxBuffer: 4 << 20 }));
    } catch (error) {
      ({ stdout, stderr, code } = error);
    }
    assert.equal(code, expectedCode);
    assert.equal(stderr, '');
    assert.ok(Buffer.byteLength(stdout) > 256 * 1024, 'exercise asynchronous pipe output well beyond 64 KiB');
    const result = JSON.parse(stdout);
    assert.equal(result.ok, expectedCode === 0);
    assert.deepEqual(result.observation, observation);
    assert.ok(stdout.endsWith('\n'));
  }
});


test('real isolated CLI relays bounded scene proof and rejects malformed proof without screenshot writes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cr-scene-test-'));
  writeFileSync(join(dir, 'agent.token'), 'owned-scene-token', { mode: 0o600 });
  const proof = { backend: 'authorized_window_composite', order_source: 'cg_onscreen_only_front_to_back',
    membership_source: 'cg_all_windows_identity_only', relative_order_proof: 'cg_above_including_each_selected_source',
    scene_assurance: 'sampled_not_atomic', content_freshness_verified: false, unmasked_display_equivalence: false,
    source_count: 1, sources_truncated: false, title: 'PRIVATE_SCENE_TITLE', sources: [{ window_id: 4294967295,
      pid: 123, on_screen_rank: 2, inventory_index_not_order: 12, layer: 0, on_current_space: true,
      frame: { x: -10, y: 0, width: 10, height: 20 }, url: 'PRIVATE_SCENE_URL' }] };
  let malformed = false;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    const metadata = malformed ? { ...proof, unmasked_display_equivalence: true } : proof;
    const shot = { b64: 'AA==', width: 10, height: 20, capture_metadata: metadata };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status_code: 200, body: { status: 'ok', screenshot: shot,
      observation: { observation_id: 'owned', screenshot: shot } } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { ...process.env, COMPUTER_REMOTE_DATA_DIR: dir, COMPUTER_REMOTE_SHOT_DIR: join(dir, 'shots'),
    COMPUTER_REMOTE_AGENT_URL: `http://127.0.0.1:${server.address().port}` };
  const args = [join(ROOT, 'scripts/computer.js'), 'screenshot', '--timing'];
  const { stdout, stderr } = await runFile(process.execPath, args, { env, timeout: 10000 });
  assert.equal(stderr, ''); assert.doesNotMatch(stdout, /PRIVATE_SCENE/);
  const out = JSON.parse(stdout);
  assert.equal(out.cli_timing.command, 'screenshot');
  assert.equal(out.screenshot.capture_metadata.sources[0].window_id, 4294967295);
  assert.deepEqual(out.screenshot.capture_metadata, out.observation.screenshot.capture_metadata);
  const before = readdirSync(join(dir, 'shots')).sort();
  malformed = true;
  let failure;
  try { await runFile(process.execPath, args, { env, timeout: 10000 }); } catch (error) { failure = error; }
  assert.ok(failure); assert.equal(JSON.parse(failure.stderr).code, 'capture_failed');
  assert.deepEqual(readdirSync(join(dir, 'shots')).sort(), before);
});
