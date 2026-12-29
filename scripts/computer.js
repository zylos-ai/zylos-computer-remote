#!/usr/bin/env node
/**
 * Drive the owner's paired Mac (Coco Computer Use menu-bar app) through the
 * local zylos-computer-remote service. Talks only to the loopback agent lane.
 *
 *   computer.js pair-code [--name NAME]          one-shot pairing code (10 min)
 *   computer.js devices                          paired Macs, online / last seen
 *   computer.js authorization-events             notification availability and bounded recent outcomes
 *   computer.js health                           gateway liveness only; no screenshot/input
 *   computer.js exec '<json>' --device ID      start/status/cancel/input for an authorized client command; never retries
 *   computer.js diagnostics [--device ID]        cached read-only updater diagnostics; no update check
 *   computer.js client-history-detail --id HISTORY_ID [--device ID]
 *   computer.js client-history [--device ID] [--app BUNDLE] [--limit 20]
 *   computer.js history [--device ID] [--app BUNDLE] [--action KIND] [--effect VERDICT] [--status STATUS] [--limit 20] [--call ID]
 *   computer.js history-feedback '<json>' [--device ID] explicit verdict linked to fresh bound observation
 *   computer.js screenshot [--device ID] [--app BUNDLE] [--shot-edge N] [--jpeg[=Q]]
 *   computer.js act '<json>' [--device ID] [--app BUNDLE] [--no-screenshot] [--allow-foreground]
 *        [--observe ax|shot|both|none] [--compact] [--shot-edge N] [--jpeg[=Q]]
 *        <json> = [actions...]  or  {"actions":[...], "target_app"?, "task_hint"?, "screenshot_after"?, "post_state"?, "compact"?, "screenshot_options"?}
 *        actions may address {"element": i} from the latest ax snapshot instead of x,y
 *   computer.js capabilities [--device ID]       negotiated action/transport capabilities
 *   computer.js apps [--device ID]               running apps + granted flag
 *   computer.js files roots [--device ID]         locally authorized file roots
 *   computer.js files request-root --reason TEXT --request-id UUID [--device ID]
 *   computer.js files request-status UUID [--device ID]
 *   computer.js files request-cancel UUID [--device ID]
 *   computer.js files list [PATH] --root ID [--device ID]
 *   computer.js files pull PATH --root ID --output PATH [--device ID]
 *   computer.js files push SOURCE --root ID --path RELATIVE_PATH [--device ID]
 *   computer.js unpair <device_id>
 *   computer.js brain start --goal TEXT --app BUNDLE [--window CGWINDOWID] [--dry-run] [--wait] [--device ID]
 *   computer.js brain status TASK_ID [--wait]     Computer Use Brain task state + evidence ledger
 *   computer.js brain stop TASK_ID                stop: no further input; dispatched input keeps its receipt
 *   computer.js brain answer TASK_ID approve|cancel [--note TEXT]
 *
 *   --timing [--timing-workflow UUID]             add safe CLI phase measurements
 *   timing-summary                                summarize timing-only NDJSON on stdin
 *
 * Output is JSON on stdout. Screenshots are saved to a private screenshot file
 * (0600) and only the path + size are printed; base64 never reaches stdout.
 * Exit codes: 0 ok, 2 the Mac answered with a non-ok status, 1 usage/transport error.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir } from '../src/lib/config.js';
import { buildBatchParams, interpretExecute } from '../src/lib/actions.js';
import { pullFile } from './file-pull.js';
import { pushFile } from './file-push.js';
import { validateHistoryQuery, validateEffectFeedback, validateClientHistoryQuery } from '../src/lib/history.js';
import { CliTiming, timingOptions, readTimingSummary } from './cli-timing.js';
import { validateExecRequest } from '../src/lib/command-exec.js';
import { validateFileRequest } from '../src/lib/file-transfer.js';

let activeTiming = null;
const measured = (phase, fn) => activeTiming ? activeTiming.measure(phase, fn) : fn();
const measuredAsync = (phase, fn) => activeTiming ? activeTiming.measureAsync(phase, fn) : fn();

export const CALL_TIMEOUT_MS = 120_000;
// The service gives up on the device at 120s; wait slightly longer so its
// device_timeout answer wins over a local abort.
const HTTP_TIMEOUT_MS = CALL_TIMEOUT_MS + 10_000;

function agentBase() {
  if (process.env.COMPUTER_REMOTE_AGENT_URL) return process.env.COMPUTER_REMOTE_AGENT_URL.replace(/\/+$/, '');
  let port = 3805;
  try { port = Number(fs.readFileSync(path.join(dataDir(), 'agent.port'), 'utf8').trim()) || port; } catch { /* default */ }
  return `http://127.0.0.1:${port}`;
}

