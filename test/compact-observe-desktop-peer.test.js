import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startService, cli, sleep } from './helpers.js';

const peerRoot = process.env.COMPUTER_REMOTE_DESKTOP_PEER_ROOT;

for (const protectedOwner of [false, true]) {
test(protectedOwner
  ? 'protected foreground refusal reaches the CLI as policy, without a fallback or replay'
  : 'indexed input reuses the Desktop post-state and preserves its unverified cleanup barrier',
  { skip: !peerRoot && 'Set COMPUTER_REMOTE_DESKTOP_PEER_ROOT to intended desktop checkout' }, async () => {
    const load = file => import(pathToFileURL(path.join(peerRoot, 'src/core', file)).href);
    const { AppController } = await load('controller.js');
    const { pair, memoryStore } = await load('identity.js');
    const svc = await startService();
    let controller, node, serial = 0;
    const target = { bundle_id: 'fixture.owned', pid: 123 };
    const helper = new EventEmitter();
    helper.info = { capabilities: ['semantic_snapshot', 'semantic_action'] };
    const mutations = [];
    helper.request = async (method, params) => {
      if (method === 'watch_user_input') return { available: true, tap_location: 'session' };
      if (method === 'apps') return { frontmost: 'fixture.other', apps: [target] };
      if (method === 'semantic_snapshot') {
        node = { ...target, ref: `ax:${++serial}:123:button`, role: 'AXButton', title: 'Details' };
        return { snapshot_id: serial, target, nodes: [node], complete: true };
      }
      if (method === 'semantic_describe') return node;
      if (method === 'semantic_action') {
        mutations.push(params);
        if (protectedOwner) {
          throw Object.assign(new Error('Foreground owner protected'), {
            code: 'blocked_by_policy',
            details: { preflight_code: 'blocked_by_policy', preflight_stage: 'before_focus_sample',
              delivery_state: 'not_sent', ax_actions_attempted: 0, events_posted: 0, automatic_replay_allowed: false },
          });
        }
        return { ok: true, mechanism: 'AXPress', delivery: 'delivered_unverified' };
      }
      throw new Error('Unexpected method ' + method);
    };
    try {
      const id = await pair({ server: svc.deviceURL, code: (await cli(svc, ['pair-code'])).json.code,
        deviceName: 'Owned compact fixture', clientVersion: '0.1.17' });
      controller = new AppController({ helper, identityStore: memoryStore(id.toJSON()),
        grantStore: { load: () => ({ [target.bundle_id]: 'always' }), save: () => assert.fail('no grant writes') },
        auditDir: path.join(svc.dir, 'audit'), clientVersion: '0.1.17', approvalMode: 'automatic', settleMs: 0,
        ui: { ask: () => assert.fail('no authorization'), confirm: () => assert.fail('no confirm'), appName: v => v } });
      controller.permissions = { screen: true, accessibility: true, input_monitoring: true };
      controller.connect();
      for (let i = 0; i < 200 && controller.conn !== 'online'; i++) await sleep(10);
      const act = actions => cli(svc, ['act', JSON.stringify(actions), '--app', target.bundle_id, '--observe', 'ax']);
      const first = await act([{ type: 'ax_snapshot' }]);
      assert.equal(first.code, 0, JSON.stringify(first.json));
      assert.match(first.json.ax_text, /\[0\] Button "Details"/);
      const second = await act([{ type: 'click', element: 0, snapshot_id: first.json.element_snapshot_id }]);
      if (protectedOwner) {
        assert.notEqual(second.code, 0);
        assert.equal(second.json.status, 'blocked_by_policy');
        assert.equal(second.json.status_code, 403);
        assert.equal(second.json.error.code, 'blocked_by_policy');
        assert.equal(second.json.executed, 0);
        assert.equal(second.json.error.details.events_posted, 0);
        assert.equal(second.json.task_continuation.automatic_replay_allowed, false);
        assert.equal(second.json.task_continuation.current_resource_mutation_allowed, false);
        assert.match(second.json.agent_instruction, /protected foreground/);
        assert.match(second.json.agent_instruction, /Do not retry/);
        assert.deepEqual(mutations, [{ ref: 'ax:1:123:button', action: 'press' }]);
        return;
      }
      assert.equal(second.code, 0, JSON.stringify(second.json));
      assert.equal(second.json.requires_observation, true);
      assert.equal(second.json.delivery_summary.batch_state, 'cleanup_unverified');
      assert.equal(second.json.post_ax_snapshot.snapshot_id, 2);
      assert.equal(second.json.element_snapshot_id, undefined);
      const stale = await act([{ type: 'click', element: 0 }]);
      assert.notEqual(stale.code, 0);
      assert.equal(serial, 2);
      assert.deepEqual(mutations, [{ ref: 'ax:1:123:button', action: 'press' }]);
    } finally {
      controller?.gateway?.stop();
      await svc.stop();
    }
  });
}
