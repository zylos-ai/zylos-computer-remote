import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_BYTES = 100 * 1024 * 1024;
const MAX_CHUNK = 64 * 1024;
const error = (code, message) => Object.assign(new Error(message), { code });
const sameFile = (a, b) => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => a[key] === b[key]);

/** Explicit upload through a locally granted WRITE root. Never overwrite or retry. */
export async function pushFile({ request, rootId, relativePath, source, onProgress = () => {} }) {
  if (typeof source !== 'string' || !source) throw error('source_required', 'files push requires a local source file');
  if (typeof relativePath !== 'string' || !relativePath || relativePath.length > 4096 || relativePath.includes('\0') || relativePath.includes('\\') || relativePath.startsWith('/') || relativePath.split('/').some(p => !p || p === '.' || p === '..')) throw error('invalid_destination', 'files push requires a relative destination inside an authorized WRITE root');
  const filename = path.resolve(source);
  const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let upload;
  try {
    const initial = await handle.stat();
    if (!initial.isFile() || initial.size > MAX_BYTES) throw error('invalid_file_source', 'Source must be a regular file of at most 100 MiB');
    const digest = crypto.createHash('sha256');
    const buffer = Buffer.alloc(MAX_CHUNK);
    let offset = 0;
    while (offset < initial.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, initial.size - offset), offset);
      if (!bytesRead) throw error('file_source_changed', 'Source changed while hashing');
      digest.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
    }
    const sha256 = digest.digest('hex');
    if (!sameFile(initial, await handle.stat())) throw error('file_source_changed', 'Source changed while hashing');
    upload = await request({ op: 'upload_begin', root_id: rootId, relative_path: relativePath, size: initial.size, sha256 });
    if (upload?.status !== 'ok' || !/^[A-Za-z0-9_-]{1,128}$/.test(upload.upload_id || '') || !Number.isInteger(upload.chunk_bytes) || upload.chunk_bytes < 1 || upload.chunk_bytes > MAX_CHUNK) throw error('invalid_file_upload', 'Invalid upload metadata');
    const sentDigest = crypto.createHash('sha256'); offset = 0;
    while (offset < initial.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(upload.chunk_bytes, initial.size - offset), offset);
      if (!bytesRead) throw error('file_source_changed', 'Source changed during upload');
      const bytes = buffer.subarray(0, bytesRead);
      const ack = await request({ op: 'upload_chunk', root_id: rootId, upload_id: upload.upload_id, offset, data_base64: bytes.toString('base64') });
      if (ack?.status !== 'ok' || ack.upload_id !== upload.upload_id || ack.offset !== offset || ack.bytes !== bytesRead) throw error('invalid_file_chunk', 'Upload acknowledgement is invalid; do not replay');
      sentDigest.update(bytes); offset += bytesRead;
      onProgress({ sent: offset, size: initial.size });
    }
    if (!sameFile(initial, await handle.stat()) || sentDigest.digest('hex') !== sha256) throw error('file_source_changed', 'Source changed during upload; commit refused');
    const result = await request({ op: 'upload_commit', root_id: rootId, upload_id: upload.upload_id });
    if (result?.status !== 'ok' || result.upload_id !== upload.upload_id || result.size !== initial.size || result.sha256 !== sha256 || result.committed !== true) throw error('file_commit_uncertain', 'Commit was not confirmed; inspect destination read-only, do not replay');
    upload = null;
    return { ok: true, file: { root_id: rootId, relative_path: relativePath, size: initial.size, sha256 }, integrity_verified: true, overwrite: false };
  } finally {
    await handle.close().catch(() => {});
    if (upload && /^[A-Za-z0-9_-]{1,128}$/.test(upload.upload_id || '')) await request({ op: 'upload_abort', root_id: rootId, upload_id: upload.upload_id }).catch(() => {});
  }
}