function token() {
  try {
    return fs.readFileSync(path.join(dataDir(), 'agent.token'), 'utf8').trim();
  } catch {
    throw Object.assign(new Error(`cannot read ${path.join(dataDir(), 'agent.token')} - is zylos-computer-remote running?`), { code: 'service_unavailable' });
  }
}

async function call(method, route, body) {
  let res;
  try {
    const request = measured('request_prepare', () => ({
      url: agentBase() + route, options: { method,
        headers: { 'Content-Type': 'application/json', 'X-Computer-Remote-Token': token() },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) },
    }));
    if (activeTiming) activeTiming.requests++;
    res = await measuredAsync('http_to_headers', () => fetch(request.url, request.options));
  } catch (err) {
    if (err.code) throw err;
    const msg = err.name === 'TimeoutError' ? `no answer within ${HTTP_TIMEOUT_MS / 1000}s` : `service unreachable (${err.cause?.code || err.message})`;
    throw Object.assign(new Error(msg), { code: 'service_unavailable' });
  }
  const data = await measuredAsync('response_decode', () => res.json().catch(() => ({})));
  if (!res.ok) throw Object.assign(new Error(data.message || data.error || `HTTP ${res.status}`), { status: res.status, code: data.error });
  return data;
}

async function execute(device, action, params) {
  const data = await call('POST', '/v1/execute', { device, action, params });
  return measured('result_processing', () => ({ device_id: data.device_id, ...interpretExecute(data, { captureBackend: params?.actions?.filter(a => a.type === 'observe_window').at(-1)?.capture_backend, foregroundOwner: params?.actions?.length === 1 && params.actions[0].type === 'get_foreground_owner', keyboardDiagnostics: params?.actions?.filter(a => a.type === 'observe_window').at(-1)?.keyboard_diagnostics === true, captureOnly: {bindRequested:params?.actions?.filter(a=>a.type==='get_window').at(-1)?.capture_only===true,observeRequested:params?.actions?.filter(a=>a.type==='observe_window').at(-1)?.capture_only===true}, strictAx: {bindRequested:params?.actions?.filter(a=>a.type==='get_window').at(-1)?.ax_read_only===true,observeRequested:params?.actions?.filter(a=>a.type==='observe_window').at(-1)?.ax_read_only===true} }) }));
}

export function parseArgs(argv) {
  const opts = { _: [] };
  const seen = new Set();
  let duplicate = false, missing = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('-')) {
      const key = a === '-d' ? '--device' : a;
      if (seen.has(key)) duplicate = true;
      seen.add(key);
      if (['--device', '--reason', '--request-id', '--timing-workflow', '--id'].includes(key) && (argv[i + 1] === undefined || argv[i + 1].startsWith('--') || argv[i + 1] === '-d')) missing = true;
    }
    if (a === '--device' || a === '-d') opts.device = argv[++i];
    else if (a === '--app') opts.app = argv[++i];
    else if (a === '--name') opts.name = argv[++i];
    else if (a === '--root') opts.root = argv[++i];
    else if (a === '--output') opts.output = argv[++i];
    else if (a === '--path') opts.path = argv[++i];
    else if (a === '--reason') opts.reason = argv[++i];
    else if (a === '--request-id') opts.requestId = argv[++i];
    else if (a === '--action') opts.action = argv[++i];
    else if (a === '--effect') opts.effect = argv[++i] ?? '';
    else if (a === '--status') opts.status = argv[++i];
    else if (a === '--limit') opts.limit = argv[++i];
    else if (a === '--call') opts.callId = argv[++i];
    else if (a === '--id') opts.id = argv[++i];
    else if (a === '--hint') opts.hint = argv[++i];
    else if (a === '--goal') opts.goal = argv[++i];
    else if (a === '--window') opts.window = argv[++i];
    else if (a === '--note') opts.note = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--wait') opts.wait = true;
    else if (a === '--timing') opts.timing = true;
    else if (a === '--timing-workflow') { opts.timingWorkflow = argv[++i] ?? ''; }
    else if (a === '--no-screenshot') opts.noShot = true;
    else if (a === '--compact') opts.compact = true;
    else if (a === '--observe') opts.observe = argv[++i] ?? '';
    else if (a === '--shot-edge') opts.shotEdge = Number(argv[++i]);
    else if (a === '--jpeg') opts.jpeg = 70;
    else if (a.startsWith('--jpeg=')) opts.jpeg = Number(a.slice(7));
    else if (a === '--allow-foreground') opts.allowForeground = true;
    else opts._.push(a);
  }
  if (opts._[0] === 'exec' && (duplicate || missing)) throw Object.assign(new Error('Duplicate or missing command option'), { code: 'invalid_exec_request' });
  if (opts._[0] === 'files' && ['request-root', 'request-status', 'request-cancel'].includes(opts._[1]) && (duplicate || missing)) throw Object.assign(new Error(duplicate ? 'Duplicate directory request option' : 'Directory request option requires a value'), { code: 'invalid_file_request' });
  if (opts._[0] === 'client-history-detail' && (duplicate || missing)) {
    throw Object.assign(new Error('Client history options must be unique and have a value'), { code: 'invalid_client_history_query' });
  }
  return opts;
}

