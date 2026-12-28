# Computer Use Brain (Remote side, experimental)

The Brain lets the main session hand over **one goal + one device + one app/window**
and receive a task state and evidence instead of driving every click itself.
It lives inside this service (`src/lib/brain/`), adds no process, and keeps model
credentials off the Mac. Design source: `CU-Brain-proposal-zylos101` (approved),
keeping the safety/evidence rules of `Computer-Use-Brain-v0.1`.

The task runner has been tested with live TextEdit input and real Core inference.
The host socket requires a Core version that supports macOS host component identity.

## Modules

| File | Role |
|---|---|
| `task.js` | `BrainTask`: locked target, loop, budgets, stop, ask-user, evidence ledger, telemetry |
| `fast-path.js` | Local rules for trivial goals (scroll up/down, press return/escape/tab/space/page keys, allowlisted cmd combos, Chinese equivalents) |
| `plan.js` | Strict validation of model output (schema, ≤3 actions, allowlist, 16 KB cap) |
| `gate.js` | Deterministic safety gate, including confirmation for irreversible actions |
| `coords.js` | The only screenshot-pixel → window-point conversion |
| `elements.js`, `verify.js` | Element identity, usable-AX decision, dialog detection, local step/goal checks |
| `model.js` | Model interface, scripted fake, Zylos Core `infer` adapter |
| `lane-device.js` | Device adapter over the agent lane's own `execute()` (same path as `POST /v1/execute`) |
| `service.js` | Registry: one active task per device, `start/get/stop/answer` |

`window-task.js` (one action per plan) is left unchanged for existing callers; the Brain supersedes it for goal-level tasks.

## How a task runs

1. **Lock.** `bundle_id` from the request; `pid`/`window_id` are locked from the
   bound window handle (or the request). AX snapshot identifiers are not CGWindowIDs. A later observation with a different identity
   ends the task `blocked/window_changed`. One task per device (`409 device_busy`).
2. **Fast path.** If the goal matches a local rule, its actions run without any model
   call, through the same gate, and the task ends `passed/fast_path_delivered` when every
   receipt is delivered (the goal *is* the input, so the receipt is the evidence).
3. **Observe.** `ax_snapshot` (depth 12, ≤256 nodes) for the target app → numbered element
   list (`renderAxCompact`). If the list has at least one enabled actionable element, the
   model gets **elements only**. Otherwise (or when the model answers `{"need_image":true}`)
   the Brain binds the window (`get_window`) and adds `observe_window`, recording the
   screenshot size, the Desktop `image_to_window` scale and window size.
4. **Plan.** One model call returns ≤3 actions + `expected_result` and optional `verify`.
5. **Execute one at a time.** For each action: freshness check (element actions are compared
   by role+name against the newest snapshot; a mismatch is refused as `stale_element`, nothing
   sent) → gate → dispatch → receipt → local check (AX diff + read-back). If the
   planner needed more than five seconds, a pixel action first captures a new
   observation. It can use that observation only when the image, AX evidence and
   coordinate mapping still match. A change or previously consumed observation
   requires a new plan on the refreshed screenshot. Desktop still checks the
   live handle and observation before delivering input.
6. **Back to the model only when** a local check fails, an element changed/was stale, a new
   dialog/sheet appeared, or all steps ran but `verify` did not pass. If a step is denied or
   needs the user, every remaining planned step is dropped.
7. **End.** `verify` passes locally (`goal_verified.by = local_ax`), or the model says `done`
   on a fresh observation (`by = model_on_fresh_observation`), or a budget/stop/refusal ends it.

## Model output (strict JSON)

```json
{"actions":[{"type":"type","element":1,"text":"hello"},{"type":"key","key":"return"}],
 "expected_result":"Message shows hello",
 "verify":{"name":"Message","value_equals":"hello"}}
```

Actions: `press{element}`, `type{element,text}`, `set_value{element,value}`,
`key{key}` (allowlist: return, escape, tab, shift+tab, space, arrows, pageup/down, home,
end, cmd+a, cmd+c, cmd+f, cmd+z), `click{x,y}` and `scroll{direction,amount?,x?,y?}` in
**screenshot pixels** (only when a screenshot was attached), `wait{ms≤2000}`, `finish`,
`ask_user{question}`. Top-level alternatives: `{"done":true}`, `{"ask_user":"..."}`,
`{"need_image":true}`. Any unknown field (e.g. `window_id`, `bundle_id`, `target`),
unknown action, out-of-range index/pixel, >3 actions, invalid JSON or >16 KB is rejected:
nothing is dispatched and the round counts as no progress.

