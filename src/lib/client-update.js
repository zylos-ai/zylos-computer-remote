// Client update hint + forced-upgrade policy for the Coco Computer Use Mac client.
//
// Configured by env (see config.js); disabled by default (kill switch). When
// enabled, auth_ok carries an `update` object and devices whose client_version
// is below minVersion stay connected (to receive the hint) but have their
// action/execute requests refused with error code `client_outdated`.
//
// Wire contract (auth_ok.update, present ONLY when enabled):
//   { latest, min_version, url, notes, outdated: bool, required: bool }
// `url` is the feed base; the client appends `/mac/{arch}/latest-mac.yml`.

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(v) {
  const m = typeof v === 'string' ? SEMVER.exec(v.trim()) : null;
  if (!m) return null;
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] };
}

// Returns -1/0/1, or null when either side is not valid semver.
export function compareSemver(a, b) {
  const x = parseSemver(a), y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : (x.pre.length ? -1 : 1);
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

function lt(a, b) { return compareSemver(a, b) === -1; }

// { outdated, required } for a client version; unknown/invalid version => not outdated.
export function versionStatus(cu, clientVersion) {
  if (!cu || !cu.enabled) return { outdated: false, required: false, known: true };
  const known = parseSemver(clientVersion) !== null;
  if (!known) return { outdated: false, required: false, known: false };
  const required = !!cu.minVersion && lt(clientVersion, cu.minVersion);
  const outdated = required || (!!cu.latestVersion && lt(clientVersion, cu.latestVersion));
  return { outdated, required, known: true };
}

// auth_ok.update payload, or null when disabled (field must then be omitted).
export function updateHint(cu, clientVersion) {
  if (!cu || !cu.enabled) return null;
  const s = versionStatus(cu, clientVersion);
  return {
    latest: cu.latestVersion || null,
    min_version: cu.minVersion || null,
    url: cu.updateBaseUrl || null,
    notes: cu.notes || '',
    outdated: s.outdated,
    required: s.required,
  };
}

export function outdatedRefusal(deviceId, cu, clientVersion) {
  return { device_id: deviceId, status_code: 426, body: { status: 'error', executed: 0,
    error: { code: 'client_outdated', message: `The Coco Computer Use client ${clientVersion} is below the minimum supported version ${cu.minVersion}; update the client (menu bar -> Check for Updates) before sending actions.`,
      min_version: cu.minVersion, client_version: clientVersion, latest: cu.latestVersion || null },
    delivery_state: 'not_sent', retry_input: false, automatic_replay_allowed: false } };
}
