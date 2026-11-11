import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
