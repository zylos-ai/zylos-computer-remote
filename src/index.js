#!/usr/bin/env node
// zylos-computer-remote service entry: device lane (public via Caddy) +
// agent lane (loopback-only). See src/lib/config.js for ports and env.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig } from './lib/config.js';
import { DeviceStore, PairingCodes, FailLimiter, ensureDataDir } from './lib/store.js';
import { Hub } from './lib/hub.js';
import { createC4GrantNotifier } from './lib/app-authorization-events.js';
import { createDeviceLane } from './lib/device-lane.js';
import { createAgentLane } from './lib/agent-lane.js';
import { OperationHistory } from './lib/history.js';
import { WorkspaceEnrollment } from './lib/workspace-enrollment.js';

const ts = () => new Date().toISOString();
const log = {
  info: (m) => console.log(`${ts()} [computer-remote] ${m}`),
  error: (m) => console.error(`${ts()} [computer-remote] ERROR ${m}`),
};

/** Local agent token: created once (0600), read by scripts/computer.js. */
export function loadOrCreateToken(dir) {
  const file = path.join(dir, 'agent.token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (t) return t;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const t = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  return t;
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server.address().port));
  });
}

async function main() {
  const cfg = loadConfig();
  ensureDataDir(cfg.dataDir);
  const store = new DeviceStore(cfg.dataDir);
  const codes = new PairingCodes(cfg.pairingTtlMs);
  const limitOptions = { perKey: cfg.pairFailMaxPerIp, global: cfg.pairFailMaxGlobal, windowMs: cfg.pairFailWindowMs };
  const limiter = new FailLimiter(limitOptions);
  const hub = new Hub(cfg, log, createC4GrantNotifier({
    script: process.env.COMPUTER_REMOTE_C4_CONTROL_SCRIPT,
    singleOrigin: process.env.COMPUTER_REMOTE_C4_SINGLE_ORIGIN === 'true',
  }));
  const token = loadOrCreateToken(cfg.dataDir);

  const enrollment = new WorkspaceEnrollment(store, hub);
  hub.on('device-connection-changed', () => enrollment.recheckWaiters());
  const pruneEnrollment = () => {
    try {
      enrollment.prune();
    } catch (error) {
      log.error(`enrollment maintenance failed: ${error.message}`);
    }
  };
  pruneEnrollment();
  const enrollmentMaintenance = setInterval(pruneEnrollment, 60_000);
  enrollmentMaintenance.unref();
  const device = createDeviceLane({ cfg, store, codes, limiter, hub, log, enrollment });
  const history = new OperationHistory(cfg.dataDir);
  if (history.error) log.error(`history disabled: ${history.error}`);
  const historyMaintenance = setInterval(() => history.prune(), 60 * 60_000);
  historyMaintenance.unref();
  const agent = createAgentLane({ cfg, store, codes, hub, token, log, history, enrollment });
  const devicePort = await listen(device.server, cfg.devicePort, cfg.host);
  const agentPort = await listen(agent.server, cfg.agentPort, cfg.host);
  // Recorded so the CLI finds a non-default agent port without extra config.
  fs.writeFileSync(path.join(cfg.dataDir, 'agent.port'), `${agentPort}\n`, { mode: 0o600 });
  log.info(`listening device=${cfg.host}:${devicePort} agent=${cfg.host}:${agentPort} data=${cfg.dataDir} devices=${store.list().length}`);

  const shutdown = (sig) => {
    log.info(`${sig}: shutting down`);
    for (const c of hub.conns.values()) c.close(1001, 'server shutting down');
    device.server.close();
    agent.server.close();
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  log.error(err.stack || err.message);
  process.exit(1);
});
