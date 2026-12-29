import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, cli, startService, SimDevice } from './helpers.js';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'remote35-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: path.join(root, 'private-home'), ZYLOS_DIR: root };
  delete env.COMPUTER_REMOTE_DATA_DIR;
  delete env.COMPUTER_REMOTE_SHOT_DIR;
  return { root, env };
}

test('install and upgrade hooks use the same persistent pairing directory as the service', t => {
  const { root, env } = fixture(t);
  const hook = name => execFileSync(process.execPath, [path.join(ROOT, 'hooks', name + '.js')], { env });
  hook('post-install');
  const dir = path.join(root, 'components/computer-remote');
  const devices = path.join(dir, 'devices.json');
  fs.writeFileSync(devices, '{"devices":[]}');
  fs.writeFileSync(path.join(dir, 'agent.token'), 'fixture');
  hook('pre-upgrade');
  hook('post-upgrade');
  assert.equal(fs.readFileSync(devices + '.backup', 'utf8'), '{"devices":[]}');
  assert.equal(fs.statSync(path.join(dir, 'agent.token')).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(env.HOME, 'zylos')), false);
});

test('exec screenshots stay host-readable across different sandbox and host roots', t => {
  const { root, env } = fixture(t);
  const share = path.join(root, 'workspace/share/computer-remote');
  fs.mkdirSync(share, { recursive: true });
  const actions = new URL('../src/lib/actions.js', import.meta.url).href;
  const config = new URL('../src/lib/config.js', import.meta.url).href;
  const run = (cwd, overrides = {}) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { saveScreenshot } from '${actions}';
    import { dataDir } from '${config}';
    console.log(JSON.stringify([dataDir(), saveScreenshot({ b64: 'YWJj' }, 'probe')]));
  `], { cwd, env: { ...env, ...overrides } }));
  const [hostDir, hostFile] = run(root);
  assert.equal(hostDir, path.join(root, 'components/computer-remote'));
  const unrelated = path.join(path.dirname(hostFile), '123-report.png');
  fs.writeFileSync(unrelated, 'keep');
  fs.utimesSync(unrelated, 0, 0);
  fs.utimesSync(hostFile, 0, 0);
  const [sandboxDir, file] = run(share, { ZYLOS_DIR: '/zylos' });
  assert.equal(sandboxDir, '/zylos/components/computer-remote');
  assert.equal(path.dirname(file), path.join(share, 'screenshots'));
  assert.equal(fs.readFileSync(file, 'utf8'), 'abc');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(hostFile), false);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), 'keep');
  const [custom, shot] = run(share, { COMPUTER_REMOTE_DATA_DIR: root, COMPUTER_REMOTE_SHOT_DIR: root });
  assert.equal(custom, root);
  assert.equal(path.dirname(shot), root);
  const [fallback] = run(root, { ZYLOS_DIR: '' });
  assert.equal(fallback, path.join(env.HOME, 'zylos/components/computer-remote'));
});

test('changing HOME preserves pairing and the agent token through service restarts', async t => {
  const { root, env } = fixture(t);
  const options = { ZYLOS_DIR: root, COMPUTER_REMOTE_DATA_DIR: '', HOME: env.HOME };
  const data = path.join(root, 'components/computer-remote');
  const token = () => fs.readFileSync(path.join(data, 'agent.token'));
  let svc = await startService(options);
  t.after(async () => {
    await svc.stop();
    fs.rmSync(svc.dir, { recursive: true, force: true });
  });
  const device = new SimDevice({ baseURL: svc.deviceURL });
  const code = await cli(svc, ['pair-code']);
  assert.equal((await device.pair(code.json.code)).status, 200);
  const original = token();
  for (const home of [path.join(root, 'sandbox-home'), env.HOME]) {
    await svc.stop();
    fs.rmSync(svc.dir, { recursive: true, force: true });
    svc = await startService({ ...options, HOME: home });
    assert.deepEqual(token(), original);
    device.baseURL = svc.deviceURL;
    try {
      assert.ok((await device.connect()).authOK);
      const result = await cli(svc, ['devices']);
      assert.equal(result.json.devices[0].device_id, device.deviceId);
      assert.equal(result.json.devices[0].online, true);
    } finally {
      device.close();
    }
  }
});
