import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startService, cli, sleep } from './helpers.js';

// An explicit sibling checkout is used only for isolated cross-repository
// protocol verification. No installed desktop/helper or production gateway runs.
const peerRoot = process.env.COMPUTER_REMOTE_DESKTOP_PEER_ROOT;
test('actual desktop Controller/GatewayClient/cache round-trip through isolated remote and real CLI',
  { skip: !peerRoot ? 'Set COMPUTER_REMOTE_DESKTOP_PEER_ROOT to the intended desktop checkout' : false }, async () => {
    const load = relative => import(pathToFileURL(path.join(peerRoot, relative)).href);
    const [{ AppController }, { GatewayClient }, { UpdaterDiagnostics }, { pair, memoryStore }, { createUpdaterDiagnosticLog }] = await Promise.all([
      load('src/core/controller.js'), load('src/core/gateway.js'), load('src/core/updater-diagnostics.js'), load('src/core/identity.js'),
      load('src/main/updater-diagnostic-log.js'),
    ]);
    const svc = await startService(); let controller;
    const helper = new EventEmitter(); const helperCalls = [], uiCalls = [], wireRequests = [];
    helper.info = { capabilities: [] };
    helper.request = (...args) => { helperCalls.push(args); assert.fail('diagnostic read invoked a native helper'); };
    const until = async predicate => {
      for (let i = 0; i < 200; i++) { if (await predicate()) return; await sleep(10); }
      assert.fail('isolated desktop connection did not reach the expected state');
    };
    try {
      const code = (await cli(svc, ['pair-code'])).json.code;
      const identity = await pair({ server: svc.deviceURL, code, deviceName: 'Owned diagnostic fixture', clientVersion: '0.1.8' });
      const logDirectory = path.join(svc.dir, 'isolated-client-updater-diagnostics');
      let cache = new UpdaterDiagnostics({ clientVersion: '0.1.8', clientBuild: { id: '20260101.000000Z', commit: 'a'.repeat(40) },
        platform: 'darwin', arch: 'arm64', appPath: '/Applications/Owned Diagnostic Fixture.app', feedConfigured: true,
        now: () => Date.UTC(2026, 0, 1), logStore: createUpdaterDiagnosticLog(logDirectory) });
      // Feed/signature outcomes are already cached. No codesign/feed probe runs
      // in this test; the real read path must not invoke either dependency.
      cache.ready({ eligibility: { enabled: false, reason: 'not_developer_id_signed' },
        signature: { checked: true, valid: null, developerId: null, teamId: null,
          verification: { status: 'timed_out', duration_ms: 15012 }, inspection: { status: 'not_checked', duration_ms: null } } });
      cache.checkUnavailable('unsupported');
      const beforeEvents = cache.events.length;
      let reads = 0;
      controller = new AppController({ helper, identityStore: memoryStore(identity.toJSON()),
        grantStore: { load: () => ({}), save: () => assert.fail('diagnostic read changed grants') },
        auditDir: path.join(svc.dir, 'isolated-client-audit'), clientVersion: '0.1.8',
        diagnosticsProvider: () => { reads++; return cache.snapshot(); },
        ui: { ask: () => assert.fail('diagnostics asked permission'), confirm: () => assert.fail('diagnostics asked confirmation'),
          appName: value => value, overlayShow: () => uiCalls.push('overlayShow'), overlayHide: () => uiCalls.push('overlayHide'),
          pointerHide: () => uiCalls.push('pointerHide') } });
      controller.connect();
      assert.ok(controller.gateway instanceof GatewayClient);
      controller.gateway.ws.on('message', raw => {
        const message = JSON.parse(raw.toString());
        if (message.type.endsWith('.request')) wireRequests.push(message);
      });
      await until(() => controller.conn === 'online');
      await until(async () => (await cli(svc, ['devices'])).json.devices[0].state === 'idle');
      const beforeUI = uiCalls.length, beforePause = controller.pauseGeneration;
      const result = await cli(svc, ['diagnostics', '--device', identity.deviceID]);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(result.json.diagnostics, cache.snapshot());
      assert.equal(result.json.diagnostics.updater.feed_configured, true);
      assert.equal(result.json.diagnostics.updater.reason, 'not_developer_id_signed');
      assert.deepEqual(result.json.diagnostics.updater.signature.verification, { status: 'timed_out', duration_ms: 15012 });
      assert.deepEqual(result.json.diagnostics.updater.signature.inspection, { status: 'not_checked', duration_ms: null });
      assert.equal(result.json.diagnostics.recent_events.some(event => event.event === 'signature_verification' && event.code === 'signature_timed_out'), true);
      assert.equal(reads, 1); assert.equal(helperCalls.length, 0); assert.equal(uiCalls.length, beforeUI);
      assert.equal(controller.pauseGeneration, beforePause); assert.equal(controller.executor.currentSession, null);
      assert.equal(controller.paused, false); assert.equal(controller.stopped, false);
      assert.equal(cache.events.length, beforeEvents, 'query did not start a feed/signature probe or add updater events');
      assert.deepEqual(wireRequests.map(request => request.type), ['diagnostics.request']);

      const previousProcess = cache.processStartedAt;
      // Recreate the diagnostic source from its real on-disk history. Only
      // historical events survive; the current updater starts as initializing.
      cache = new UpdaterDiagnostics({ clientVersion: '0.1.8', clientBuild: { id: '20260101.000000Z', commit: 'a'.repeat(40) },
        platform: 'darwin', arch: 'arm64', appPath: '/Applications/Owned Diagnostic Fixture.app', feedConfigured: true,
        now: () => Date.UTC(2026, 0, 1, 0, 1), logStore: createUpdaterDiagnosticLog(logDirectory) });
      const restored = await cli(svc, ['diagnostics']);
      assert.equal(restored.code, 0);assert.deepEqual(restored.json.diagnostics, cache.snapshot());
      assert.equal(restored.json.diagnostics.retention, 'bounded_history');
      assert.equal(restored.json.diagnostics.log_storage.status, 'ready');
      assert.equal(restored.json.diagnostics.updater.reason, 'initializing');
      assert.ok(restored.json.diagnostics.recent_events.some(event => event.code === 'signature_timed_out'
        && event.process_started_at === previousProcess && event.duration_ms === 15012));

      controller.running = true; controller.sendStatus();
      await until(async () => (await cli(svc, ['devices'])).json.devices[0].state === 'running');
      assert.equal((await cli(svc, ['diagnostics'])).code, 0, 'cached read does not interrupt a running task');
      assert.equal(controller.running, true); assert.equal(controller.executor.currentSession, null);

      controller.paused = true; controller.pauseGeneration++; controller.pauseReason = 'local_pause'; controller.sendStatus();
      await until(async () => (await cli(svc, ['devices'])).json.devices[0].pause?.reason === 'local_pause');
      const beforeBlocked = reads;
      assert.equal((await cli(svc, ['diagnostics'])).json.error.code, 'client_not_ready');
      assert.equal(reads, beforeBlocked);

      // Reconnect with a client that does not advertise the new capability.
      // Earlier support must not authorize dispatch to the replacement socket.
      controller.paused = false; controller.pauseReason = null; controller.pauseGeneration++;
      controller.running = false; controller.diagnosticsProvider = null; controller.connect();
      await until(() => controller.conn === 'online');
      await until(async () => !(await cli(svc, ['devices'])).json.devices[0].capabilities.includes('updater_diagnostics_v1'));
      const unsupported = await cli(svc, ['diagnostics']);
      assert.equal(unsupported.code, 2); assert.equal(unsupported.json.error.code, 'capability_unavailable');
      assert.equal(reads, beforeBlocked); assert.equal(helperCalls.length, 0);
    } finally {
      controller?.gateway?.stop();
      await svc.stop();
    }
  });
