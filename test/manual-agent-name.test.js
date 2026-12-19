import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { cli, SimDevice, startService } from './helpers.js';

for (const [mode, value, expected] of [
  ['configured', '  Test Agent  ', 'Test Agent'],
  ['unset', undefined, undefined],
  ['blank', '  ', undefined],
]) {
  test(`manual pairing reports only an explicitly configured Agent name (${mode})`, async (t) => {
    const service = await startService({ COMPUTER_REMOTE_AGENT_NAME: value });
    const device = new SimDevice({ baseURL: service.deviceURL });
    t.after(async () => {
      device.close();
      await service.stop();
      fs.rmSync(service.dir, { recursive: true, force: true });
    });

    const issued = await cli(service, ['pair-code', '--name', 'Device label fallback']);
    assert.equal(issued.code, 0);
    const paired = await device.pair(issued.json.code, '');
    assert.equal(paired.status, 200);
    assert.equal(Object.hasOwn(paired.json, 'agent_name'), expected !== undefined);
    assert.equal(paired.json.agent_name, expected);

    const { authOK } = await device.connect();
    assert.ok(authOK);
    assert.equal(Object.hasOwn(authOK, 'agent_name'), expected !== undefined);
    assert.equal(authOK.agent_name, expected);

    const devices = await cli(service, ['devices']);
    assert.equal(devices.json.devices[0].name, 'Device label fallback');
  });
}

test('manual Agent name file is a persistent fallback and environment has priority', async t => {
  const { loadConfig } = await import('../src/lib/config.js');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = fs.mkdtempSync(join(tmpdir(), 'cr-name-'));
  const saved = Object.fromEntries(['COMPUTER_REMOTE_DATA_DIR', 'COMPUTER_REMOTE_AGENT_NAME'].map(k => [k, process.env[k]]));
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.COMPUTER_REMOTE_DATA_DIR = dir;
  delete process.env.COMPUTER_REMOTE_AGENT_NAME;
  assert.equal(loadConfig().manualAgentName, null);
  fs.mkdirSync(join(dir, 'manual-agent-name'));
  assert.equal(loadConfig().manualAgentName, null);
  fs.rmdirSync(join(dir, 'manual-agent-name'));
  fs.writeFileSync(join(dir, 'manual-agent-name'), ' Persistent Agent \n');
  assert.equal(loadConfig().manualAgentName, 'Persistent Agent');
  process.env.COMPUTER_REMOTE_AGENT_NAME = 'Environment Agent';
  assert.equal(loadConfig().manualAgentName, 'Environment Agent');
  process.env.COMPUTER_REMOTE_AGENT_NAME = '';
  assert.equal(loadConfig().manualAgentName, null);
});
