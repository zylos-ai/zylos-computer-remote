// These are client-reported account observations, never authorization. Keep
// unknown distinct from false and never revive an offline console observation.
export const ACCOUNT_SESSION_CAPABILITY = 'account_session_v1';
export const ACCOUNT_SESSION_MAX_AGE_MS = 30_000;
const FUTURE_SKEW_MS = 5_000;

function shortUser(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 255
    && Buffer.byteLength(value) <= 255 && !/[\s\p{Cc}\p{Cf}/\\:]/u.test(value) ? value : null;
}

function uid(value) {
  return Number.isInteger(value) && value >= 0 && value < 0xffffffff ? value : null;
}

export function safeAccountIdentity(value) {
  return { macos_user: shortUser(value?.macos_user), macos_uid: uid(value?.macos_uid) };
}

export function safeAccountSession(value) {
  const identity = safeAccountIdentity(value);
  const console_user = shortUser(value?.console_user);
  const console_uid = uid(value?.console_uid);
  let account_session_checked_at = null;
  if (typeof value?.account_session_checked_at === 'string' && value.account_session_checked_at.length <= 32) {
    const time = Date.parse(value.account_session_checked_at);
    if (Number.isFinite(time) && new Date(time).toISOString() === value.account_session_checked_at) {
      account_session_checked_at = value.account_session_checked_at;
    }
  }
  const complete = identity.macos_user !== null && identity.macos_uid !== null
    && console_uid !== null && console_uid > 0 && account_session_checked_at !== null;
  const consistent = typeof value?.is_console_user === 'boolean'
    && value.is_console_user === (identity.macos_uid === console_uid)
    && (console_user === null || identity.macos_uid !== console_uid || identity.macos_user === console_user);
  return { ...identity, console_user, console_uid,
    is_console_user: complete && consistent ? value.is_console_user : null,
    account_session_checked_at };
}

export function accountDeviceView(stored, connection, now = Date.now()) {
  if (!connection) return { ...safeAccountIdentity(stored), console_user: null,
    console_uid: null, is_console_user: null, account_session_checked_at: null };
  const value = safeAccountSession(connection.accountSession);
  const time = Date.parse(value.account_session_checked_at);
  if (!Number.isFinite(time) || now - time > ACCOUNT_SESSION_MAX_AGE_MS || time - now > FUTURE_SKEW_MS) {
    return { ...value, console_user: null, console_uid: null, is_console_user: null,
      account_session_checked_at: null };
  }
  return value;
}
