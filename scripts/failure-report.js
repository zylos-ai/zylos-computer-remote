// Read-only report over retained operation history. Join by call ID, never
// assume an installed version applied to earlier calls. Print aggregates only.
import { readFileSync, createReadStream, readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resultDiagnostic, actionKinds, safeId } from '../src/lib/diagnostics.js';

const release = value => typeof value === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(value);
const timestamp = value => {
  if (!/^\d{4}-\d\d-\d\d$/.test(value)) throw new Error('invalid date');
  const day = Date.parse(value + 'T00:00:00Z');
  if (new Date(day).toISOString().slice(0, 10) !== value) throw new Error('invalid date');
  return day - 8 * 3600_000;
};

export async function summarize(calls, lines, start, end, version) {
  const from = timestamp(start), until = timestamp(end);
  if (from >= until || !release(version)) throw new Error('invalid period or release');
  // One call = one record, even if history retained it twice.
  const byCall = new Map();
  let duplicateRecords = 0;
  for (const c of calls) {
    if (!Number.isSafeInteger(c?.recorded_at_ms) || c.recorded_at_ms < from || c.recorded_at_ms >= until) continue;
    const key = safeId(c.call_id) ? c.call_id : Symbol('no-call-id');
    if (byCall.has(key)) { duplicateRecords++; if (byCall.get(key).recorded_at_ms > c.recorded_at_ms) continue; }
    byCall.set(key, c);
  }
  const records = [...byCall.values()];
  // The same execute_result may appear in the live and a rotated log: an
  // identical version is one match, a different version is a conflict.
  const versions = new Map(), versionConflicts = new Set();
  for await (const line of lines) {
    const pos = line.indexOf('diagnostic {');
    if (pos < 0) continue;
    let event;
    try { event = JSON.parse(line.slice(pos + 'diagnostic '.length)); } catch { continue; }
    if (event.event !== 'execute_result' || !safeId(event.call_id)) continue;
    const v = release(event.client_version) ? event.client_version : null;
    const id = event.call_id;
    if (versions.has(id) && (versionConflicts.has(id) || versions.get(id) !== v)) { versionConflicts.add(id); versions.set(id, null); }
    else versions.set(id, v);
  }
  const counts = { ok: 0, error: 0, unknown: 0, paused: 0, blocked_by_policy: 0, denied_by_user: 0, needs_app_grant: 0 };
  const reasons = new Map();
  const unmatched = { no_result: 0, conflicting_versions: 0, unknown_version: 0, reasons: new Map() };
  const reasonKey = row => {
    const { status, error_code } = resultDiagnostic({ status: row.status, error: { code: row.error_code } });
    const action = row.actions?.length === 1 ? actionKinds(row.actions)[0]?.type || 'unknown' : 'batch_or_missing';
    return { status, key: [status, error_code || 'unspecified', action].join('/') };
  };
  let otherVersion = 0, unattributed = 0;
  for (const row of records) {
    const actual = versions.get(row.call_id);
    if (!actual) {
      unattributed++;
      if (!versions.has(row.call_id)) unmatched.no_result++;
      else if (versionConflicts.has(row.call_id)) unmatched.conflicting_versions++;
      else unmatched.unknown_version++;
      const { key } = reasonKey(row);
      unmatched.reasons.set(key, (unmatched.reasons.get(key) || 0) + 1);
      continue;
    }
    if (actual !== version) { otherVersion++; continue; }
    const { status, key } = reasonKey(row);
    counts[status]++;
    if (status === 'ok') continue;
    reasons.set(key, (reasons.get(key) || 0) + 1);
  }
  const matched = records.length - unattributed - otherVersion;
  const nonOk = matched - counts.ok;
  return { start, endExclusive: end, utcOffset: '+08:00', version, retained: records.length, matched,
    unattributed, otherVersion, duplicateRecords,
    unmatched: { no_result: unmatched.no_result, conflicting_versions: unmatched.conflicting_versions,
      unknown_version: unmatched.unknown_version,
      reasons: Object.fromEntries([...unmatched.reasons].sort((a,b) => b[1]-a[1])) },
    counts, nonOk, nonOkPercent: matched ? +(100 * nonOk / matched).toFixed(2) : null,
    reasons: Object.fromEntries([...reasons].sort((a,b) => b[1]-a[1])) };
}

// The given log plus its rotated siblings (out.log.1, out.log.2.gz,
// pm2-logrotate out__2026-12-10_00-00-00.log[.gz]). Order does not matter.
export function rotatedLogs(log) {
  const dir = path.dirname(log), base = path.basename(log);
  const stem = base.replace(/\.log$/, '');
  const esc = v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sibling = new RegExp(`^(?:${esc(base)}\\.\\d+|${esc(stem)}__[\\w.-]+\\.log)(?:\\.gz)?$`);
  let names = [];
  try { names = readdirSync(dir).filter(name => sibling.test(name)).sort().reverse(); } catch { /* only the given file */ }
  return [...names.map(name => path.join(dir, name)), log];
}

async function* readLines(files) {
  for (const file of files) {
    const input = createReadStream(file);
    const stream = file.endsWith('.gz') ? input.pipe(createGunzip()) : input;
    try { yield* createInterface({ input: stream, crlfDelay: Infinity }); }
    finally { input.destroy(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [start, end, version, history, ...logs] = process.argv.slice(2);
    if (!logs.length) throw new Error('missing log');
    const { calls } = JSON.parse(readFileSync(history, 'utf8'));
    const files = [...new Set(logs.flatMap(rotatedLogs))];
    console.log(JSON.stringify(await summarize(calls, readLines(files), start, end, version), null, 2));
  } catch {
    console.error('Check files and arguments: node scripts/failure-report.js START_DATE END_EXCLUSIVE VERSION calls.json out.log [more.log ...] (dates YYYY-MM-DD, UTC+8; rotated out.log.N / out__*.log[.gz] are read too)');
    process.exitCode = 1;
  }
}