// cu-speedup: --observe ax|shot|both|none picks the post-batch observation;
// ax => compact numbered AX text + change summary, no image. --shot-edge N and
// --jpeg[=Q] shrink any screenshot (applied only by clients advertising
// screenshot_options_v1; older clients return the legacy PNG).
export function applyObserveOptions(p, opts) {
  if (opts.observe !== undefined) {
    if (!['ax', 'shot', 'both', 'none'].includes(opts.observe)) throw Object.assign(new Error('--observe must be ax|shot|both|none'), { status: 400 });
    if ((opts.observe === 'shot' || opts.observe === 'both') && (opts.noShot || p.screenshot_after === false))
      throw Object.assign(new Error('conflicting screenshot options'), { status: 400 });
    if (opts.observe === 'ax' || opts.observe === 'none') p.screenshot_after = false;
    else p.screenshot_after = true;
    if (opts.observe === 'none' || opts.observe === 'shot') p.post_state = 'none';
    if (opts.observe === 'ax' || opts.observe === 'both') { p.post_state = 'ax'; p.compact = true; }
  }
  if (opts.compact) p.compact = true;
  if (opts.shotEdge !== undefined || opts.jpeg !== undefined) {
    p.screenshot_options = { ...(p.screenshot_options || {}),
      ...(opts.shotEdge !== undefined ? { max_edge: opts.shotEdge } : {}),
      ...(opts.jpeg !== undefined ? { format: 'jpeg', quality: opts.jpeg } : {}) };
  }
  return p;
}

export function actParams(raw, opts) {
  if (raw === undefined) throw Object.assign(new Error(`act needs '<json actions>'`), { status: 400 });
  let p;
  try { p = JSON.parse(raw); } catch (e) { throw Object.assign(new Error(`act: invalid JSON (${e.message})`), { status: 400 }); }
  if (Array.isArray(p)) p = { actions: p };
  if (opts.app && !p.target_app) p.target_app = opts.app;
  if (opts.hint && !p.task_hint) p.task_hint = opts.hint;
  if (opts.noShot) p.screenshot_after = false;
  applyObserveOptions(p, opts);
  // Prefer exact-window background actions. Foreground is an agent-selected
  // next step under preferred mode, not a hidden CLI/gateway replay.
  // The legacy flag is a no-op: foreground delivery is explicit per action.
  if (p.interaction_policy === undefined) p.interaction_policy = 'background_preferred';
  const params = buildBatchParams(p);
  return { device: opts.device || p.device, params };
}

