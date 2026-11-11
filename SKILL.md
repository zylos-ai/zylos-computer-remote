---
name: computer-remote
version: 0.1.1
description: >-
  Drive the owner's Mac directly: take screenshots, click, double-click, drag,
  scroll, type text, press shortcuts, switch apps and list running apps through
  the paired Coco Computer Use menu-bar app. Use whenever a task happens in a
  desktop app on the owner's Mac (WeChat, Slack, Finder, Notes, Excel, Keynote,
  any native app or a browser window there), or the owner says "on my Mac /
  on my computer / look at my screen / 帮我在电脑上…". Also use to pair a new Mac
  (pair-code) or check whether it is online (devices). CLI: scripts/computer.js.
  Service: pm2 zylos-computer-remote.
type: capability
lifecycle:
  npm: true
  service:
    type: pm2
    name: zylos-computer-remote
    entry: src/index.js
  data_dir: ~/zylos/components/computer-remote
  hooks:
    post-install: hooks/post-install.js
    pre-upgrade: hooks/pre-upgrade.js
    post-upgrade: hooks/post-upgrade.js
  preserve:
    - devices.json
    - agent.token

# Only the device lane (:3804) is public. Caddy strips the prefix, so the lane
# sees /device/v1/{pair,unpair,ws} and refuses everything else itself. The
# agent lane (:3805) is loopback-only, refuses X-Forwarded-*/Forwarded and must
# never be routed publicly.
http_routes:
  - path: /computer-remote/*
    type: reverse_proxy
    target: 127.0.0.1:3804
    strip_prefix: /computer-remote

upgrade:
  repo: zylos-ai/zylos-computer-remote
  branch: main

dependencies: []
---

# Computer Remote — operate the owner's Mac

Use the paired OpenMax Computer Use menu-bar client through `scripts/computer.js`.

**Compatibility:** the routes below require the advertised window and file
capabilities. Desktop v0.1.2 includes the paired file-transfer implementation. Inspect `devices` and `capabilities`; an installed
version or successful dispatch does not establish live effect acceptance.
An offline device can report a stale client version and omits live pause/permission
fields. Do not infer that missing pause fields mean the device is unpaused.

```bash
C=~/zylos/.claude/skills/computer-remote/scripts/computer.js
node $C devices
node $C capabilities --device DEVICE_ID
node $C apps --device DEVICE_ID
node $C act '<json actions>' --device DEVICE_ID --no-screenshot
```

Use `--device` when selection is ambiguous. Output is JSON: exit 0 means the
request completed, exit 2 means a non-ok device result, exit 1 means usage or
transport failure. Inspect the result; success alone does not prove UI effect.

## Default: bind → observe → act → observe

Use exact-window operations for normal app work. Read
[window-operations](references/window-operations.md) for fields, coordinate
mapping, route behavior and explicit compatibility interfaces.

1. Bind with `get_window` using an app bundle ID. If several windows are returned,
   select the intended fresh PID/window ID explicitly. `get_app` is optional.
2. Call `observe_window` with the returned handle. Inspect its screenshot and AX
   data. Require `visual_actionable:true`, a non-null `observation_id`, and the
   matching capture frame before selecting coordinates.
3. Convert image pixels with that observation's `image_to_window`; pass window
   points to one `act_window`. Do not use desktop screenshot coordinates here.
4. Observe again and verify the task result before the next mutation. Each
   observation expires after 30 seconds, is superseded by a newer observation,
   and is consumed before native delivery, including refused/uncertain outcomes.
   Never replay a consumed action or manufacture fresh authority for old pixels.

The following are separate calls; replace placeholders only with values returned
by the preceding call. The example point `120,80` illustrates the JSON shape;
replace it with the point mapped from the fresh observation. These examples do
not launch or focus the target app.

```bash
node $C act '[{"type":"get_window","bundle_id":"com.apple.TextEdit"}]' --device DEVICE_ID --no-screenshot
node $C act '[{"type":"observe_window","handle":"RETURNED_HANDLE"}]' --device DEVICE_ID --no-screenshot
node $C act '[{"type":"act_window","handle":"RETURNED_HANDLE","observation_id":"FRESH_OBSERVATION_ID","action":{"type":"click","x":120,"y":80}}]' --device DEVICE_ID --no-screenshot
```

`--no-screenshot` suppresses the optional whole-desktop post-batch capture;
`observe_window` still returns its own exact-window observation screenshot.
Do not send a sequence of input actions on one observation. Use a fresh
observation for each `act_window`.

## Bound actions and routing

| `act_window.action.type` | Fields | Negotiated behavior |
|---|---|---|
| `click` | `x,y,button?` | Left tries eligible AXPress first; right tries advertised AXShowMenu on eligible controls. Only a read-only miss can select native input. Middle uses native input. |
| `double_click` | `x,y,button?` | Physical double-click semantics; do not substitute semantic open. |
| `open` | `x,y` | Explicit semantic intent; requires eligible advertised AXOpen. Refuse if unavailable; never guess a double-click. Requires `background_window_open`. |
| `move` | `x,y` | Targeted native pointer event; do not promise true hover or a moved hardware cursor. |
| `drag` | `x,y,to_x,to_y,button?` | Targeted native press/drag/release. |
| `scroll` | `x,y,delta_x?,delta_y?` | Targeted native wheel events; at least one delta must be nonzero. No general AX reveal/scroll adaptation is promised. |
| `press` | `key` | E.g. `enter` or `cmd+a`; guarded keyboard route, with supported menu equivalents using AX. |
| `type` | `text` | Insert into the proven focused text receiver: read-only AXSelectedText preparation first where eligible, otherwise native Unicode keys only before any mutation attempt. Terminal grids skip the AX insertion route. |
| `paste` | `text` | Explicit plain-text clipboard transaction. Never choose it as an automatic text-input fallback. |

The schema also names `focus_field`, but the normal candidate does not compile
or advertise its experimental capability. Do not call it unless a separately
authorized build explicitly advertises `background_window_focus_field`.

Popup/combo/menu-button controls, existing menu contents, dialogs and secure
fields are not made generally clickable by the AX-first route. If the runtime
refuses them, stop and report the unsupported intent. A screenshot coordinate
may be executed through AX; observing pixels does not force synthetic input.

## Receipts, refusal and user control

- Inspect `mechanism`, `transaction.route`, compatibility stage diagnostics and
  refusal/nonselection explanations when present. Do not invent a universal
  route-reason field or infer the route merely from the requested operation.
- Count AX attempts separately from `events_posted`. AXPress/AXOpen/AXShowMenu or
  AXSelectedText can mutate with **zero native events**. `executed:0` can also
  accompany a partial native delivery; it is a batch count, not proof of no input.
- Treat AX action errors, `delivery_uncertain`, partial delivery and unclassified
  cleanup failure as terminal. Never replay an uncertain action through native
  input, clipboard, foreground/HID or another API.
- Handle only an explicit `execution.continuation` with
  `disposition:"observe_then_replan"` and `task_continuation_allowed:true` as a
  normal user foreground change. Confirm the call is still `ok`, unpaused and
  not stopped. The old-owner restoration may remain false; it is not an OS grant
  loss. Observe the bound window afresh, verify the previous action's actual
  effect, then plan the next NEW step without asking the user to say “continue”.
  Do not resubmit the old batch suffix or replay the preceding action. Retain all
  normal identity, grant, Stop and target-conflict checks. Missing/negative hints
  retain terminal cleanup handling; a later Stop or failure overrides the hint.
- Preserve exact process/window identity, geometry, current app grants, Stop,
  keyboard receiver and foreground-window protections. Keep same-PID input
  serialized; separate windows of one app still share input resources.
- Stop on `paused`, emergency Stop, denied grants, policy blocks or takeover.
  Never auto-Resume, change OS privacy settings, operate Keychain authorization,
  type credentials, or bypass a protected-app refusal. Ask the owner to complete
  protected local authorization and wait for fresh readiness.
- Independent unrelated activity may be admitted by the runtime's ownership
  checks. Honor an actual conflict result; do not weaken guards to continue.

| Result | Response |
|---|---|
| `ok` | Verify actual UI effect with a fresh observation. |
| `needs_app_grant` | Tell the owner and wait; after approval bind/observe afresh. |
| `denied_by_user`, `blocked_by_policy` | Stop. Do not switch routes to evade the refusal. |
| `paused` | Stop; wait for the owner. |
| `stale_handle`, `stale_observation`, identity/geometry drift | Rebind or reobserve; replan from new content. Do not replay old coordinates. |
| `permission_missing` | Report the exact missing grant; owner completes OS authorization locally. |
| `device_offline` | Tell the owner once; do not poll in a loop. |
| `device_timeout` | Report the timeout. No automatic mutation retry; inspect once with a read-only operation if appropriate. |
| `rate_limited` | Wait and obtain fresh observations before further input. |

## Explicit compatibility interfaces

Foreground desktop actions, AX-only operations and legacy exact-target
`background_*` operations remain available for an explicitly chosen purpose.
They are not all automatically converted into the bound-window workflow.
Read [window-operations](references/window-operations.md#explicit-interfaces)
before using them. Never use these interfaces as silent escalation after a
bound route refuses or delivers an uncertain action.

## File transfer

When the owner asks for a file downloaded on the client host, check the current
`file_transfer_v1` capability and read [file-transfer](references/file-transfer.md).
The owner grants directories once in local client settings; the agent then uses
`files roots`, `files list` and `files pull` without asking them to select each
file. Screen/app grants do not grant file access. Stop on missing/revoked access,
Pause or transfer failure; do not bypass through direct filesystem access.

## Pairing and data safety

```bash
node $C pair-code --name "Owner Mac"
```

Send the one-shot pairing code only to the owner privately. Let the owner enter
the server URL and code in the local client and grant Screen Recording and
Accessibility. Verify current device readiness afterward. Treat screenshots as
private temporary content; do not forward unrelated app content or secrets.
Sending messages, submitting forms, deleting, paying or changing accounts still
requires the owner's specific instruction. Do not unpair without authorization.

## Service

Keep the existing component lifecycle and routes in the frontmatter. Only the
device lane is public; the agent lane is loopback-only and authenticated. Do not
print the agent token or change service exposure to make a request succeed.
