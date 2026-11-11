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
