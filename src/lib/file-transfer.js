import crypto from 'node:crypto';

export const FILE_CAPABILITY = 'file_transfer_v1';
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 64 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_SOURCES_PER_DEVICE = 8;
const SOURCE_TTL_MS = 5 * 60_000;
const allowed = new Set(['device', 'op', 'root_id', 'relative_path', 'source_id', 'offset', 'limit']);
function invalid(message) { throw Object.assign(new Error(message), { status: 400, code: 'invalid_file_request' }); }
export function validateFileRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !allowed.has(k))) invalid('Invalid file request fields');
  if (!['roots', 'list', 'stat', 'read', 'close'].includes(body.op)) invalid('Unsupported file operation');
  if (body.device !== undefined && (typeof body.device !== 'string' || body.device.length > 128)) invalid('Invalid device');
  if (body.op !== 'roots' && (typeof body.root_id !== 'string' || !ID.test(body.root_id))) invalid('A valid root_id is required');
  if (['list', 'stat'].includes(body.op)) {
    const p = body.relative_path ?? '';
    if (typeof p !== 'string' || p.length > 4096 || p.includes('\0') || p.includes('\\') || p.startsWith('/') || p.split('/').some(x => x === '..' || x === '.')) invalid('Use a relative path inside an authorized root');
    if (body.op === 'stat' && !p) invalid('stat requires a file path');
  }
  if (['read', 'close'].includes(body.op) && (typeof body.source_id !== 'string' || !ID.test(body.source_id))) invalid('A valid source_id is required');
  if (body.op === 'read' && (!Number.isSafeInteger(body.offset) || body.offset < 0 || body.offset > MAX_FILE_BYTES)) invalid('Invalid read offset');
  if (body.limit !== undefined && (!Number.isInteger(body.limit) || body.limit < 1 || body.limit > 200)) invalid('limit must be 1..200');
  return Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'device'));
}

export function createFileRequests({ resolveDevice, hub, now = Date.now }) {
  const sources = new Map();
  const opening = new Map();
  const failure = (device, code, message, statusCode = 409) => ({ device_id: device, status_code: statusCode, body: { status: 'error', error: { code, message } } });
  return async body => {
    const params = validateFileRequest(body);
    const device = resolveDevice(body.device).device_id;
    const conn = hub.live(device);
    if (!conn) return failure(device, 'device_offline', 'The client is offline', 503);
    if (!conn.capabilities.includes(FILE_CAPABILITY)) return failure(device, 'capability_unavailable', 'The client does not support file transfer', 426);
    if (conn.state !== 'idle' || !conn.pause || conn.pause.emergency_stop !== false || conn.pause.reason !== null) return failure(device, 'client_not_ready', 'The client must be idle and unpaused');
    const stamp = now();
    for (const [key, source] of sources) if (stamp - source.lastUsed > SOURCE_TTL_MS || hub.live(source.device) !== source.conn) sources.delete(key);
    const session = hub.session(device, 0, stamp).id;
    const key = `${device}:${params.source_id || ''}`;
    const source = sources.get(key);
    if (params.op === 'read' || params.op === 'close') {
      if (!source || source.conn !== conn || source.session !== session || source.root !== params.root_id) return failure(device, 'file_source_expired', 'File source is not bound to this device, root and live session');
      if (source.busy) return failure(device, 'file_source_busy', 'A file source request is already active');
      if (params.op === 'read' && params.offset !== source.offset) return failure(device, 'file_offset_mismatch', 'Reads must use the next sequential offset');
      source.busy = true;
    }
    if (params.op === 'stat' && [...sources.values()].filter(x => x.device === device).length + (opening.get(device) || 0) >= MAX_SOURCES_PER_DEVICE) return failure(device, 'file_limit', 'Too many open file sources');
    if (params.op === 'stat') opening.set(device, (opening.get(device) || 0) + 1);
    const pause = JSON.stringify(conn.pause ?? null);
    try {
      const response = await hub.dispatch(device, { call_id: crypto.randomUUID(), session_id: session, ...params }, 'file.request');
      if (response.error) return failure(device, response.error, 'File request did not complete; no automatic retry', response.error === 'device_timeout' ? 504 : 503);
      if (hub.live(device) !== conn || conn.state !== 'idle' || JSON.stringify(conn.pause ?? null) !== pause || (hub.sessions && hub.sessions.get(device)?.id !== session)) return failure(device, 'file_connection_changed', 'Client connection or pause state changed');
      const result = response.result;
      if (!result || typeof result !== 'object' || result.status !== 'ok') return { device_id: device, status_code: 403, body: result && typeof result === 'object' ? result : { status: 'error', error: { code: 'invalid_file_result', message: 'Invalid file response' } } };
      if (params.op === 'stat') {
        if (!ID.test(result.source_id || '') || !Number.isSafeInteger(result.size) || result.size < 0 || result.size > MAX_FILE_BYTES || !/^[a-f0-9]{64}$/.test(result.sha256 || '') || !Number.isSafeInteger(result.chunk_bytes) || result.chunk_bytes < 1 || result.chunk_bytes > MAX_CHUNK_BYTES) return failure(device, 'invalid_file_result', 'Invalid file source metadata', 502);
        const newKey = `${device}:${result.source_id}`;
        if (sources.has(newKey)) return failure(device, 'invalid_file_result', 'Duplicate file source identifier', 502);
        sources.set(newKey, { device, conn, session, root: params.root_id, offset: 0, size: result.size, lastUsed: stamp, busy: false });
      } else if (params.op === 'read') {
        if (result.source_id !== params.source_id || result.offset !== source.offset || !Number.isSafeInteger(result.bytes) || result.bytes < 0 || result.bytes > MAX_CHUNK_BYTES || source.offset + result.bytes > source.size || typeof result.data_base64 !== 'string' || result.data_base64.length > 4 * Math.ceil(MAX_CHUNK_BYTES / 3) || typeof result.eof !== 'boolean' || result.eof !== (source.offset + result.bytes === source.size) || (!result.eof && result.bytes === 0)) {
          sources.delete(key);
          return failure(device, 'invalid_file_result', 'Invalid sequential file chunk', 502);
        }
        source.offset += result.bytes; source.lastUsed = stamp;
      } else if (params.op === 'close') sources.delete(key);
      return { device_id: device, status_code: 200, body: result };
    } finally {
      if (source) source.busy = false;
      if (params.op === 'stat') { const count = (opening.get(device) || 1) - 1; if (count) opening.set(device, count); else opening.delete(device); }
    }
  };
}
