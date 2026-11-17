import crypto from 'node:crypto';
import { markFeedbackUncertain } from './effect-feedback.js';

export const FILE_CAPABILITY = 'file_transfer_v1';
export const FILE_WRITE_CAPABILITY = 'file_transfer_write_v1';
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 64 * 1024;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_SOURCES_PER_DEVICE = 8;
const MAX_UPLOADS_PER_DEVICE = 2;
const SOURCE_TTL_MS = 5 * 60_000;
const FIELDS = {
  roots: [], list: ['root_id', 'relative_path', 'limit'], stat: ['root_id', 'relative_path'],
  read: ['root_id', 'source_id', 'offset'], close: ['root_id', 'source_id'],
  upload_begin: ['root_id', 'relative_path', 'size', 'sha256'],
  upload_chunk: ['root_id', 'upload_id', 'offset', 'data_base64'],
  upload_commit: ['root_id', 'upload_id'], upload_abort: ['root_id', 'upload_id'],
};
export const isUploadOperation = op => typeof op === 'string' && Object.hasOwn(FIELDS, op) && op.startsWith('upload_');
function invalid(message) { throw Object.assign(new Error(message), { status: 400, code: 'invalid_file_request' }); }
export function decodeFileChunk(value) {
  if (typeof value !== 'string' || !value || value.length > 4 * Math.ceil(MAX_CHUNK_BYTES / 3)) invalid('Invalid file chunk size');
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length > MAX_CHUNK_BYTES || bytes.toString('base64') !== value) invalid('File chunks must be canonical base64 of 1..65536 bytes');
  return bytes;
}
export function validateFileRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(FIELDS, body.op)) invalid('Unsupported file operation');
  const allowed = new Set(['device', 'op', ...FIELDS[body.op]]);
  if (Object.keys(body).some(k => !allowed.has(k))) invalid('Invalid file request fields');
  if (body.device !== undefined && (typeof body.device !== 'string' || !body.device || body.device.length > 128)) invalid('Invalid device');
  if (body.op !== 'roots' && (typeof body.root_id !== 'string' || !ID.test(body.root_id))) invalid('A valid root_id is required');
  if (['list', 'stat', 'upload_begin'].includes(body.op)) {
    const p = body.relative_path ?? '';
    if (typeof p !== 'string' || p.length > 4096 || p.includes('\0') || p.includes('\\') || p.startsWith('/') || p.split('/').some(x => x === '..' || x === '.' || (!x && p !== ''))) invalid('Use a relative path inside an authorized root');
    if (body.op !== 'list' && !p) invalid('A file path is required');
  }
  if (['read', 'close'].includes(body.op) && (typeof body.source_id !== 'string' || !ID.test(body.source_id))) invalid('A valid source_id is required');
  if (['read', 'upload_chunk'].includes(body.op) && (!Number.isSafeInteger(body.offset) || body.offset < 0 || body.offset > MAX_FILE_BYTES)) invalid('Invalid file offset');
  if (body.limit !== undefined && (!Number.isInteger(body.limit) || body.limit < 1 || body.limit > 200)) invalid('limit must be 1..200');
  if (isUploadOperation(body.op) && body.op !== 'upload_begin' && (typeof body.upload_id !== 'string' || !ID.test(body.upload_id))) invalid('A valid upload_id is required');
  if (body.op === 'upload_begin' && (!Number.isSafeInteger(body.size) || body.size < 0 || body.size > MAX_FILE_BYTES || !HASH.test(body.sha256 || ''))) invalid('Invalid upload size or SHA-256');
  if (body.op === 'upload_chunk') decodeFileChunk(body.data_base64);
  return Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'device'));
}

