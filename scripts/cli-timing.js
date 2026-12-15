// Optional agent-side measurements. These intervals never establish UI success
// or split remote execution, network, model inference and scheduling time.
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { KEYBOARD_TIMING_PHASES, safeKeyboardTiming } from '../src/lib/diagnostics.js';

export const TIMING_PHASES = ['argument_parse', 'request_prepare', 'http_to_headers', 'response_decode', 'result_processing', 'serialization_preflight'];
const COMMANDS = ['screenshot', 'act', 'apps', 'capabilities', 'devices', 'health', 'diagnostics', 'history', 'history-feedback', 'files', 'pair-code', 'unpair', 'resume'];
const OUTCOMES = ['success', 'device_error', 'transport_or_usage_error'];
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_MS = 24 * 60 * 60 * 1000;
const MAX_RECORDS = 256;
const MAX_BYTES = 256 * 1024;
const round = n => Math.round(Math.max(0, n) * 1000) / 1000;
function bad() { return Object.assign(new Error('invalid timing metadata; provide timing-only records with a valid workflow UUID'), { code: 'invalid_timing_metadata' }); }
export function timingOptions(opts) {
  if (opts.timingWorkflow !== undefined && (typeof opts.timingWorkflow !== 'string' || !UUID.test(opts.timingWorkflow))) throw bad();
  return { enabled: opts.timing === true || opts.timingWorkflow !== undefined, workflow: opts.timingWorkflow ?? null };
}
export class CliTiming {
  constructor({ now = () => performance.now(), wall = () => Date.now(), id = randomUUID() } = {}) {
    this.now = now; this.wall = wall; this.id = id; this.start = now(); this.started = wall();
    this.phases = Object.fromEntries(TIMING_PHASES.map(k => [k, 0])); this.requests = 0;
  }
  measure(name, fn) {
    const start = this.now();
    try { return fn(); } finally { this.phases[name] += this.now() - start; }
  }
  async measureAsync(name, fn) {
    const start = this.now();
    try { return await fn(); } finally { this.phases[name] += this.now() - start; }
  }
  // keyboardTiming: optional per-step Desktop transaction.keyboard_timing_ms
  // (as surfaced in result.keyboard_timing_ms). Measured on the Mac, not here.
  record(command, workflow, outcome, callId = null, keyboardTiming = null) {
    const keyboard = keyboardSteps(keyboardTiming);
    return { schema: 1, source: 'agent_cli', timing_id: this.id, workflow_id: workflow,
      call_id: typeof callId === 'string' && UUID.test(callId) ? callId : null,
      command: COMMANDS.includes(command) ? command : 'unknown', outcome,
      started_at_ms: this.started, finished_at_ms: this.wall(), elapsed_ms: round(this.now() - this.start),
      request_count: this.requests, phase_ms: Object.fromEntries(TIMING_PHASES.map(k => [k, round(this.phases[k])])),
      ...(keyboard.length ? { keyboard_timing_ms: keyboard } : {}) };
  }
}
function keyboardSteps(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 64).map(step => {
    const timing = safeKeyboardTiming(step);
    return timing && Number.isSafeInteger(step.step) && step.step >= 0 ? { step: step.step, ...timing } : null;
  }).filter(Boolean);
}
function validKeyboardTiming(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= 64 && value.every(step => step && typeof step === 'object'
    && Number.isSafeInteger(step.step) && step.step >= 0
    && Object.keys(step).every(k => k === 'step' || KEYBOARD_TIMING_PHASES.includes(k))
    && KEYBOARD_TIMING_PHASES.every(k => step[k] === undefined || Number.isFinite(step[k]) && step[k] >= 0 && step[k] <= MAX_MS));
}
function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}
const RECORD_KEYS = ['schema','source','timing_id','workflow_id','call_id','command','outcome','started_at_ms','finished_at_ms','elapsed_ms','request_count','phase_ms'];
export function validateTimingRecord(value) {
  const keyboard = value && typeof value === 'object' && Object.hasOwn(value, 'keyboard_timing_ms');
  if (keyboard && !validKeyboardTiming(value.keyboard_timing_ms)) throw bad();
  if (!exactKeys(value, keyboard ? [...RECORD_KEYS, 'keyboard_timing_ms'] : RECORD_KEYS)
    || value.schema !== 1 || value.source !== 'agent_cli' || typeof value.timing_id !== 'string' || !UUID.test(value.timing_id)
    || !(value.workflow_id === null || typeof value.workflow_id === 'string' && UUID.test(value.workflow_id))
    || !(value.call_id === null || typeof value.call_id === 'string' && UUID.test(value.call_id))
    || ![...COMMANDS,'unknown'].includes(value.command) || !OUTCOMES.includes(value.outcome)
    || !Number.isSafeInteger(value.started_at_ms) || value.started_at_ms < 0
    || !Number.isSafeInteger(value.finished_at_ms) || value.finished_at_ms < 0
    || !Number.isFinite(value.elapsed_ms) || value.elapsed_ms < 0 || value.elapsed_ms > MAX_MS
    || !Number.isSafeInteger(value.request_count) || value.request_count < 0 || value.request_count > 100000
    || !exactKeys(value.phase_ms, TIMING_PHASES)
    || TIMING_PHASES.some(k => !Number.isFinite(value.phase_ms[k]) || value.phase_ms[k] < 0 || value.phase_ms[k] > MAX_MS)) throw bad();
  return value;
}
export function summarizeTiming(records) {
  if (!Array.isArray(records) || !records.length || records.length > MAX_RECORDS) throw bad();
  records.forEach(validateTimingRecord);
  const workflow = records[0].workflow_id;
  if (!workflow || records.some(r => r.workflow_id !== workflow) || new Set(records.map(r => r.timing_id)).size !== records.length) throw bad();
  const sorted = [...records].sort((a,b) => a.started_at_ms - b.started_at_ms || a.finished_at_ms - b.finished_at_ms);
  const anomalies = sorted.filter(r => r.finished_at_ms < r.started_at_ms || Math.abs((r.finished_at_ms - r.started_at_ms) - r.elapsed_ms) > 1000).length;
  let union = 0, gaps = 0, overlap = 0, end = null;
  if (!anomalies) for (const r of sorted) {
    if (end === null) union = r.finished_at_ms - r.started_at_ms;
    else {
      gaps += Math.max(0, r.started_at_ms - end);
      overlap += Math.max(0, Math.min(end, r.finished_at_ms) - r.started_at_ms);
      union += Math.max(0, r.finished_at_ms - Math.max(end, r.started_at_ms));
    }
    end = Math.max(end ?? 0, r.finished_at_ms);
  }
  return { schema: 1, workflow_id: workflow, records: records.length,
    outcomes: Object.fromEntries(OUTCOMES.map(k => [k, records.filter(r => r.outcome === k).length])),
    elapsed_cli_sum_ms: round(records.reduce((n,r) => n + r.elapsed_ms, 0)),
    phase_sum_ms: Object.fromEntries(TIMING_PHASES.map(k => [k, round(records.reduce((n,r) => n + r.phase_ms[k], 0))])),
    keyboard_steps: records.reduce((n,r) => n + (r.keyboard_timing_ms?.length || 0), 0),
    keyboard_phase_sum_ms: Object.fromEntries(KEYBOARD_TIMING_PHASES.map(k => [k, round(records.reduce((n,r) =>
      n + (r.keyboard_timing_ms || []).reduce((m,s) => m + (s[k] || 0), 0), 0))])),
    clock_anomaly_records: anomalies,
    wall_span_ms: anomalies ? null : sorted.at(-1) && Math.max(...records.map(r => r.finished_at_ms)) - sorted[0].started_at_ms,
    observed_call_union_ms: anomalies ? null : union, intercall_gap_ms: anomalies ? null : gaps,
    overlapping_call_ms: anomalies ? null : overlap,
    attribution: { intercall_gap: 'unattributed', http_to_headers: 'composite_roundtrip',
      model_inference_ms: null, image_inference_ms: null, pure_network_ms: null,
      excludes: ['module_startup', 'stdout_drain', 'final_timing_metadata_serialization'] } };
}
export async function readTimingSummary(stream) {
  let bytes = 0; const chunks = [];
  for await (const chunk of stream) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_BYTES) throw bad();
    chunks.push(Buffer.from(chunk));
  }
  const lines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/).filter(line => line.trim());
  if (lines.length > MAX_RECORDS) throw bad();
  let records;
  try { records = lines.map(line => JSON.parse(line)); } catch { throw bad(); }
  return summarizeTiming(records);
}
