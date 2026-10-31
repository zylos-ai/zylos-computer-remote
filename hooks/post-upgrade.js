#!/usr/bin/env node
/**
 * Post-upgrade hook for zylos-computer-remote. No schema migrations yet
 * (devices.json version 1); re-asserts data-dir permissions.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';

const DATA_DIR = path.join(os.homedir(), 'zylos/components/computer-remote');
if (fs.existsSync(DATA_DIR)) {
  fs.chmodSync(DATA_DIR, 0o700);
  for (const f of ['devices.json', 'agent.token', 'agent.port']) {
    const p = path.join(DATA_DIR, f);
    if (fs.existsSync(p)) fs.chmodSync(p, 0o600);
  }
}
console.log('[post-upgrade] Complete.');