## Action gate (every action, fast path included)

The gate confirms irreversible actions and refuses actions outside the locked window.

- Action allowlist; key allowlist (no cmd+w/q/v/return/delete).
- Target must be the locked window; an element carrying another bundle/pid/window → `deny cross_window`.
- `ask_user`: irreversible word in the target element's name/role or in typed text — send, submit, delete, remove, pay, purchase, buy, checkout,
  transfer, 发送, 提交, 删除, 支付, 购买, 付款, 转账. Secure fields, newlines, login/password
  are no longer asked.
- Pixel clicks are hit-tested against AX node `frame`s when the snapshot provides them. After confirmation, a click requires a fresh observation ID, matching coordinate mapping, no change in the AX diff, and the same hit-tested target identity and frame. A redraw alone does not invalidate approval. Changed target or AX evidence requires replanning without the previous approval.
- Return and Space check the focused element before dispatch, including on the fast path.
- On approve, the Brain re-observes, re-checks the same element, and runs **only** that step
  with only that reason waived; then returns to planning.

## Evidence ledger

Per step: `delivery` (`delivered` | `not_sent` | `stale` | `unknown` | `rate_limited` | `local_wait`),
`changed` (AX diff non-empty), `local` (check result, e.g. `value_read_back`), gate verdict and
reason, `call_id` and timings (`dispatch`, `verify`, `goal_verify`). Goal verification is a separate
task field (`goal_verified`). "changed" never implies done.
`unknown` (device timeout, lost reply) ends the task `blocked/receipt_unconfirmed`; nothing is
ever replayed automatically. Device-side stale refusals (nothing sent) re-observe and replan.

## Stop, budgets, ask-user

- **Stop** aborts the in-flight model call (AbortSignal) and waits for the loop to exit; a late
  proposal is discarded; no further input. An already-dispatched action keeps its receipt.
- **Budgets (runaway guard only, all overridable via `limits`):** 50 model calls, 30 minutes
  (also aborts an in-flight model call), 3 consecutive no-progress rounds → `budget_exhausted` with reason `model_call_budget|time_budget|no_progress`.
  Model 429: backoff 1 s/2 s/4 s (honouring a shorter Retry-After), re-observe before each retry,
  then `model_rate_limited`.
- **ask_user:** state `waiting_user` with `question` (`{kind:'confirm_action', reason, action, element}`
  or `{kind:'model_question', text}`). `answer` approve resumes after a fresh observation; cancel →
  `cancelled/user_cancelled`. No timeout by default (waits until answer or Stop); set
  `limits.userTimeoutMs` to get `user_timeout`.

States: `running`, `waiting_user`, `passed`, `failed`, `blocked`, `cancelled`, `budget_exhausted`,
`user_timeout`, plus `planned` (terminal state of `dry_run`).

## Agent API (loopback agent lane, token required)

| Method | Path | Body / result |
|---|---|---|
| POST | `/v1/brain/tasks` | `{device?, goal, target_app, target_window?, mode:'dry_run'\|'background'}` → task view (state `running`) |
| GET | `/v1/brain/tasks/:id` | task view: state, reason, question, proposal (dry run), counters, rounds, ledger |
| POST | `/v1/brain/tasks/:id/stop` | waits for the loop to exit → final view |
| POST | `/v1/brain/tasks/:id/answer` | `{decision:'approve'\|'cancel', note?}` |

`dry_run` observes and plans once (fast path or model) and returns the proposal with a gate
preview; it never dispatches input. Note that the screenshot/elements still go to the model.

CLI:

```bash
node $C brain start --goal "type hello into Message and press return" --app com.example.App [--window 1234] [--dry-run] [--wait]
node $C brain status TASK_ID [--wait]
node $C brain answer TASK_ID approve|cancel [--note "..."]
node $C brain stop TASK_ID
```

## Configuration

