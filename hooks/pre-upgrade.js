#!/usr/bin/env node
/**
 * Pre-upgrade hook for zylos-computer-remote: back up the paired-device list.
 * Exit 1 aborts the upgrade.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';

const file = path.join(os.homedir(), 'zylos/components/computer-remote/devices.json');
if (fs.existsSync(file)) {
  try {
    JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`[pre-upgrade] ${file} is not valid JSON (${err.message}); fix or move it before upgrading.`);
    process.exit(1);
  }
  fs.copyFileSync(file, file + '.backup');
  fs.chmodSync(file + '.backup', 0o600);
  console.log('[pre-upgrade] devices.json backed up');
}
console.log('[pre-upgrade] Checks passed.');
