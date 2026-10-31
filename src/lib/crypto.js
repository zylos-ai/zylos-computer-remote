// Device key + signature handling, byte-compatible with cws-connect
// (internal/app/connection_device.go): public keys are base64 of a DER
// SubjectPublicKeyInfo or a raw 65-byte uncompressed P-256 point; signatures
// are base64 ES256 (SHA-256) as DER/ASN.1 or raw 64-byte r||s. Base64 may be
// std or url alphabet, padded or not.

import crypto from 'node:crypto';

// DER prefix of a P-256 SubjectPublicKeyInfo; append the 65-byte point.
const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

export function decodeFlexibleBase64(s) {
  if (typeof s !== 'string') return null;
  const t = s.trim();
  if (!t || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) return null;
  return Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/** Returns the canonical 65-byte uncompressed point, or null if invalid. */
export function parseDevicePublicKey(b64) {
  const raw = decodeFlexibleBase64(b64);
  if (!raw || raw.length === 0) return null;
  try {
    const der = raw.length === 65 && raw[0] === 0x04 ? Buffer.concat([P256_SPKI_PREFIX, raw]) : raw;
    const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec') return null;
    const jwk = key.export({ format: 'jwk' });
    if (jwk.crv !== 'P-256') return null;
    return Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  } catch {
    return null;
  }
}

export function publicKeyFromPoint(point) {
  return crypto.createPublicKey({ key: Buffer.concat([P256_SPKI_PREFIX, point]), format: 'der', type: 'spki' });
}

export function keyFingerprint(point) {
  return 'sha256:' + crypto.createHash('sha256').update(point).digest('hex').slice(0, 32);
}

/** Verifies an ES256 signature (DER or raw r||s) over msg. Never throws. */
export function verifyDeviceSignature(point, msg, sigB64) {
  try {
    const sig = decodeFlexibleBase64(sigB64);
    if (!sig) return false;
    const key = publicKeyFromPoint(point);
    const dsaEncoding = sig.length === 64 ? 'ieee-p1363' : 'der';
    return crypto.verify('sha256', Buffer.from(msg, 'utf8'), { key, dsaEncoding }, sig);
  } catch {
    return false;
  }
}

export const authMessage = (nonce, deviceId, ts) => `${nonce}|${deviceId}|${ts}`;
export const unpairMessage = (deviceId, ts) => `${deviceId}|${ts}`;

// Pairing codes: 8 chars from a 32-symbol alphabet (no 0/O/1/I); 256 % 32 == 0
// so the byte->symbol mapping is unbiased. Only the SHA-256 is kept.
const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_LEN = 8;

export function newPairingCode() {
  const buf = crypto.randomBytes(PAIRING_CODE_LEN);
  let out = '';
  for (const b of buf) out += PAIRING_ALPHABET[b % PAIRING_ALPHABET.length];
  return out;
}

export function normalizePairingCode(code) {
  return String(code ?? '').toUpperCase().replace(/[ -]/g, '');
}

export function hashPairingCode(code) {
  return crypto.createHash('sha256').update(normalizePairingCode(code)).digest('hex');
}
