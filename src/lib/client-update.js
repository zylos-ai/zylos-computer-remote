// Reminder-only version metadata; never gates action, file, or resume requests.
const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export function parseSemver(v) {
  const m = typeof v === 'string' && v.length <= 256 ? SEMVER.exec(v.trim()) : null;
  if (!m) return null;
  const pre = m[4] ? m[4].split('.') : [];
  if (pre.some(p => /^\d+$/.test(p) && p.length > 1 && p[0] === '0')) return null;
  return { nums: m.slice(1, 4), pre };
}
// Compare decimal strings without floating-point conversion (including prereleases).
function numeric(a, b) { return a.length !== b.length ? (a.length < b.length ? -1 : 1) : a === b ? 0 : a < b ? -1 : 1; }
export function compareSemver(a, b) {
  const x = parseSemver(a), y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) { const c = numeric(x.nums[i], y.nums[i]); if (c) return c; }
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return numeric(p, q);
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}
export function versionStatus(cu, clientVersion) {
  if (!cu?.enabled) return { outdated: false, belowMinimum: false, known: false };
  const latest = compareSemver(clientVersion, cu.latestVersion);
  const minimum = compareSemver(clientVersion, cu.minVersion);
  return { outdated: latest === -1 || minimum === -1, belowMinimum: minimum === -1,
    known: latest !== null };
}
function manualUrl(value) {
  try {
    if (typeof value !== 'string' || value.length > 2048) return null;
    const u = new URL(value.trim());
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
    if (/\.(?:ya?ml|json|zip|dmg|pkg|exe|msi|appimage|deb|rpm|gz|xz)\/*$/i.test(decodeURIComponent(u.pathname))) return null;
    return u.href.replace(/\/+$/, '');
  } catch { return null; }
}
export function updateHint(cu, clientVersion) {
  if (!cu?.enabled) return null;
  const s = versionStatus(cu, clientVersion);
  return { mode: 'user_initiated', feed_url: feedBase(cu.updateBaseUrl), latest: parseSemver(cu.latestVersion) ? cu.latestVersion.trim().replace(/^v/, '') : null, min_version: cu.minVersion || null,
    url: manualUrl(cu.downloadUrl), notes: cu.notes || '',
    outdated: s.outdated, below_minimum: s.belowMinimum, known: s.known };
}

function feedBase(value) {
  try { if (typeof value !== 'string' || value.length > 2048) return null;
    const u = new URL(value.trim());
    if ((u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))) || u.username || u.password || u.search || u.hash) return null;
    if (/\.(?:ya?ml|json|zip|dmg|pkg)\/*$/i.test(decodeURIComponent(u.pathname))) return null;
    return u.href.replace(/\/+$/, '');
  } catch { return null; }
}
