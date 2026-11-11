#!/usr/bin/env node
// Owner-side offline issuer. This utility must run only within an authenticated
// human approval workflow. Never expose its key or minting function to an Agent API.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
export function issueResumeIntent(scope, { key, now = Date.now(), userIntent } = {}) {
  if (userIntent !== 'resume') throw new Error('Explicit --user-intent resume is required');
  if (typeof key !== 'string' || key.length < 32) throw new Error('Owner issuer key is unavailable');
  for (const field of ['device_id', 'user_id', 'session_id', 'pause_epoch']) {
    if (typeof scope?.[field] !== 'string' || !scope[field] || scope[field].length > 256) throw new Error(field + ' required');
  }
  if (!Number.isSafeInteger(scope.pause_generation) || scope.pause_generation < 0) throw new Error('pause_generation required');
  const claims = { kind: 'resume', device_id: scope.device_id, user_id: scope.user_id,
    session_id: scope.session_id, pause_generation: scope.pause_generation, pause_epoch: scope.pause_epoch,
    nonce: crypto.randomUUID(), issued_at: now, expires_at: now + 60000 };
  return { ...claims, signature: crypto.createHmac('sha256', key).update(JSON.stringify(claims)).digest('hex') };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 2 || args[0] !== '--user-intent' || args[1] !== 'resume') throw new Error('Usage: trusted input JSON on stdin | issue-resume-intent.js --user-intent resume');
    const scope = JSON.parse(fs.readFileSync(0, 'utf8'));
    console.log(JSON.stringify(issueResumeIntent(scope, { key: process.env.COMPUTER_REMOTE_OWNER_ISSUER_KEY, userIntent: args[1] })));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

