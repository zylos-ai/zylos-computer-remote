# zylos-computer-remote

Direct device gateway for the **Coco Computer Use** macOS menu-bar client
(`coco-computer-use-mac`). The Mac sends device traffic directly to this Zylos host, and the local agent drives it with
`zylos component exec computer-remote -- computer-remote …` (screenshot / click / type / keys / apps).
Use this entry point in Host and Sandbox modes. On older Host-only Core versions
without component exec, run `node scripts/computer.js …` from the component directory.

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

The service and CLI use `$ZYLOS_DIR/components/computer-remote/` for pairing
state and credentials (default root `~/zylos`). Core mounts that same directory
in Sandbox mode. Screenshots go to `workspace/share/computer-remote/screenshots/`
under the host root with mode 0600. The next capture prunes shots older than
30 minutes. Use the path returned by the CLI.
Pairing codes are in memory only (SHA-256), one-shot, 10 min TTL; bad codes
are limited to 10 per client IP and 50 overall per 10 min.


Account-aware clients report optional `macos_user`, `macos_uid`,
`is_console_user`, `console_user`, `console_uid`, and
`account_session_checked_at` on pair/auth/status. The agent's device list includes
these nullable fields to distinguish multiple macOS login accounts on one Mac.
Only static client identity is persisted; current console state expires after
30 seconds and is always unknown offline. Missing legacy fields remain unknown.
This metadata is not GUI permission or proof that the screen is unlocked.
See `SKILL.md` for selection and session-switch guidance.

## Workspace device enrollment

The authenticated loopback Agent lane issues a five-minute ticket with
`POST /v1/workspace-enrollment` for a connection UUID, prepare request UUID,
device name, canonical base64 P-256 SPKI public key, and optional `org_id`
(Workspace organization UUID). Remote retains the organization for routing
subsequent device-unpair reports. An equivalent repeated
prepare returns the same live ticket. Tickets stay in memory. Expiry, discard,
or restart requires a new connection UUID for a pending grant. Remote retires
expired tickets and retains their records as fences against delayed prepares
for 24 hours. The Agent rechecks the current Workspace operation before
requesting a ticket.

The desktop redeems the ticket through `POST /device/v1/workspace-pair`. It signs the
following UTF-8 fields joined by LF, with no trailing LF: the constant
`openmax-desktop-enrollment-v1`, connection ID, request ID, ticket, and public key.
The signature is DER ECDSA P-256 with SHA-256, encoded as standard base64. Successful
redemption consumes the ticket and persists the device and its Workspace binding
together. If the redeem response is lost, the same signed request can read the
committed device ID at `POST /device/v1/workspace-pair/receipt` until ticket expiry.
This receipt cannot create another device. The desktop then uses the normal signed
WebSocket handshake.

The Agent reads enrollment status with `GET /v1/workspace-enrollment` and the
connection/request IDs. A paired device is online while it has an authenticated
socket. `GET /v1/workspace-enrollment/wait-online` accepts the same IDs and returns
the same status document. It waits on the authenticated WebSocket event for
up to 75 seconds and returns the current status on timeout.
`POST /v1/workspace-enrollment/discard` invalidates an exact pending prepare.
`POST /v1/workspace-enrollment/revoke` removes the bound device, closes its socket
and retains the revocation fence for 24 hours, even if prepare has yet to
arrive. Workspace enrollment rejects invalid tickets independently of other
grants. Manual pairing codes keep their separate failure limits.

A signed desktop `POST /device/v1/unpair` for a Workspace-bound device removes
the device and saves an unpair report in the same write. The authenticated
loopback Agent lane exposes it through these endpoints.

- `GET /v1/workspace-enrollment/unpair-reports` lists up to 50 reports, each
  with `connection_id`, `request_id`, `device_id` and `org_id` when known.
  If the response has `next_cursor`, pass it as `after_connection_id` for the
  next page.
- `POST /v1/workspace-enrollment/unpair-reports/ack` accepts the three IDs.
  It returns `acknowledged: true` on an exact match, or `false` when the report
  is already absent or the IDs differ.

Unacknowledged device reports are retained for seven days from local unpair.
On acknowledgment, any remaining portion of the ordinary 24-hour revocation
fence is retained. The Agent-lane `POST /v1/unpair` performs local device
removal. A Workspace-initiated revoke uses the enrollment revoke flow above
and its own acknowledgment.

## Usage and tests

Experimental Computer Use Brain (goal-level tasks with a safety gate and an evidence
ledger, `zylos component exec computer-remote -- computer-remote brain …`, `POST /v1/brain/tasks`): see `docs/brain.md`.

See `SKILL.md` for agent usage. Tests: `npm test` (JS simulated device +
cws-connect Go `cmd/fake-device`, built from `feat/computer-use-device-gateway`;
the Go test is skipped when Go or the repo is unavailable).