| Env | Meaning |
|---|---|
| `COMPUTER_REMOTE_BRAIN_MODEL` | model id. Required for model use |
| `COMPUTER_REMOTE_BRAIN_PROVIDER` | provider id (default `core`) |
| `COMPUTER_REMOTE_BRAIN_EFFORT` | effort value the model requires (optional) |
| `COMPUTER_REMOTE_BRAIN_TIMEOUT_MS` | per-call timeout in milliseconds (1–60000, default 60000) |
| `COMPUTER_REMOTE_BRAIN_USER_TIMEOUT_MS` | optional ask-user timeout in milliseconds (unset by default) |

Without a model, only the fast path works. Other goals end `failed/model_unavailable`.
The service uses `$ZYLOS_DIR/sock/dashboard.sock` (default
`~/zylos/sock/dashboard.sock`) and the managed `computer-remote` component
identity. Core grants `infer.use` automatically when the host component declares it in
`SKILL.md`. Owner approval is required only for a quota increase.
On macOS, install a Core release with the host identity fix from Core PR #2396
before enabling model tasks.

### Core `infer` contract

```
POST /api/capabilities/v1/infer
X-Zylos-Component: computer-remote
{"provider":"core","model":"codex/…","effort":"low","system":"…",
 "messages":[{"role":"user","content":[{"type":"text","text":"…"},{"type":"image_base64","media_type":"image/png","data":"…"}]}],
 "response_format":"json","timeout_ms":60000}
200 → {"ok":true,"text":"…","json":{…},"backend":"…","latency_ms":20045,"usage":{…}}
ok:false → model_error; 429 (+Retry-After seconds) → backoff; 401/403 → model_unauthorized; 404/503 → model_unavailable
```

Sample latency was ~20 s for one tiny image, so keep `COMPUTER_REMOTE_BRAIN_TIMEOUT_MS` ≥ 45 s.
Logic lives in `createCoreModel`/`extractInferOutput` (`model.js`). Responses >64 KB or without
output are rejected before dispatch.

## Logs and telemetry

`brain {"event":"step"|"task_end"|"waiting_user"|"model_backoff",…}` lines contain action kinds,
element indices, key names, gate verdicts, delivery/changed/local outcomes and timings. Typed text
is reduced to `text_len`; screenshots are never logged. Rounds record `observe_ms`, `infer_ms`, and
whether an image was sent. Brain dispatches also appear in the normal operation history.

## Limits

- Return/Enter is allowed (fast path and plans); in chat apps it may send. The gate only catches
  risk words on the focused element, not app semantics of Return.
- Pixel risk checks need AX frames; without them a pixel click is gated by rules only.
- When the AX snapshot is truncated (`complete: false`), Brain checks only the returned nodes after approval, so changes outside the snapshot can go undetected. If the target control and coordinate mapping match and the AX diff of the returned nodes shows no change, Brain sends the approved click.
- No image downscaling on the Remote side (no image library); `coords.js` already supports a
  downscaled image once one is produced.
- Key/scroll actions need a fresh `observe_window` (one capture) per action to get an observation id.
- Scroll convention (verified on a real Mac, TextEdit, a17bc5d): `act_window scroll` deltas are window
  logical points; positive `delta_y` scrolls the document down, positive `delta_x` scrolls right.
  One `amount` unit = 40 points (default 3 = 120 points; the up/down fast path uses 5 = 200 points).
- Second-layer "fast judge" model and streaming plans are not implemented (proposal §9.6).

## Desktop follow-ups

Checked against what the Desktop already returns:

- Already present: `observe_window` returns `observation_id`, screenshot `width/height/scale`,
  `image_to_window` and window geometry; element refs are validated on the Mac (`stale_ref`);
  `ax_type` returns `post_ax_snapshot`. The Brain uses these as-is.
- **AX node frames in window points** (`frame:{x,y,width,height}`) in `ax_snapshot`, so pixel
  clicks can be hit-tested for risk words.
- **Per-node window identity** (or an `ax_snapshot` filter by CGWindowID): today `ax_snapshot`
  is scoped by bundle/pid and its `window_id` is an AX id, not the bound CGWindowID; the Brain
  relies on Mac ref validation plus bundle/pid checks for elements.
- **`screenshot_options` (max_edge/JPEG) for `observe_window`**, so the model image can be
  downscaled (proposal: long edge 1280) without a Remote image library.
- A cheap read-only key-target probe (focused element of the bound window) so `key` actions
  need no full capture per press.
