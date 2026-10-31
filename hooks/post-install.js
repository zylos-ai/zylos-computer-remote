#!/usr/bin/env node
/**
 * Post-install hook for zylos-computer-remote.
 * CLI handles file sync, npm install, manifest and PM2 registration; this hook
 * only prepares the data directory (0700). devices.json and agent.token are
 * created by the service itself (0600). No config.json: nothing to configure.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';

const DATA_DIR = path.join(os.homedir(), 'zylos/components/computer-remote');
const DIRS = [DATA_DIR, path.join(DATA_DIR, 'logs')];

for (const dir of DIRS) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

console.log('[post-install] Data directory ready:', DATA_DIR);
console.log('[post-install] Next: issue a pairing code for the owner\'s Mac:');
console.log('[post-install]   node ~/zylos/.claude/skills/computer-remote/scripts/computer.js pair-code');
console.log('[post-install] Complete!');
