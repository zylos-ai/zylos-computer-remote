import crypto from 'node:crypto';
export function resumePrincipal(intent, { key, deviceId, now = Date.now() }) {
  const deny = (code) => { throw Object.assign(new Error(code), { status: 403, code }); };
  if (typeof key !== 'string' || key.length < 32) deny('resume_unavailable');
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) deny('invalid_resume_intent');
  const { signature, ...claims } = intent;
  const expected = crypto.createHmac('sha256', key).update(JSON.stringify(claims)).digest();
  if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) deny('invalid_resume_signature');
  const supplied = Buffer.from(signature, 'hex');
  if (!crypto.timingSafeEqual(expected, supplied)) deny('invalid_resume_signature');
  if (claims.kind !== 'resume' || claims.device_id !== deviceId ||
      typeof claims.user_id !== 'string' || !claims.user_id ||
      typeof claims.session_id !== 'string' || !claims.session_id ||
      typeof claims.pause_epoch !== 'string' || !claims.pause_epoch ||
      typeof claims.nonce !== 'string' || claims.nonce.length < 16 || claims.nonce.length > 128 ||
      !Number.isInteger(claims.pause_generation) || claims.pause_generation < 0) deny('invalid_resume_scope');
  if (!Number.isSafeInteger(claims.issued_at) || !Number.isSafeInteger(claims.expires_at) ||
      claims.issued_at > now || claims.expires_at <= now ||
      claims.expires_at <= claims.issued_at || claims.expires_at - claims.issued_at > 60000) deny('expired_resume_intent');
  return { authenticated: true, user_id: claims.user_id, session_id: claims.session_id };
}