export function rootRequestParams(opts) {
  const op = { 'request-root': 'request_root', 'request-status': 'request_status', 'request-cancel': 'request_cancel' }[opts._[1]];
  if (!op) return null;
  const initial = op === 'request_root';
  const allowed = initial ? ['_', 'device', 'reason', 'requestId'] : ['_', 'device'];
  if (Object.keys(opts).some(key => !allowed.includes(key)) || opts._.length !== (initial ? 2 : 3)) throw Object.assign(new Error('Use files request-root --reason TEXT --request-id UUID, request-status UUID, or request-cancel UUID; optional --device'), { code: 'invalid_file_request' });
  if (opts.device !== undefined && (typeof opts.device !== 'string' || !opts.device || opts.device.length > 128)) throw Object.assign(new Error('Invalid device'), { code: 'invalid_file_request' });
  return validateFileRequest({ op, request_id: initial ? opts.requestId : opts._[2], ...(initial ? { reason: opts.reason } : {}) });
}

export function execParams(opts) {
  if (opts._.length !== 2 || Object.keys(opts).some(key => !['_', 'device'].includes(key))) throw Object.assign(new Error("Use exec '<json>' --device ID"), { code: 'invalid_exec_request' });
  let body;
  try { body = JSON.parse(opts._[1]); } catch { throw Object.assign(new Error('Invalid command JSON'), { code: 'invalid_exec_request' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.hasOwn(body, 'device')) throw Object.assign(new Error('Select device with --device only'), { code: 'invalid_exec_request' });
  const request = { ...body, device: opts.device };
  validateExecRequest(request);
  return request;
}

const BRAIN_SETTLED = new Set(['waiting_user', 'passed', 'failed', 'blocked', 'cancelled', 'budget_exhausted', 'user_timeout', 'planned']);
async function brainWait(id, deadlineMs = 200_000) {
  const end = Date.now() + deadlineMs;
  for (;;) {
    const v = await call('GET', `/v1/brain/tasks/${encodeURIComponent(id)}`);
    if (BRAIN_SETTLED.has(v.state) || Date.now() > end) return v;
    await new Promise(r => setTimeout(r, 250));
  }
}

export function brainRequest(o) {
  const sub = o._[1];
  const id = o._[2];
  if (sub === 'start') {
    if (typeof o.goal !== 'string' || !o.goal.trim()) throw Object.assign(new Error('brain start needs --goal TEXT'), { status: 400 });
    if (typeof o.app !== 'string' || !o.app) throw Object.assign(new Error('brain start needs --app BUNDLE'), { status: 400 });
    const win = o.window === undefined ? undefined : Number(o.window);
    if (win !== undefined && !(Number.isInteger(win) && win > 0)) throw Object.assign(new Error('--window must be a positive CGWindowID'), { status: 400 });
    return { method: 'POST', route: '/v1/brain/tasks', body: { ...(o.device ? { device: o.device } : {}), goal: o.goal, target_app: o.app,
      ...(win !== undefined ? { target_window: win } : {}), mode: o.dryRun ? 'dry_run' : 'background' } };
  }
  if (!id || !/^[A-Za-z0-9-]{1,64}$/.test(id)) throw Object.assign(new Error('brain status|stop|answer needs a TASK_ID'), { status: 400 });
  const base = `/v1/brain/tasks/${id}`;
  if (sub === 'status') return { method: 'GET', route: base };
  if (sub === 'stop') return { method: 'POST', route: `${base}/stop`, body: {} };
  if (sub === 'answer') {
    const decision = o._[3];
    if (!['approve', 'cancel'].includes(decision)) throw Object.assign(new Error('brain answer TASK_ID approve|cancel [--note TEXT]'), { status: 400 });
    return { method: 'POST', route: `${base}/answer`, body: { decision, ...(o.note !== undefined ? { note: o.note } : {}) } };
  }
  throw Object.assign(new Error('Use brain start|status|stop|answer'), { status: 400 });
}

const COMMANDS = {
  brain: async (o) => {
    const r = brainRequest(o);
    const v = await call(r.method, r.route, r.body);
    return o.wait && (o._[1] === 'start' || o._[1] === 'status') ? brainWait(v.task_id) : v;
  },
  exec: async opts => {
    const data = await call('POST', '/v1/exec', execParams(opts));
    return { device_id: data.device_id, status_code: data.status_code, ...data.body, ok: data.status_code === 200 && data.body?.status === 'ok' };
  },
  'timing-summary': async o => {
    if (Object.keys(o).some(k => k !== '_') || o._.length !== 1) throw Object.assign(new Error('timing-summary reads timing-only NDJSON from stdin and accepts no flags'), { code: 'invalid_timing_metadata' });
    return readTimingSummary(process.stdin);
  },
  'pair-code': async (o) => {
    const r = await call('POST', '/v1/pair-code', { name: o.name });
    return { ...r, instructions: 'In the Coco Computer Use menu: Server URL = the public base (e.g. https://zylos101.coco.site/computer-remote), code = above, then "Pair this Mac".' };
  },
  devices: async () => call('GET', '/v1/devices'),
  health: async () => call('GET', '/v1/health'),
  diagnostics: async o => {
    if (o._.length !== 1 || Object.keys(o).some(key => !['_', 'device'].includes(key))) throw Object.assign(new Error('diagnostics accepts only --device'), { code: 'invalid_diagnostics_query' });
    const search = new URLSearchParams(o.device === undefined ? {} : { device: o.device });
    const data = await call('GET', `/v1/diagnostics${search.size ? `?${search}` : ''}`);
    return { device_id: data.device_id, ok: data.status_code === 200 && data.body?.status === 'ok', ...data.body };
  },
  'client-history-detail': async o => {
    if (o._.length !== 1 || Object.keys(o).some(key => !['_', 'device', 'id'].includes(key))) {
      throw Object.assign(new Error('client-history-detail requires --id and accepts --device'), { code: 'invalid_client_history_query' });
    }
    const search = new URLSearchParams();
    for (const key of ['device', 'id']) if (o[key] !== undefined) search.set(key, o[key]);
    validateClientHistoryQuery(search, true);
    return call('GET', `/v1/client-history/detail?${search}`);
  },
  'client-history': async o => {
    if (o._.length !== 1 || Object.keys(o).some(key => !['_', 'device', 'app', 'limit'].includes(key))) {
      throw Object.assign(new Error('client-history accepts --device, --app, and --limit'), { code: 'invalid_client_history_query' });
    }
    const search = new URLSearchParams();
    for (const key of ['device', 'app', 'limit']) if (o[key] !== undefined) search.set(key, o[key]);
    validateClientHistoryQuery(search);
    return call('GET', `/v1/client-history?${search}`);
  },
  history: async o => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries({ device: o.device, app: o.app, action: o.action, status: o.status, effect:o.effect, limit: o.limit, call_id: o.callId })) if (value !== undefined) search.set(key,value);
    validateHistoryQuery(search);
    return call('GET', `/v1/history?${search}`);
  },
  'history-feedback': async o => {
    if (o._.length !== 2 || Object.keys(o).some(k=>!['_','device'].includes(k))) throw Object.assign(new Error('history-feedback needs one JSON object and optional --device'),{code:'invalid_effect_feedback'});
    let body;
    try { body=JSON.parse(o._[1]); } catch { throw Object.assign(new Error('Invalid effect feedback JSON'),{code:'invalid_effect_feedback'}); }
    if (o.device !== undefined) body={...body,device:o.device};
    return call('POST','/v1/history/feedback',validateEffectFeedback(body));
  },
  screenshot: async (o) => {
    const params = { actions: [{ type: 'screenshot' }], screenshot_after: false };
    if (o.app) params.target_app = o.app;
    applyObserveOptions(params, { shotEdge: o.shotEdge, jpeg: o.jpeg });
    if (o.hint) params.task_hint = o.hint;
    return execute(o.device, 'computer.batch', params);
  },
  act: async (o) => {
    const { device, params } = actParams(o._[1], o); // validate before any network call
    return execute(device, 'computer.batch', params);
  },
  'authorization-events': async () => call('GET', '/v1/authorization-events'),
  capabilities: async (o) => execute(o.device, 'computer.capabilities', {}),
  apps: async (o) => execute(o.device, 'computer.list_apps', {}),
  resume: async (o) => {
    const intent = JSON.parse(o._[1] || 'null');
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)) throw new Error('resume requires a signed intent object');
    return execute(o.device, 'computer.resume', { intent });
  },
  files: async (o) => {
    const request = async params => {
      const data = await call('POST', '/v1/files', { device: o.device, ...params });
      if (data.status_code !== 200 || data.body?.status !== 'ok') throw Object.assign(new Error(data.body?.error?.message || 'File request failed'), { code: data.body?.error?.code || 'file_request_failed', status: data.status_code,
        ...(Number.isSafeInteger(data.body?.error?.retry_after_ms) && data.body.error.retry_after_ms >= 0 && data.body.error.retry_after_ms <= 24 * 60 * 60_000 ? { retryAfterMs: data.body.error.retry_after_ms } : {}) });
      return data.body;
    };
    const op = o._[1];
    const approval = rootRequestParams(o);
    if (approval) {
      try { return await request(approval); }
      catch (error) {
        error.recovery = { request_id: approval.request_id, next_step: 'request_status', automatic_replay_allowed: false,
          ...(Number.isSafeInteger(error.retryAfterMs) ? { retry_after_ms: error.retryAfterMs } : {}) };
        throw error;
      }
    }
    if (op === 'roots') return request({ op });
    if (!o.root) throw new Error('files list/pull/push requires --root ID');
    if (op === 'list') return request({ op, root_id: o.root, relative_path: o._[2] || '' });
    if (op === 'push') return pushFile({ request, rootId: o.root, source: o._[2], relativePath: o.path, onProgress: ({ sent, size }) => { console.error(`File upload: ${sent}/${size} bytes`); } });
    if (op !== 'pull' || !o._[2]) throw new Error('Use files roots, files list [PATH], files pull PATH --root ID --output PATH, or files push SOURCE --root ID --path RELATIVE_PATH');
    let lastBytes = 0; let lastTime = 0;
    return pullFile({ request, rootId: o.root, relativePath: o._[2], output: o.output, onProgress: ({ received, size }) => {
      const now = Date.now();
      if (received === size || received - lastBytes >= 1024 * 1024 || now - lastTime >= 1000) {
        console.error(`File transfer: ${received}/${size} bytes`); lastBytes = received; lastTime = now;
      }
    } });
  },
  unpair: async (o) => {
    const id = o._[1] || o.device;
    if (!id) throw Object.assign(new Error('unpair needs a device_id'), { status: 400 });
    return call('POST', '/v1/unpair', { device: id });
  },
};

