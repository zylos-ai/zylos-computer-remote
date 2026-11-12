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

## User-initiated client updates

Disabled by default. Version metadata never blocks actions, file access, or resume. A local client
update click interrupts its task and closes admission as a client lifecycle operation.
Existing authorization, Stop/Pause and capability gates remain in effect.

| Environment variable | Meaning |
|---|---|
| `COMPUTER_REMOTE_CLIENT_UPDATE_ENABLED` | `1`/`true` enables metadata in `auth_ok`. |
| `COMPUTER_REMOTE_CLIENT_LATEST_VERSION` | Latest client version (semver). |
| `COMPUTER_REMOTE_CLIENT_MIN_VERSION` | Recommended minimum (informational only). |
| `COMPUTER_REMOTE_CLIENT_UPDATE_BASE_URL` | Generic update feed base; HTTPS except exact HTTP loopback for tests. |
| `COMPUTER_REMOTE_CLIENT_DOWNLOAD_URL` | Optional separate HTTPS manual download page. |
| `COMPUTER_REMOTE_CLIENT_UPDATE_NOTES` | Short release notes. |

Example `auth_ok` field:

```json
"update": { "mode": "user_initiated", "feed_url": "https://example.com/updates", "latest": "0.1.4", "min_version": "0.1.3",
            "url": "https://example.com/releases", "notes": "...",
            "outdated": true, "below_minimum": false, "known": true }
```

`outdated` means below latest or recommended minimum. `below_minimum` is only
an advisory flag; there is no `client_outdated` refusal. Semver numeric
identifiers compare without floating-point precision loss. Unknown client
versions or invalid comparison targets cannot imply “latest”; `known` is false
unless the configured latest target can be compared. A minimum-only comparison
does not establish knowledge of the latest version. Missing/unparseable versions
are logged and do not block operations.

`feed_url` is a generic update base, containing `mac/{arm64|x64}/latest-mac.yml`
and exact signed archives. A local **Download and Update** click interrupts the
current task, verifies native cleanup, downloads, prepares native installation
and restarts the app. No startup/background download, idle-triggered update or
version-based gateway refusal is introduced. Pause/Stop survive restart.

`url` is only an optional separate manual page; it is never interpreted as a
feed. The explicit `mode: "user_initiated"` differentiates this contract from
old auto-update hints. No production release/feed is created by this PR.
Metadata reflects the last authentication, and empty/invalid data is shown as
unknown. Feed/page URLs reject credentials, query, fragment and direct archive
or YAML/JSON file URLs. Only feed URLs permit exact HTTP loopback for tests.

`GET /v1/devices` reports the live version, including an explicitly empty
version on reconnect; only offline devices use the stored version. When enabled,
`outdated` and `update_recommended` are advisory fields.

## Client capability note

Under the default `background_preferred` policy the gateway requires the client
capability `background_preferred_policy_v1`. Clients that do not declare it get
HTTP 426 `capability_unavailable` even for a plain screenshot or app list; only an
explicit `interaction_policy: "foreground_allowed"` (CLI `act ... --allow-foreground`)
reaches them. Updating the client is the fix.
