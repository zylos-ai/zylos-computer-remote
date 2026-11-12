// Runtime configuration. Everything is environment-driven (no install-time
// config.json): the ports, data dir and protocol timings are deployment facts,
// and tests override them per run.
//
// Two listeners, both bound to 127.0.0.1:
//   device lane (default 3804) - the ONLY lane Caddy routes publicly
//                                (/computer-remote/* -> strip prefix -> here).
//                                Serves /device/v1/{pair,unpair,ws} only.
//   agent lane  (default 3805) - loopback-only API for scripts/computer.js.
//                                Never routed; refuses proxied requests.
// 3803 (the originally suggested port) is already taken on this host by
// browser-remote's agent lane, so the defaults start at 3804.

import os from 'node:os';
import path from 'node:path';

function int(name, def) {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

export function dataDir() {
  return process.env.COMPUTER_REMOTE_DATA_DIR || path.join(os.homedir(), 'zylos/components/computer-remote');
}

export function loadConfig() {
  return {
    host: '127.0.0.1',
    devicePort: int('COMPUTER_REMOTE_DEVICE_PORT', 3804),
    agentPort: int('COMPUTER_REMOTE_AGENT_PORT', 3805),
    dataDir: dataDir(),
    heartbeatMs: int('COMPUTER_REMOTE_HEARTBEAT_MS', 20_000),
    offlineAfterMs: int('COMPUTER_REMOTE_OFFLINE_AFTER_MS', 60_000),
    authTimeoutMs: int('COMPUTER_REMOTE_AUTH_TIMEOUT_MS', 15_000),
    callTimeoutMs: int('COMPUTER_REMOTE_CALL_TIMEOUT_MS', 120_000),
    sessionIdleMs: int('COMPUTER_REMOTE_SESSION_IDLE_MS', 10 * 60_000),
    pairingTtlMs: int('COMPUTER_REMOTE_PAIRING_TTL_MS', 10 * 60_000),
    actionsPerMinute: int('COMPUTER_REMOTE_ACTIONS_PER_MIN', 60),
    maxBatch: 10,
    // Provision only with a trusted explicit-user-intent issuer; absent = disabled.
    resumeIntentKey: process.env.COMPUTER_REMOTE_RESUME_INTENT_KEY || null,
    // Bad pairing codes: per client IP and globally, in a sliding window.
    pairFailMaxPerIp: int('COMPUTER_REMOTE_PAIR_FAIL_PER_IP', 10),
    pairFailMaxGlobal: int('COMPUTER_REMOTE_PAIR_FAIL_GLOBAL', 50),
    pairFailWindowMs: int('COMPUTER_REMOTE_PAIR_FAIL_WINDOW_MS', 10 * 60_000),
    signatureSkewMs: 5 * 60_000,
    // Mac client reminder-only update hint (see client-update.js). Off unless
    // COMPUTER_REMOTE_CLIENT_UPDATE_ENABLED=1|true (kill switch).
    clientUpdate: {
      enabled: /^(1|true|yes|on)$/i.test(process.env.COMPUTER_REMOTE_CLIENT_UPDATE_ENABLED || ''),
      latestVersion: process.env.COMPUTER_REMOTE_CLIENT_LATEST_VERSION || '',
      minVersion: process.env.COMPUTER_REMOTE_CLIENT_MIN_VERSION || '',
      updateBaseUrl: process.env.COMPUTER_REMOTE_CLIENT_UPDATE_BASE_URL || '',
      downloadUrl: process.env.COMPUTER_REMOTE_CLIENT_DOWNLOAD_URL || '',
      notes: process.env.COMPUTER_REMOTE_CLIENT_UPDATE_NOTES || '',
    },
  };
}