function usage() {
  const src = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  console.log(src.split('/**')[1].split('*/')[0].replace(/^ \* ?/gm, '').trim());
}

async function main() {
  const timer = new CliTiming();
  let opts;
  try { opts = timer.measure('argument_parse', () => parseArgs(process.argv.slice(2))); }
  catch (error) { console.error(JSON.stringify({ error: error.message, code: error.code || 'invalid_file_request' })); process.exitCode = 1; return; }
  const cmd = opts._[0];
  if (!cmd || ['help', '--help', '-h'].includes(cmd)) { usage(); return; }
  let timing = { enabled: false, workflow: null };
  try {
    if (cmd === 'timing-summary' && Object.keys(opts).some(k => k !== '_')) throw Object.assign(new Error('timing-summary accepts no flags'), { code: 'invalid_timing_metadata' });
    timing = timingOptions(opts);
    activeTiming = timing.enabled ? timer : null;
    // Measurement flags are CLI-local and never reach API query validation.
    delete opts.timing; delete opts.timingWorkflow;
    const handler = COMMANDS[cmd];
    if (!handler) throw new Error(`unknown command: ${cmd}`);
    const result = await handler(opts);
    const outcome = result.ok === false ? 'device_error' : 'success';
    if (timing.enabled) {
      timer.measure('serialization_preflight', () => JSON.stringify(result, null, 2));
      result.cli_timing = timer.record(cmd, timing.workflow, outcome, result.call_id, result.keyboard_timing_ms);
    }
    console.log(JSON.stringify(result, null, 2));
    // Let stdout drain naturally: immediate exit can truncate large piped observations.
    process.exitCode = result.ok === false ? 2 : 0;
  } catch (err) {
    const payload = { error: err.message };
    if (err.status) payload.status = err.status;
    if (err.code) payload.code = err.code;
    if (err.recovery) payload.recovery = err.recovery;
    if (timing.enabled) {
      timer.measure('serialization_preflight', () => JSON.stringify(payload));
      payload.cli_timing = timer.record(cmd, timing.workflow, 'transport_or_usage_error');
    }
    console.error(JSON.stringify(payload));
    process.exitCode = 1;
  } finally { activeTiming = null; }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main();
}
