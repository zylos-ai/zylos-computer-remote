// Read-only report over retained operation history. Join by call ID, never
// assume an installed version applied to earlier calls. Print aggregates only.
import { readFileSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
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
  const records = calls.filter(c => Number.isSafeInteger(c?.recorded_at_ms)
    && c.recorded_at_ms >= from && c.recorded_at_ms < until);
  const versions = new Map();
  for await (const line of lines) {
    const pos = line.indexOf('diagnostic {');
    if (pos < 0) continue;
    let event;
    try { event = JSON.parse(line.slice(pos + 'diagnostic '.length)); } catch { continue; }
    if (event.event !== 'execute_result' || !safeId(event.call_id)) continue;
    const v = release(event.client_version) ? event.client_version : null;
    const id = event.call_id;
    versions.set(id, versions.has(id) && versions.get(id) !== v ? null : v);
  }
  const counts = { ok: 0, error: 0, unknown: 0, paused: 0, blocked_by_policy: 0, denied_by_user: 0, needs_app_grant: 0 };
  const reasons = new Map();
  let otherVersion = 0, unattributed = 0;
  for (const row of records) {
    const actual = versions.get(row.call_id);
    if (!actual) { unattributed++; continue; }
    if (actual !== version) { otherVersion++; continue; }
    const { status, error_code } = resultDiagnostic({ status: row.status, error: { code: row.error_code } });
    counts[status]++;
    if (status === 'ok') continue;
    const action = row.actions?.length === 1 ? actionKinds(row.actions)[0]?.type || 'unknown' : 'batch_or_missing';
    const key = [status, error_code || 'unspecified', action].join('/');
    reasons.set(key, (reasons.get(key) || 0) + 1);
  }
  const matched = records.length - unattributed - otherVersion;
  const nonOk = matched - counts.ok;
  return { start, endExclusive: end, utcOffset: '+08:00', version, retained: records.length, matched,
    unattributed, otherVersion, counts, nonOk, nonOkPercent: matched ? +(100 * nonOk / matched).toFixed(2) : null,
    reasons: Object.fromEntries([...reasons].sort((a,b) => b[1]-a[1])) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [start, end, version, history, log] = process.argv.slice(2);
    const { calls } = JSON.parse(readFileSync(history, 'utf8'));
    const input = createReadStream(log);
    try {
      const lines = createInterface({ input, crlfDelay: Infinity });
      console.log(JSON.stringify(await summarize(calls, lines, start, end, version), null, 2));
    } finally { input.destroy(); }
  } catch {
    console.error('Check files and arguments: node scripts/failure-report.js START_DATE END_EXCLUSIVE VERSION calls.json out.log (dates YYYY-MM-DD, UTC+8)');
    process.exitCode = 1;
  }
}
