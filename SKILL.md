---
name: computer-remote
version: 0.1.0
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

The owner's Mac runs the **Coco Computer Use** menu-bar app, paired directly to
this host (server URL `https://<host>/computer-remote`). You act through:

```bash
C=~/zylos/.claude/skills/computer-remote/scripts/computer.js
node $C devices                      # paired Macs: online, state, last_seen_at
node $C screenshot [--app BUNDLE]    # -> {"screenshot":{"path":...,"width":W,"height":H}}
node $C act '<json actions>' [--app BUNDLE] [--no-screenshot] [--hint "short task"]
node $C apps                         # running apps + granted flag (bundle ids)
node $C pair-code                    # one-shot 8-char code, 10 min TTL
node $C unpair <device_id>
```

`--device <id>` is needed only when several Macs are paired and more than one is online.
Output is JSON. Exit 0 = ok, 2 = the Mac answered with a non-ok status (read
`status` + `agent_instruction`), 1 = usage error or service unreachable.
Each call waits at most 120 s.

## The loop: screenshot → act → screenshot

1. `screenshot` and **look at the image** (Read the `screenshot.path` file).
2. Decide 1–10 actions from what you actually see. Prefer small batches
   (one click, or click+type+enter) so you can check the result.
3. `act` — by default it returns a fresh screenshot taken after the batch;
   Read it before the next step. Never chain actions on a screen you have not seen.
4. Repeat until done, then verify the end state on a final screenshot.

## Actions (≤10 per call)

Wire names or Claude computer-tool names both work:

| action | fields |
|---|---|
| `screenshot` | — |
| `click` / `left_click` / `right_click` / `middle_click` | `x,y` or `coordinate:[x,y]`, `button` |
| `double_click` | `x,y` |
| `move` / `mouse_move` | `x,y` |
| `drag` | `path:[{x,y},{x,y},…]`  (or `left_click_drag` + `start_coordinate` + `coordinate`) |
| `scroll` | `x,y` + `scroll_direction: up|down|left|right`, `scroll_amount` (notches) — or `scroll_x/scroll_y` |
| `keypress` / `key` | `keys:["cmd","s"]` or `text:"cmd+s"` (cmd, ctrl, alt/option, shift, enter, esc, tab, arrows…) |
| `type` | `text` (types into the focused field) |
| `wait` | `ms` 0–5000 (or `duration` seconds) |
| `focus_app` | `bundle_id` (from `apps`) — the owner is asked to confirm app switches |

Example: `node $C act '[{"action":"left_click","coordinate":[412,220]},{"type":"type","text":"hello"},{"type":"key","text":"enter"}]'`

## Coordinate rules

- Coordinates are **pixels of the latest screenshot** (its `width`×`height`,
  long edge ≤ 1440). The Mac converts them using the screenshot's `scale`.
  Do not multiply by `scale` yourself and do not reuse coordinates from an
  older screenshot after the screen changed.
- Main display only. Windows of apps the owner has not granted appear blank —
  if what you need is blank, check `apps` and ask the owner to allow that app.
- Click the centre of controls; for text fields click first, then `type`.

## Results and error handling

| status | what to do |
|---|---|
| `ok` | continue the loop |
| `needs_app_grant` | the owner was just asked on the Mac to allow the app. Tell them, wait for their go-ahead, retry once |
| `denied_by_user` | the owner refused. Don't retry; ask how to proceed |
| `blocked_by_policy` | Terminal, Keychain, System Settings, password managers, this app, password fields are always blocked. Choose another approach; never try to work around it |
| `paused` | owner paused / hit ⌘⎋ emergency stop / call budget exhausted. Stop and wait for the owner |
| `error` | read `error.code` (`permission_missing` → owner must grant Screen Recording / Accessibility; `busy`, `unsupported_action`, `bad_request`…). Take a fresh screenshot and re-plan |
| `device_offline` | Mac app closed / asleep / no network. Tell the owner once; don't poll in a loop |
| `device_timeout` | no answer in 120 s (a confirmation dialog may be open). One fresh screenshot; if it times out again, ask the owner |
| `rate_limited` | >60 actions/min. Wait ~60 s, use larger steps |
| `no_device` / `needs_selection` | nothing paired → offer `pair-code`; several → ask which Mac, pass `--device` |

`executed` tells how many actions ran before a failure; the remaining ones did not.

## Safety rules

- Act only for the owner and only on what they asked. Before anything
  irreversible or outward-facing (sending a message, posting, paying,
  deleting, submitting a form, changing account settings) get the owner's
  explicit confirmation in chat unless they already asked for exactly that.
  The Mac also asks for Send/Pay/Delete clicks — that is not a substitute.
- Never type passwords, 2FA codes, card numbers or other secrets, and never
  read them back out of screenshots into chat. Screenshots may contain private
  data: don't forward them to other channels, and don't describe more than the
  task needs. Screenshot files are temp files (0600, auto-pruned after 30 min).
- If the owner moves the mouse, pauses, or hits the emergency stop, stop.
- Pairing codes are credentials: send them only to the owner over a private
  channel. Unpair Macs the owner no longer uses.

## Pairing a Mac

1. `node $C pair-code` → 8-character code (one-shot, 10 min).
2. Owner, in the Coco Computer Use menu: Server URL `https://<host>/computer-remote`,
   the code, **Pair this Mac**; then grant Screen Recording + Accessibility
   (relaunch the app after granting Screen Recording).
3. `node $C devices` → `online: true`.

## Service

- Device lane `127.0.0.1:3804` (public via Caddy `/computer-remote/*`), agent lane
  `127.0.0.1:3805` (loopback only, needs `agent.token`). Env overrides:
  `COMPUTER_REMOTE_DEVICE_PORT`, `COMPUTER_REMOTE_AGENT_PORT`, `COMPUTER_REMOTE_DATA_DIR`.
- Data: `~/zylos/components/computer-remote/` — `devices.json` (paired devices:
  id, public key, name, created, last seen; 0600), `agent.token` (0600).
- Logs: `~/zylos/components/computer-remote/logs/` (metadata only; screenshots and typed text are never logged).
