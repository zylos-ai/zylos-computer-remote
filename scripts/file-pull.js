import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_BYTES = 100 * 1024 * 1024;
const MAX_CHUNK = 64 * 1024;
function error(code, message) { return Object.assign(new Error(message), { code }); }
function chunkBytes(chunk, source, offset) {
  if (!chunk || chunk.status !== 'ok' || chunk.source_id !== source.source_id || chunk.offset !== offset || !Number.isSafeInteger(chunk.bytes) || chunk.bytes < 0 || chunk.bytes > source.chunk_bytes || typeof chunk.data_base64 !== 'string' || chunk.data_base64.length > 4 * Math.ceil(MAX_CHUNK / 3) || typeof chunk.eof !== 'boolean') throw error('invalid_file_chunk', 'Invalid file chunk metadata');
  const bytes = Buffer.from(chunk.data_base64, 'base64');
  if (bytes.length !== chunk.bytes || bytes.toString('base64') !== chunk.data_base64 || offset + bytes.length > source.size || chunk.eof !== (offset + bytes.length === source.size) || (!chunk.eof && bytes.length === 0)) throw error('invalid_file_chunk', 'Invalid file chunk data');
  return bytes;
}

/** Pull through the authenticated client; file bytes never go to stdout. */
export async function pullFile({ request, rootId, relativePath, output, onProgress = () => {} }) {
  if (typeof output !== 'string' || !output) throw error('output_required', 'files pull requires --output PATH');
  const destination = path.resolve(output);
  try { await fs.lstat(destination); throw error('destination_exists', 'Destination already exists; files are never overwritten'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const source = await request({ op: 'stat', root_id: rootId, relative_path: relativePath });
  if (source?.status !== 'ok' || !/^[A-Za-z0-9_-]{1,128}$/.test(source.source_id || '') || !Number.isSafeInteger(source.size) || source.size < 0 || source.size > MAX_BYTES || !/^[a-f0-9]{64}$/.test(source.sha256 || '') || !Number.isInteger(source.chunk_bytes) || source.chunk_bytes < 1 || source.chunk_bytes > MAX_CHUNK) throw error('invalid_file_source', 'Invalid file source metadata');
  const partial = path.join(path.dirname(destination), `.computer-remote-${crypto.randomUUID()}.partial`);
  let handle; let created = false; let published = false; let offset = 0;
  try {
    handle = await fs.open(partial, 'wx', 0o600); created = true;
    const digest = crypto.createHash('sha256');
    while (offset < source.size) {
      const chunk = await request({ op: 'read', root_id: rootId, source_id: source.source_id, offset });
      const bytes = chunkBytes(chunk, source, offset);
      let written = 0;
      while (written < bytes.length) {
        const result = await handle.write(bytes, written, bytes.length - written, offset + written);
        if (result.bytesWritten <= 0) throw error('file_write_failed', 'Local file write made no progress');
        written += result.bytesWritten;
      }
      digest.update(bytes); offset += bytes.length;
      onProgress({ received: offset, size: source.size });
    }
    const actual = digest.digest('hex');
    if (actual !== source.sha256) throw error('file_hash_mismatch', 'Transferred file failed SHA-256 verification');
    await handle.sync(); await handle.close(); handle = null;
    // Same-directory hard link is atomic and fails if another writer created
    // the destination; unlike rename(), it can never overwrite an existing file.
    await fs.link(partial, destination); published = true;
    return { ok: true, file: { path: destination, name: source.name, size: offset, sha256: actual }, integrity_verified: true };
  } finally {
    await handle?.close().catch(() => {});
    if (created) await fs.unlink(partial).catch(() => {});
    await request({ op: 'close', root_id: rootId, source_id: source.source_id }).catch(() => {});
    // A complete published file is retained even if final source cleanup fails.
    void published;
  }
}
