import crypto from 'node:crypto';

export const COMMAND_EXEC_CAPABILITY = 'command_exec_v1';
export const COMMAND_INPUT_CAPABILITY = 'command_exec_stdin_v1';
export const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const isId = value => typeof value === 'string' && ID.test(value);
const ERROR_CODES = new Set(['command_execution_disabled', 'command_execution_revoked', 'invalid_command_input', 'duplicate_input_id', 'command_input_unavailable', 'command_input_closed', 'command_input_busy', 'command_input_limit', 'command_input_failed', 'bad_request', 'command_execution_unavailable', 'invalid_command_request', 'execution_not_found', 'duplicate_execution_id', 'command_execution_failed', 'command_platform_unsupported', 'command_cleanup_unresolved', 'command_execution_busy', 'command_connection_required', 'invalid_command_limits', 'invalid_command_cwd', 'node_runtime_unavailable', 'command_history_full', 'command_claim_capacity', 'paused', 'client_upgrading', 'connection_expired', 'connection_changed', 'exec_scope_changed', 'exec_refused', 'unsupported_capability']);
const STATES = new Set(['claimed', 'starting', 'running', 'stopping', 'exited', 'spawn_error', 'cancelled', 'timeout', 'output_limit', 'authorization_changed', 'outcome_unknown', 'paused', 'emergency_stop', 'gateway_disconnected', 'session_ended', 'connection_changed', 'disabled', 'shutdown', 'client_upgrading', 'local_command_permission_revoked', 'archived', 'retired_previous_boot']);
// These Desktop refusals happen before spawning, writing to stdin or
// cancelling a process. Duplicate IDs describe this attempt only: the
// original execution/input may already have happened.
const REFUSAL_STATUS = new Map([
  ...['bad_request', 'invalid_command_request', 'invalid_command_input', 'invalid_command_limits', 'invalid_command_cwd'].map(code => [code, 400]),
  ...['command_execution_disabled', 'command_execution_unavailable', 'paused', 'unsupported_capability', 'connection_expired', 'command_platform_unsupported', 'node_runtime_unavailable', 'command_connection_required'].map(code => [code, 403]),
  ...['duplicate_execution_id', 'duplicate_input_id', 'execution_not_found', 'command_input_unavailable', 'command_input_closed', 'command_cleanup_unresolved'].map(code => [code, 409]),
  ...['command_execution_busy', 'command_input_busy', 'command_input_limit', 'command_history_full', 'command_claim_capacity'].map(code => [code, 429]),
]);
const invalid = () => { throw Object.assign(new Error('Invalid command request; supply an explicit device, execution UUID, and supported fields'), { status: 400, code: 'invalid_exec_request' }); };
const object = x => x && typeof x === 'object' && !Array.isArray(x);
const text = (x, max, nonempty = false) => typeof x === 'string' && x.length <= max && !x.includes('\0') && (!nonempty || !!x);

export function validateExecRequest(body) {
  if (!object(body) || !['start', 'status', 'cancel', 'input'].includes(body.op)) invalid();
  const allowed = new Set(['device', 'op', 'execution_id', ...(body.op === 'start' ? ['executable', 'argv', 'cwd', 'timeout_ms', 'max_output_bytes', 'stdin_mode'] : body.op === 'input' ? ['input_id', 'data', 'eof'] : [])]);
  if (Object.keys(body).some(key => !allowed.has(key)) || !text(body.device, 128, true) || !isId(body.execution_id)) invalid();
  if (body.op === 'start') {
    if (body.stdin_mode !== undefined && !['closed', 'pipe'].includes(body.stdin_mode)) invalid();
    if (!text(body.executable, 4096, true) || body.executable !== 'node' && !body.executable.startsWith('/') || !text(body.cwd, 4096, true) || !body.cwd.startsWith('/')) invalid();
    if (!Array.isArray(body.argv) || body.argv.length > 128 || body.argv.some(arg => !text(arg, 32768)) || body.argv.reduce((bytes, arg) => bytes + Buffer.byteLength(arg), 0) > 65536) invalid();
    if (body.timeout_ms !== undefined && (!Number.isSafeInteger(body.timeout_ms) || body.timeout_ms < 100 || body.timeout_ms > 300000)) invalid();
    if (body.max_output_bytes !== undefined && (!Number.isSafeInteger(body.max_output_bytes) || body.max_output_bytes < 1024 || body.max_output_bytes > MAX_COMMAND_OUTPUT_BYTES)) invalid();
  }
  if (body.op === 'input' && (!isId(body.input_id) || typeof body.data !== 'string' || Buffer.byteLength(body.data) > 16384
    || body.eof !== undefined && typeof body.eof !== 'boolean' || !body.data.length && body.eof !== true)) invalid();
  return Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'device'));
}

