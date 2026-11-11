# zylos-computer-remote

Device gateway and local agent CLI for the **OpenMax Computer Use** macOS
menu-bar client. The Mac connects directly to this Zylos host; the agent uses
`scripts/computer.js` for exact-window observations/actions and authorized file
pulls. Component **v0.1.1** includes the file endpoint required by desktop
**v0.1.2**. Check the connected client's capabilities before using any feature.

```text
Mac app ──WSS──> reverse proxy /computer-remote/* (strip prefix)
                              ─> 127.0.0.1:3804 device lane
agent ─> scripts/computer.js ─> 127.0.0.1:3805 agent lane
                                      loopback + token only
```

Only the device lane is public. Never reverse-proxy the agent lane or expose
its token. ES256 pairing/authentication, one live connection per device, fresh
client readiness and capability negotiation protect dispatch. File replies and
action replies have separate correlation types.

## Install and update

Use the normal Zylos component workflow (`zylos add computer-remote` or
`zylos upgrade computer-remote --check --json`). Review the changes and follow
the component manager's confirmation step before installing. Version 0.1.1
publishes the runtime already deployed for the paired desktop feature. Its
lifecycle preserves paired-device data and the authenticated loopback lane.
Existing clients can continue their supported actions; file operations require
`file_transfer_v1` on the current connection.

## Agent usage

See [SKILL.md](SKILL.md) and
[window operations](references/window-operations.md) for exact-window input,
observations, receipts and supported compatibility operations. Coordinates
must come from a fresh observation. Stop on denied grants, Pause or Stop. Never
automatically replay uncertain input or auto-Resume a paused client.

For files, the owner first grants directories in the desktop client's local
settings. The agent can then list and pull inside those roots without a
per-file picker:

```bash
C=~/zylos/.claude/skills/computer-remote/scripts/computer.js
node "$C" devices
node "$C" files roots --device DEVICE_ID
node "$C" files list subdirectory --root ROOT_ID --device DEVICE_ID
node "$C" files pull subdirectory/report.pdf --root ROOT_ID --device DEVICE_ID --output /absolute/agent/path/report.pdf
```

The file API supports client-to-agent reads only. No roots are allowed by
default; app/screen grants do not grant file access. Files are limited to
100 MiB, read in sequential chunks up to 64 KiB, and verified by length and
SHA-256 before publication to a new local destination. Existing destinations
are never overwritten. Hidden/partial files, symbolic links, hard links and
non-regular files are not exportable. Pause, Stop, revoked permission, session
end and connection changes interrupt file access. Read
[file transfer](references/file-transfer.md) for the full contract.

## Protocol and configuration

The public lane accepts `POST /device/v1/pair`, `POST /device/v1/unpair` and
`GET /device/v1/ws`. WebSocket authentication uses
`hello → auth (ES256 over nonce|device_id|ts) → auth_ok`, followed by
`ping/pong`, `status`, `action.request/action.result`, `file.request/file.result`,
`session.event` and `session.end`. Close codes are 4000 replaced, 4001 unpaired,
4401 unauthorized and 4408 heartbeat timeout.

Defaults are heartbeat 20 s, offline after 60 s, auth timeout 15 s, call timeout
120 s, maximum 10 actions per batch, 60 actions/minute and a 10-minute idle
session. Environment overrides are documented in `src/lib/config.js`.
An optional trusted signed-Resume issuer requires explicit configuration; the
gateway does not create an issuer key or resume clients automatically.

Paired devices live in `~/zylos/components/computer-remote/devices.json` (0600).
The local agent token is private (0600); pairing codes are one-shot in-memory
credentials with a 10-minute TTL. Logs contain metadata, not screenshots,
typed text or transferred file payloads.

## Validation

Run `npm ci` and `npm test` with Node.js 22 or newer. Tests use temporary data,
ephemeral paired identities and simulated clients. Optional cross-repository
contract and Go fake-device checks skip when their fixtures are unavailable.
These tests do not establish live macOS grants, native UI effects or owner
acceptance; inspect the current client's capabilities and actual results.
