import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { startService, postJSON } from './helpers.js';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
const peer = process.env.COMPUTER_REMOTE_DESKTOP_PEER_ROOT;
test('actual desktop grant prompt crosses WS and queues one origin notification without replay',
  { skip: !peer && 'Set COMPUTER_REMOTE_DESKTOP_PEER_ROOT to intended desktop checkout' }, async () => {
const { AppController } = await import(pathToFileURL(path.join(peer, 'src/core/controller.js')));
const { pair, memoryStore } = await import(pathToFileURL(path.join(peer, 'src/core/identity.js')));
const evidence = fs.mkdtempSync(path.join(os.tmpdir(), 'grant-cross-repo-'));
const outfile = path.join(evidence, 'notifications.jsonl');
const script = path.join(evidence, 'isolated-c4.cjs');
fs.writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(outfile)}, JSON.stringify(process.argv.slice(2))+'\\n'); console.log('OK: enqueued control 77');`);
const svc = await startService({ COMPUTER_REMOTE_C4_CONTROL_SCRIPT: script, COMPUTER_REMOTE_C4_SINGLE_ORIGIN: 'true' });
const headers = { 'X-Computer-Remote-Token': svc.token() };
let ctl;
try {
  const code = await postJSON(svc.agentURL + '/v1/pair-code', {}, headers);
  const identity = await pair({ server: svc.deviceURL, code: code.json.code, deviceName: 'isolated-grant-fixture' });
  class Helper extends EventEmitter {
    constructor() { super(); this.info = { capabilities: [] }; this.running = true; this.calls = []; }
    async request(method, params) {
      this.calls.push(method);
      if (method === 'foreground_app') return { bundle_id: 'org.fixture.editor' };
      if (method === 'permissions') return { screen: true, accessibility: true, input_monitoring: true };
      if (method === 'displays') return { displays: [] };
      return {};
    }
  }
  const helper = new Helper(); let asks = 0;
  ctl = new AppController({ helper, identityStore: memoryStore(identity.toJSON()), grantStore: memoryStore({}), auditDir: path.join(evidence, 'audit'),
    ui: { ask: async () => { asks++; return 0; }, confirm: async () => false } });
  ctl.applyPermissions({ screen: true, accessibility: true, input_monitoring: true });
  let executorRuns = 0; const execute = ctl.executor.run.bind(ctl.executor);
  ctl.executor.run = (...args) => { executorRuns++; return execute(...args); };
  ctl.connect();
  for (let i=0; i<100 && ctl.conn !== 'online'; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(ctl.conn, 'online'); assert.equal(ctl.gateway.appAuthorizationEvents, true);
  await new Promise(r => setTimeout(r, 20));
  const response = await postJSON(svc.agentURL + '/v1/execute', { action: 'computer.batch', params: { actions: [{ type: 'ax_snapshot', bundle_id: 'org.fixture.editor' }], screenshot_after: false } }, headers);
  assert.equal(response.json.body.status, 'needs_app_grant', JSON.stringify(response));
  let status;
  for (let i=0; i<100; i++) { status = await (await fetch(svc.agentURL + '/v1/authorization-events', { headers })).json(); if (status.outcomes[0]?.status === 'queued') break; await new Promise(r => setTimeout(r, 10)); }
  assert.equal(status.outcomes[0]?.status, 'queued', JSON.stringify({ status, response, calls: helper.calls }));
  assert.equal(asks, 1);
  assert.equal(executorRuns, 1);
  assert.deepEqual(helper.calls.filter(x => !['foreground_app', 'permissions', 'displays', 'apps'].includes(x)), []);
  const rows = fs.readFileSync(outfile, 'utf8').trim().split('\n'); assert.equal(rows.length, 1);
  for (const row of rows) assert.ok(Array.isArray(JSON.parse(row)));
  const result = { helper_calls: helper.calls, executor_runs: executorRuns, passed: true, evidence, actual_controller: true, actual_gateway_client_ws: true, actual_gateway: true, isolated_c4_exec: true, prompt_count: asks, native_snapshot_calls: 0, queued_notifications: rows.length, action_status: response.json.body.status, notification_status: status.outcomes[0].status, no_action_replay: true, no_host_ui: true, no_real_c4_enqueue: true };
  fs.writeFileSync(path.join(evidence, 'RESULT.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
} finally { ctl?.gateway?.stop(); await svc.stop(); }

});