// Reconstruct the explicit call response only. Command payload/output never enters
// gateway logs or operation history, including malformed remote errors.
export function safeExecution(value, executionId) {
  if (!object(value) || value.execution_id !== executionId || !STATES.has(value.state)) return null;
  const stdout = value.stdout ?? (value.output_available === false ? '' : undefined);
  const stderr = value.stderr ?? (value.output_available === false ? '' : undefined);
  if (typeof stdout !== 'string' || typeof stderr !== 'string' || Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > MAX_COMMAND_OUTPUT_BYTES
    || value.output_available === false && (stdout || stderr)) return null;
  const result = { execution_id: executionId, state: value.state, stdout, stderr };
  if (value.stdin_mode !== undefined) {
    if (!['closed', 'pipe'].includes(value.stdin_mode) || !['open', 'closing', 'closed', 'error', 'unavailable'].includes(value.stdin_state)
      || !Number.isSafeInteger(value.input_bytes) || value.input_bytes < 0 || value.input_bytes > 1048576) return null;
    Object.assign(result, { stdin_mode: value.stdin_mode, stdin_state: value.stdin_state, input_bytes: value.input_bytes });
  }
  if (value.last_input !== undefined && value.last_input !== null) {
    const input = value.last_input;
    if (!object(input) || !isId(input.input_id) || !['claimed', 'not_sent', 'written', 'outcome_unknown'].includes(input.state)
      || !Number.isSafeInteger(input.bytes) || input.bytes < 0 || input.bytes > 16384 || typeof input.eof !== 'boolean') return null;
    result.last_input = { input_id: input.input_id, state: input.state, bytes: input.bytes, eof: input.eof };
  }
  for (const key of ['exit_code', 'pid']) {
    if (value[key] !== undefined && value[key] !== null && (!Number.isSafeInteger(value[key]) || key === 'pid' && value[key] < 1)) return null;
    if (value[key] !== undefined) result[key] = value[key];
  }
  if (value.signal !== undefined) {
    if (value.signal !== null && !/^SIG[A-Z0-9]{1,16}$/.test(value.signal)) return null;
    result.signal = value.signal;
  }
  for (const key of ['truncated', 'cleanup_completed', 'cancel_requested', 'output_truncated', 'output_available', 'history_compacted']) {
    if (value[key] !== undefined) { if (value[key] !== null && typeof value[key] !== 'boolean') return null; result[key] = value[key]; }
  }
  for (const key of ['started_at', 'finished_at']) {
    if (value[key] !== undefined) { if (value[key] !== null && (!text(value[key], 40) || !Number.isFinite(Date.parse(value[key])))) return null; result[key] = value[key]; }
  }
  if (value.output_bytes !== undefined) {
    if (!Number.isSafeInteger(value.output_bytes) || value.output_bytes < 0 || value.output_bytes > MAX_COMMAND_OUTPUT_BYTES) return null;
    result.output_bytes = value.output_bytes;
  }
  for (const key of ['stop_reason', 'error_code']) {
    if (value[key] !== undefined) {
      if (value[key] !== null && (typeof value[key] !== 'string' || !(ERROR_CODES.has(value[key]) || STATES.has(value[key]) || ['os_reboot', 'spawn_error', 'ENOENT', 'EACCES', 'EPERM', 'EMFILE', 'ENOMEM', 'EAGAIN', 'ENOTDIR', 'EISDIR', 'ENOEXEC', 'E2BIG', 'ETXTBSY'].includes(value[key])))) return null;
      result[key] = value[key];
    }
  }
  if (value.cleanup !== undefined) {
    if (!object(value.cleanup)) return null;
    result.cleanup = {};
    for (const key of ['direct_child_close_received', 'owned_process_group_absent', 'detached_descendants_not_proven', 'child_created', 'stdio_forced_closed', 'previous_process_lifetime_ended', 'external_effects_unproven']) {
      if (value.cleanup[key] === undefined) continue;
      if (value.cleanup[key] !== null && typeof value.cleanup[key] !== 'boolean') return null;
      result.cleanup[key] = value.cleanup[key];
    }
  }
  result.automatic_replay_allowed = false;
  return result;
}

