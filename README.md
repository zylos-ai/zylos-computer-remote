# zylos-computer-remote

Direct device gateway for the **Coco Computer Use** macOS menu-bar client
(`coco-computer-use-mac`). The Mac connects straight to this Zylos host — no
cws-connect, no workspace — and the local agent drives it with
`scripts/computer.js` (screenshot / click / type / keys / apps).

```
Mac app ──WSS──> Cloudflare ─> Caddy /computer-remote/* (strip prefix)
                              ─> 127.0.0.1:3804 device lane  (/device/v1/pair|unpair|ws)
agent ─> scripts/computer.js ─> 127.0.0.1:3805 agent lane    (loopback + token only)
```

The device lane speaks the cws-connect device-gateway wire protocol unchanged
(see the client README "Wire protocol"): `POST /device/v1/pair`,
`POST /device/v1/unpair` (ES256 over `device_id|ts`), `GET /device/v1/ws` with
`hello → auth (ES256 over nonce|device_id|ts, DER or raw r||s) → auth_ok`,
`ping/pong`, `status`, `action.request/action.result`, `session.event`,
`session.end`; close codes 4000 replaced, 4001 unpaired, 4401 unauthorized,
4408 heartbeat timeout. Defaults: heartbeat 20 s, offline after 60 s, auth
timeout 15 s, call timeout 120 s, max batch 10, 60 actions/min per session,
session idle 10 min.

State is a JSON file (`~/zylos/components/computer-remote/devices.json`, 0600).
Pairing codes are in memory only (SHA-256), one-shot, 10 min TTL; bad codes
are limited to 10 per client IP and 50 overall per 10 min.

See `SKILL.md` for agent usage. Tests: `npm test` (JS simulated device +
cws-connect Go `cmd/fake-device`, built from `feat/computer-use-device-gateway`;
the Go test is skipped when Go or the repo is unavailable).

Normal CLI/API calls use `background_preferred`: exact-window background actions
first. After a read-only readiness miss or confirmed zero delivery, the agent may
briefly focus the target, bind/observe readiness, restore the prior foreground
when the user has not changed their choice, then freshly observe and plan a NEW
background step. Direct foreground completion remains available if that fails.
This preparation never auto-grants OS permissions or credentials and never replays
uncertain/partial input. Explicit `background_only`
retains strict no-activation admission. Preferred policy is capability-negotiated;
old clients are refused before dispatch. The gateway never retries uncertain
writes. See `SKILL.md` for target identity, foreground-resource yield, recovery,
incident reporting and actual-effect verification rules.

This gateway source patch is version **0.1.1**, paired with desktop **0.1.3**.
`background_preferred_policy_v1` is required for preferred calls; protocol support
is not a blanket claim of per-app effect acceptance. Gateway 0.1.1 can be shipped
as a compatibility source update with the desktop release; a separate GitHub
Release is not required. OS privacy/Keychain grants stay owner-local, and user
Pause/Stop is never automatically resumed.

## Client update hint / forced upgrade

Disabled by default (kill switch). Configured by environment variables, like
the rest of the runtime config (`src/lib/config.js`):

| Env var | Meaning |
|---|---|
| `COMPUTER_REMOTE_CLIENT_UPDATE_ENABLED` | `1`/`true` to enable. Anything else = off: `auth_ok` carries no `update` field and nothing is gated. |
| `COMPUTER_REMOTE_CLIENT_LATEST_VERSION` | Latest published Mac client version (semver), e.g. `0.1.4`. |
| `COMPUTER_REMOTE_CLIENT_MIN_VERSION` | Minimum supported version. Empty = no forced upgrade. |
| `COMPUTER_REMOTE_CLIENT_UPDATE_BASE_URL` | Update feed base URL, e.g. `https://<host>/computer-remote/updates` (trailing `/` stripped). |
| `COMPUTER_REMOTE_CLIENT_UPDATE_NOTES` | Short release notes string shown by the client. |

### Wire contract

When enabled, `auth_ok` gains:

```json
"update": { "latest": "0.1.4", "min_version": "0.1.3", "url": "https://<host>/computer-remote/updates",
            "notes": "...", "outdated": true, "required": false }
```

- `outdated` = `client_version < latest` or `required`; `required` = `client_version < min_version` (semver, pre-release aware).
- The client fetches `${url}/mac/{arch}/latest-mac.yml` (`arch` = `arm64` | `x64`, electron-updater generic feed layout).
- A missing / non-semver `client_version` is treated as **not outdated** (warning logged) and is
  therefore **not gated** by `min_version`. This is deliberate for now (policy undecided).
- Clients below `min_version` stay authenticated and online (so they receive the hint), but every
  agent execute request except `computer.capabilities`, and every `/v1/files` request, is refused before dispatch with HTTP 426:
  `{ "status": "error", "executed": 0, "error": { "code": "client_outdated", "min_version": "...", "client_version": "...", "latest": "..." }, "delivery_state": "not_sent" }`.
- `GET /v1/devices` (`computer.js devices`) shows the live `client_version` and, when enabled, `outdated` and `update_required`.

### Hosting the update files

Updates are static files served by Caddy under `/computer-remote/updates/`
(e.g. `~/zylos/http/public/computer-remote/updates/mac/arm64/latest-mac.yml` plus
the `.zip`/`.dmg` and blockmaps). This route must be matched **before** the
`/computer-remote/*` reverse proxy to the device lane. Example snippet (add by hand;
the component does not edit the Caddyfile):

```caddyfile
handle_path /computer-remote/updates/* {
    root * /home/<user>/zylos/http/public/computer-remote/updates
    header Cache-Control "no-cache"
    file_server
}
```

## Client capability note

Under the default `background_preferred` policy the gateway requires the client
capability `background_preferred_policy_v1`. Clients that do not declare it get
HTTP 426 `capability_unavailable` even for a plain screenshot or app list; only an
explicit `interaction_policy: "foreground_allowed"` (CLI `act ... --allow-foreground`)
reaches them. Updating the client is the fix.