Version 0.1.5 adds `zylos component exec computer-remote -- computer-remote diagnostics --device DEVICE_ID` and
`GET /v1/diagnostics?device=DEVICE_ID` on the authenticated loopback agent lane.
It negotiates `updater_diagnostics_v1` and returns a cached, structured updater
snapshot rather than arbitrary client logs. Reading it triggers no update check,
download, installation or UI input. See `SKILL.md` for fields and admission rules.
Cached signature verification and inspection phases retain separate statuses and
bounded elapsed times, including explicit timeout events, without raw command output.
New clients persist bounded sanitized events across restarts and load recent
history into the cache once on launch. Queries report storage availability and
process timestamps without reading files or revealing the log path.

Normal CLI/API calls use `background_preferred`: exact-window background actions
first. After a read-only readiness miss or confirmed zero delivery, the agent may
briefly focus the target, bind/observe readiness, restore the prior foreground
when the user has not changed their choice, then freshly observe and plan a NEW
background step. Direct foreground completion remains available if that fails.
This preparation never auto-grants OS permissions or credentials and never replays
uncertain/partial input. Only `background_preferred` is accepted; removed `background_only` and
`foreground_allowed` values are rejected before dispatch. Preferred policy is capability-negotiated;
old clients are refused before dispatch. The gateway never retries uncertain
writes. See `SKILL.md` for target identity, foreground-resource yield, recovery,
incident reporting and actual-effect verification rules.

Gateway **0.1.6** and desktop **0.1.10** already supported
`updater_diagnostics_v1`. Gateway **0.1.7** adds optional manual Agent display names
for desktop **0.1.14**. Existing action contracts introduced in
0.1.3/0.1.7 retain their advertised capability requirements.
`background_preferred_policy_v1` is required for preferred calls; protocol support
is not a blanket claim of per-app effect acceptance. Gateway 0.1.2 updates `ws`
to a patched version for
[GHSA-58qx-3vcg-4xpx](https://github.com/advisories/GHSA-58qx-3vcg-4xpx).
OS privacy/Keychain grants stay owner-local, and user Pause/Stop is never
automatically resumed.

Issue #4 improvements add correlated client/gateway phase timings, explicit
capability-negotiated authorization waits and authorized no-overwrite file push.
`gateway_timing_ms.dispatch_roundtrip` includes client work and runtime waits,
not pure Mac execution; inclusive client phase timings are not additive.
See [file transfer](references/file-transfer.md) for the separate WRITE grant
and bounded chunk/commit contract, and `SKILL.md` for fast permission probes.

When validating coordinated changes in isolated worktrees, set
`COMPUTER_REMOTE_CONTRACT_PEERS` to a platform-path-delimited list of the intended
peer contract files. The shared-contract test enforces byte equality against
those files; without the override it retains the legacy workspace peer lookup.
This avoids treating an unrelated older checkout as the release's client source.

Authenticated operation memory is available through `zylos component exec computer-remote -- computer-remote history` and
`GET /v1/history`. It retains bounded private action-kind/receipt/timing metadata
per paired device, never raw input, clipboard, scene content or reusable handles.
History can guide the next method choice; every entry explicitly denies replay
and UI-effect verification. See `SKILL.md` for filters, retention, fail-safe
storage behavior and the mandatory fresh-observation step.

### Display name for manual pairing

Set `COMPUTER_REMOTE_AGENT_NAME` on the gateway to supply the Agent display
name. New manual pairings receive the optional name in the pairing response
and on authenticated reconnect. Workspace pairings and older registrations
with unrecorded pairing sources omit this field.

The environment setting has priority, including an explicitly empty value.
For PM2-managed installations, the optional UTF-8 file `manual-agent-name`
in the gateway data directory provides a restart- and upgrade-persistent
fallback. The name is trimmed and bounded to 120 characters. A missing, unreadable
or non-regular file leaves the optional name unset.

### App authorization outcome notifications

The authenticated Desktop client can send a correlated outcome after an app
authorization prompt. A gateway dedicated to a single origin runtime can
enable C4 notifications by configuring both `COMPUTER_REMOTE_C4_SINGLE_ORIGIN=true`
and `COMPUTER_REMOTE_C4_CONTROL_SCRIPT` as the absolute path to its trusted
readable, regular C4 control script. A missing or unreadable script disables
notification capability. Deployments that serve multiple origin runtimes must leave
this option disabled until routing can identify the original runtime.

The feature is disabled by default. It negotiates support per connection,
correlates outcomes to a matching grant request, expires pending watches,
and cancels stale watches when the connection, session, control generation
or authorization revision changes. The notification advises the agent to
verify that the original task is active and obtain fresh observation. It
cannot authorize or replay an action or clear a control barrier.

Use `zylos component exec computer-remote -- computer-remote authorization-events` to inspect availability and bounded
recent notification outcomes on the authenticated loopback agent lane.