export function createExecRequests({ resolveDevice, hub, now = Date.now }) {
  const pending = new Set();
  const commandSessions = new WeakMap();
  const failure = (device, code, status = 409, state = 'not_sent') => ({ device_id: device, status_code: status,
    body: { status: 'error', error: { code, message: state === 'not_sent' ? 'Command request refused before dispatch; do not replay an earlier request' : 'Command request did not complete; inspect the execution ID on this connection before any new start' }, dispatch_state: state, automatic_replay_allowed: false } });
  const ready = conn => conn && ['idle', 'running'].includes(conn.state) && conn.pause?.emergency_stop === false
    && conn.pause.reason === null && Number.isSafeInteger(conn.pause.generation) && conn.pause.generation >= 0 && text(conn.pause.epoch, 128, true);
  return async body => {
    const params = validateExecRequest(body), device = resolveDevice(body.device).device_id;
    const conn = hub.live(device);
    if (!conn) return failure(device, 'device_offline', 503);
    if (!conn.capabilities?.includes(COMMAND_EXEC_CAPABILITY)) return failure(device, 'capability_unavailable', 426);
    if ((params.op === 'input' || params.stdin_mode === 'pipe') && !conn.capabilities.includes(COMMAND_INPUT_CAPABILITY)) return failure(device, 'capability_unavailable', 426);
    if (!ready(conn)) return failure(device, 'client_not_ready');
    const key = `${device}:${params.execution_id}`;
    if (pending.has(key)) return failure(device, 'exec_request_busy', 429);
    // The Desktop binds a command's owner to principal + session_id.
    // A GUI idle rotation must neither invalidate that owner nor be extended
    // by polling command status. Each authenticated live connection owns a
    // distinct command session and a separate rolling start budget.
    let session = commandSessions.get(conn);
    if (!session) {
      session = { id: crypto.randomUUID(), starts: [] };
      commandSessions.set(conn, session);
    }
    if (params.op === 'start') {
      const at = now();
      session.starts = session.starts.filter(t => at - t < 60_000);
      if (session.starts.length >= (hub.cfg?.actionsPerMinute ?? 60)) return failure(device, 'rate_limited', 429);
      session.starts.push(at);
    }
    const pause = JSON.stringify(conn.pause), revision = JSON.stringify(conn.authorization ?? null);
    pending.add(key);
    try {
      const callId = crypto.randomUUID();
      const response = await hub.dispatch(device, { ...params, call_id: callId, session_id: session.id,
        principal: { authenticated: true, kind: 'local_agent' } }, 'exec.request');
      if (response.error) return failure(device, ['device_timeout', 'device_offline', 'capability_unavailable'].includes(response.error) ? response.error : 'exec_transport_failed', response.error === 'device_timeout' ? 504 : 503, response.dispatch_state === 'not_sent' ? 'not_sent' : 'unknown');
      if (hub.live(device) !== conn || !ready(conn) || JSON.stringify(conn.pause) !== pause
        || JSON.stringify(conn.authorization ?? null) !== revision) return failure(device, 'exec_scope_changed', 409, 'unknown');
      const result = response.result;
      if (!object(result) || result.status !== 'ok') {
        const code = ERROR_CODES.has(result?.error?.code) ? result.error.code : 'exec_refused';
        const explicit = result?.dispatch_state;
        const documentedStatus = REFUSAL_STATUS.get(code);
        const state = explicit === 'not_sent' || explicit === undefined && documentedStatus ? 'not_sent' : 'unknown';
        return failure(device, code, documentedStatus ?? 403, state);
      }
      const execution = safeExecution(result.execution, params.execution_id);
      if (!execution) return failure(device, 'invalid_exec_result', 502, 'unknown');
      return { device_id: device, status_code: 200, body: { status: 'ok', call_id: callId, session_id: session.id, execution, automatic_replay_allowed: false } };
    } finally { pending.delete(key); }
  };
}