export function createFileRequests({ resolveDevice, hub, now = Date.now }) {
  const sources = new Map(), uploads = new Map(), opening = new Map(), starting = new Map();
  const failure = (device, code, message, statusCode = 409) => ({ device_id: device, status_code: statusCode, body: { status: 'error', error: { code, message }, automatic_replay_allowed: false } });
  return async body => {
    const params = validateFileRequest(body);
    const device = resolveDevice(body.device).device_id;
    const conn = hub.live(device);
    const uploadOp = isUploadOperation(params.op);
    if (!conn) return failure(device, 'device_offline', 'The client is offline', 503);
    if (!conn.capabilities.includes(FILE_CAPABILITY) || (uploadOp && !conn.capabilities.includes(FILE_WRITE_CAPABILITY))) return failure(device, 'capability_unavailable', 'The client does not support the requested file transfer capability', 426);
    if (conn.state !== 'idle' || !conn.pause || conn.pause.emergency_stop !== false || conn.pause.reason !== null) return failure(device, 'client_not_ready', 'The client must be idle and unpaused');
    const stamp = now();
    for (const map of [sources, uploads]) for (const [key, source] of map) if (!source.busy && (stamp - source.lastUsed > SOURCE_TTL_MS || hub.live(source.device) !== source.conn)) map.delete(key);
    const session = hub.session(device, 0, stamp).id;
    const key = `${device}:${params.source_id || params.upload_id || ''}`;
    const source = sources.get(key), upload = uploads.get(key);
    if (params.op === 'read' || params.op === 'close') {
      if (!source || source.conn !== conn || source.session !== session || source.root !== params.root_id) return failure(device, 'file_source_expired', 'File source is not bound to this device, root and live session');
      if (source.busy) return failure(device, 'file_source_busy', 'A file source request is already active');
      if (params.op === 'read' && params.offset !== source.offset) return failure(device, 'file_offset_mismatch', 'Reads must use the next sequential offset');
      source.busy = true;
    }
    if (uploadOp && params.op !== 'upload_begin') {
      if (!upload || upload.conn !== conn || upload.session !== session || upload.root !== params.root_id) return failure(device, 'file_upload_expired', 'Upload is not bound to this device, root and live session');
      if (upload.busy) return failure(device, 'file_upload_busy', 'An upload request is already active');
      if (upload.uncertain && params.op !== 'upload_abort') return failure(device, 'file_upload_uncertain', 'Previous upload outcome is uncertain; do not replay, inspect destination read-only');
      if (params.op === 'upload_chunk' && (params.offset !== upload.offset || decodeFileChunk(params.data_base64).length > upload.chunkBytes || upload.offset + decodeFileChunk(params.data_base64).length > upload.size)) return failure(device, 'file_offset_mismatch', 'Upload chunks must use the next sequential offset within the declared size');
      if (params.op === 'upload_commit' && upload.offset !== upload.size) return failure(device, 'file_upload_incomplete', 'All declared bytes must be uploaded before commit');
      upload.busy = true;
    }
    const openCount = map => [...map.values()].filter(x => x.device === device).length;
    if (params.op === 'stat' && openCount(sources) + (opening.get(device) || 0) >= MAX_SOURCES_PER_DEVICE) return failure(device, 'file_limit', 'Too many open file sources');
    if (params.op === 'upload_begin' && openCount(uploads) + (starting.get(device) || 0) >= MAX_UPLOADS_PER_DEVICE) return failure(device, 'file_limit', 'Too many open file uploads');
    if (params.op === 'stat') opening.set(device, (opening.get(device) || 0) + 1);
    if (params.op === 'upload_begin') starting.set(device, (starting.get(device) || 0) + 1);
    const pause = JSON.stringify(conn.pause ?? null);
    let dispatched = false, confirmed = false;
    try {
      const callId = crypto.randomUUID();
      dispatched = true;
      const response = await hub.dispatch(device, { call_id: callId, session_id: session, ...params }, 'file.request');
      if (response.error) { if (response.dispatch_state === 'not_sent') dispatched = false; if (upload) upload.uncertain ||= response.dispatch_state !== 'not_sent'; return failure(device, response.error, 'File request did not complete; no automatic retry', response.error === 'device_timeout' ? 504 : 503); }
      if (hub.live(device) !== conn || conn.state !== 'idle' || JSON.stringify(conn.pause ?? null) !== pause || (hub.sessions && hub.sessions.get(device)?.id !== session)) { if (upload) upload.uncertain = true; return failure(device, 'file_connection_changed', 'Client connection or pause state changed'); }
      const result = response.result;
      if (!result || typeof result !== 'object' || result.status !== 'ok') { if (upload) upload.uncertain = true; return { device_id: device, status_code: 403, body: result && typeof result === 'object' ? result : { status: 'error', error: { code: 'invalid_file_result', message: 'Invalid file response' } } }; }
      if (params.op === 'stat') {
        if (!ID.test(result.source_id || '') || !Number.isSafeInteger(result.size) || result.size < 0 || result.size > MAX_FILE_BYTES || !HASH.test(result.sha256 || '') || !Number.isSafeInteger(result.chunk_bytes) || result.chunk_bytes < 1 || result.chunk_bytes > MAX_CHUNK_BYTES) return failure(device, 'invalid_file_result', 'Invalid file source metadata', 502);
        const newKey = `${device}:${result.source_id}`;
        if (sources.has(newKey)) return failure(device, 'invalid_file_result', 'Duplicate file source identifier', 502);
        sources.set(newKey, { device, conn, session, root: params.root_id, offset: 0, size: result.size, lastUsed: stamp, busy: false });
      } else if (params.op === 'read') {
        const bytes = typeof result.data_base64 === 'string' && result.data_base64.length <= 4 * Math.ceil(MAX_CHUNK_BYTES / 3) ? Buffer.from(result.data_base64, 'base64') : null;
        if (result.source_id !== params.source_id || result.offset !== source.offset || !Number.isSafeInteger(result.bytes) || result.bytes < 0 || result.bytes > MAX_CHUNK_BYTES || !bytes || bytes.length !== result.bytes || bytes.toString('base64') !== result.data_base64 || source.offset + result.bytes > source.size || typeof result.eof !== 'boolean' || result.eof !== (source.offset + result.bytes === source.size) || (!result.eof && result.bytes === 0)) {
          sources.delete(key); return failure(device, 'invalid_file_result', 'Invalid sequential file chunk', 502);
        }
        source.offset += result.bytes; source.lastUsed = stamp;
      } else if (params.op === 'close') sources.delete(key);
      else if (params.op === 'upload_begin') {
        if (!ID.test(result.upload_id || '') || !Number.isInteger(result.chunk_bytes) || result.chunk_bytes < 1 || result.chunk_bytes > MAX_CHUNK_BYTES || uploads.has(`${device}:${result.upload_id}`)) return failure(device, 'invalid_file_result', 'Invalid upload metadata', 502);
        uploads.set(`${device}:${result.upload_id}`, { device, conn, session, root: params.root_id, offset: 0, size: params.size, sha256: params.sha256, chunkBytes: result.chunk_bytes, lastUsed: stamp, busy: false, uncertain: false });
      } else if (params.op === 'upload_chunk') {
        const count = decodeFileChunk(params.data_base64).length;
        if (count > upload.chunkBytes || result.upload_id !== params.upload_id || result.offset !== params.offset || result.bytes !== count) { upload.uncertain = true; return failure(device, 'invalid_file_result', 'Invalid upload chunk acknowledgement; do not replay', 502); }
        upload.offset += count; upload.lastUsed = stamp;
      } else if (params.op === 'upload_commit') {
        if (result.upload_id !== params.upload_id || result.size !== upload.size || result.sha256 !== upload.sha256 || result.committed !== true) { upload.uncertain = true; return failure(device, 'invalid_file_result', 'Invalid upload commit acknowledgement; inspect destination read-only', 502); }
        uploads.delete(key);
      } else if (params.op === 'upload_abort') uploads.delete(key);
      confirmed = true;
      return { device_id: device, status_code: 200, body: { ...result, call_id: callId, session_id: session } };
    } finally {
      if (uploadOp && dispatched && !confirmed) markFeedbackUncertain(conn);
      if (source) source.busy = false;
      if (upload) upload.busy = false;
      for (const [op, counts] of [['stat', opening], ['upload_begin', starting]]) if (params.op === op) { const count = (counts.get(device) || 1) - 1; if (count) counts.set(device, count); else counts.delete(device); }
    }
  };
}
