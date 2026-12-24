# Window operation protocol

These operations travel through existing authenticated `computer.batch` requests.
They are additive; clients that do not advertise/implement them return unsupported errors.
A successful transport response is not proof that the user task succeeded.

```json
{"actions":[{"type":"get_window","bundle_id":"example.app"}],"screenshot_after":false}
{"actions":[{"type":"observe_window","handle":"<returned window_handle>"}],"screenshot_after":false}
{"actions":[{"type":"act_window","handle":"<window_handle>","observation_id":"<observation_id>","action":{"type":"click","x":120,"y":45}}],"screenshot_after":false}
```

- `get_app {bundle_id}` returns an App handle; `get_window {app_handle,pid?,window_id?}` binds it to a unique authorized window. Legacy explicit `bundle_id` is supported instead of (never alongside) `app_handle`.
- `observe_window {handle}` returns observation identity, target/geometry information, AX completeness and screenshot. Collection has bounded time skew; it is not an atomic snapshot of application content.
- `act_window {handle,observation_id,action}` is one mutation grounded in a prior observation.
- Pointer action types: `click`, `double_click`, `move` with `x,y`; `drag` adds `to_x,to_y`; `scroll` adds nonzero `delta_x,delta_y`. Coordinates use the observation's window-local points (`coordinate_space:"window_points"`); convert image pixels with `image_to_window`, never pass global screen coordinates.
- Experimental `focus_field {x,y}` is an explicit `act_window.action`, not a top-level action or an alias for `click`. It selects native `background_mouse` with `op:"focus_field"` for the default-off field-focus experiment. The native route uses one left Command-click with exact-window focus preparation; this changes click semantics and is only for a plain text field identified in the latest observation. The action name is caller intent, not proof of field type, focus, secure-field safety or text consumption. Caller-supplied `button`, modifiers and other extra fields are rejected. Ordinary `click` and `double_click` never select this operation implicitly. A disabled/unavailable native route fails without falling back to an ordinary click or replaying input. Normal packaged builds do not enable this experimental native feature. The dedicated `background_window_focus_field` capability is advertised only by feature-enabled helpers; other builds refuse it before input dispatch.
- Text action types: `press {key:"cmd+a"}`, `type {text}`, `paste {text}`. Capability support and native target/focus constraints remain authoritative.
- `launch_app {bundle_id,activate:false}` requests inactive launch. It never implies foreground permission.
- Handles are scoped to the authenticated device session and target incarnation. Observations are evidence records, not application content version counters. Moving/resizing, stale observations, revoked grants and closed/restarted targets require re-observation or rebinding.
- Delivery, restoration, and task verification are separate facts. Partial/uncertain delivery must stop; it must never trigger an automatic write replay.

The CLI accepts these actions through `computer.act`. Screenshot bytes in `observation.screenshot` are saved to a private file and replaced with its path, like top-level screenshots. Request bodies remain omitted from RPC logs.

## Agent iteration

Import `runWindowTask` from `window-task.js` and provide `observe`, `plan`, `act`, `verify` callbacks. The `observe` callback returns the fresh observation object (including `observation_id`); `act` returns an interpreted receipt. The visual/AX `verify` callback returns `{status:"passed"|"failed"|"pending"|"uncertain"}`. Verification must inspect actual new evidence and must not infer success from event delivery.

The loop checks cancellation, limits attempts to 1–32 (default 8), and only replans an explicit `stale_observation` refusal with `executed:0`. It never switches delivery mechanism or resumes a paused session automatically. Callback implementations must propagate the AbortSignal and enforce their own network/native timeouts. Model reasoning and network waits occur outside native focus/suppression transactions.

For dynamic interfaces use one action per observation. A click that starts loading should be followed by bounded fresh observations, not duplicate clicks. Remote Resume uses a separately authenticated intent path; arbitrary batch fields cannot assert user intent or bypass Emergency Stop.

## Remote Resume control boundary

The direct gateway accepts `computer.resume` with `params.intent` only when the optional `COMPUTER_REMOTE_RESUME_INTENT_KEY` is provisioned. Default behavior is disabled. It verifies a flat signed envelope: `kind:"resume",device_id,user_id,session_id,pause_generation,pause_epoch,nonce,issued_at,expires_at,signature`. The signature is hex HMAC-SHA256 over `JSON.stringify(claims)` before appending signature. Expiry is at most 60 seconds. The gateway derives the principal from verified claims, ignoring arbitrary request-body principal/boolean assertions, and forwards a distinct `control.resume` message. The client independently validates pause state, generation/epoch, replay and Emergency Stop before changing state.

There is deliberately no issuer/minting endpoint in the Agent API. A trusted user channel must authenticate the human and issue the intent only for an explicit resume request. That issuer/key provisioning is an integration prerequisite; ordinary chat text or model judgement is not sufficient. CLI forwarding does not establish that authority. The OpenMax BFF path additionally requires server support for `computer.resume`; unsupported paths fail rather than fall back to local or foreground input.

The optional owner-side `scripts/issue-resume-intent.js --user-intent resume` utility accepts scope JSON on stdin and reads a separate `COMPUTER_REMOTE_OWNER_ISSUER_KEY`. Its execution must be controlled by the authenticated human channel; the CLI flag itself does not authenticate a human. Matching verifier keys must be provisioned separately in gateway and client. No deployment key or automatic chat integration is installed by this source change. Safe device status exposes only pause generation/epoch, reason, and Emergency Stop state for scope binding.

## Local verification

Gateway: `node --test test/window-actions.test.js test/unit.test.js test/resume-intent.test.js`.
OpenMax CLI: `node --test src/cli/computer.test.js src/cli/window-actions.test.js`.
These tests use local fixtures/callbacks only. Native and real-App acceptance are separate evidence.


## Action contract and dispatch negotiation

The desktop, local gateway and OpenMax CLI use byte-identical `window-actions.js`
modules (`window-action-contract.js` in desktop) for the `window_actions_v1` schema.
`click`, `double_click` and `drag` preserve an optional `button:left|right|middle`;
`focus_field` remains explicit and never accepts a button/modifier override. Key
strings are limited to 128 characters, matching native admission. Action names
and validated parameters pass through without a fallback conversion.

The local `computer.capabilities` operation returns the authenticated current
connection's `capabilities` plus `gateway_capabilities:["device_capability_enforcement_v1"]`.
The gateway computes required capabilities from the whole batch before dispatch
and checks the actual connection again inside dispatch. It refuses the complete
batch with HTTP-envelope status 426 and `executed:0` when requirements are absent.
No earlier foreground action in a mixed batch is sent first. `act_window`
requires `window_actions_v1` plus its specific transport capabilities; read-only
handle/observation actions only require their existing advertised capabilities.

The OpenMax CLI permits window mutations only after `computer.capabilities`
returns both current device capabilities and the gateway enforcement capability.
It sends the generated list as `computer.batch.params.required_capabilities`.
A supporting cws-connect backend must validate those requirements against the
same live device connection immediately before sending `action.request`, and
forward them as `action.request.required_capabilities` for client-side checks.
The check must be atomic with connection selection; a cached preflight alone is
insufficient after reconnect. There is no cws-connect backend implementation in
these repositories, so remote window mutation remains refused until that backend
protocol is implemented/deployed. This is an explicit rollout dependency, not a
claim of remote acceptance. Legacy screenshot/actions and read-only window
observations retain their existing path. Do not bypass a refusal by translating
`focus_field` into a click or selecting a different transport silently.

Verification: local `npm test`; OpenMax `node --test src/cli/computer.test.js
src/cli/window-actions.test.js src/cli/computer-capabilities.test.js`.

Gateway transport failures keep input delivery separate from request delivery.
A timeout or connection loss after a WebSocket send attempt returns
`execution.delivery_state:"unknown"`, `events_posted:null`,
`automatic_replay_allowed:false` and `requires_observation:true`. It does not
claim zero native events or a paused client. Only a refusal before sending the
request can report `not_sent`; `dispatch_state` records that distinction.
Both CLI surfaces preserve this evidence without retrying the input.

## Read-only foreground owner evidence

When `foreground_owner_snapshot_v1` is advertised, send exactly one action:

```json
{"actions":[{"type":"get_foreground_owner"}],"screenshot_after":false}
```

The action accepts no selectors or other fields. `target_app`, screenshots, mixed
batches and nonzero authorization waits are refused before dispatch. It reads the
current app identity first, checks existing policy without prompting, then samples
only that original process's AX focused window and native keyholder process. A
changed owner is never adopted within the request. The read does not activate,
launch, type, capture content, install grants or start an input/restoration worker.

`foreground_owner.status:"sampled_agreement"` reports bounded, non-atomic agreement
between bundle/PID/process birth, an AX focused-window CG ID, exact CG owner/layer
and the native keyholder PID. `ax_focused_window_id` is an AX-window fact; the
native keyholder identifies a process. This is not independent proof of an exact
native key window, keyboard receiver, editability or absence of intervening human
input. The result explicitly sets `input_authority`, `exact_key_window_verified`,
`keyboard_receiver_verified` and `continuity_verified` to false. No reusable
reference or input/restoration token is issued.

Other statuses are `changed`, `unavailable`, `budget_expired`, `grant_required`
and `protected`, with a fixed reason and `owner:null`. Collection uses a shared
1000 ms admission/validity budget across both native calls. A synchronous OS call
already running cannot be forcibly interrupted; expired/cancelled or late
samples cannot be published as agreement. A read timeout does not restart the
helper or revoke unrelated restoration tails. Stop/EOF and mutation cancellation
retain their existing cancellation behavior. Capability negotiation and source
tests establish transport support, not live app acceptance or input readiness.

## Strict AX diagnostic observations

With `strict_ax_observation_v1`, `get_window` and `observe_window` accept
`ax_read_only:true`. The matched helper skips provider opt-in writes and web-tree
materialization preparation. Ordinary observations retain their existing behavior.

```json
{"type":"get_window","bundle_id":"example.app","pid":123,"window_id":456,"ax_read_only":true}
```

Observe the returned handle with `ax_read_only:true`; strict bindings also retain
that mode when the later observation omits the flag. A strict handle never accepts
`act_window`. Strict results carry `ax_read_only:true`, `diagnostic_only:true` and
`input_authority:false`; observations have `observation_id:null` and
`visual_actionable:false` even when an image is available. They do not acquire
effect-feedback provenance or clear earlier native delivery/cleanup restrictions.

The gateway checks the capability again on the live connection before dispatch.
Missing or inconsistent acknowledgments are refused before publishing an image.
Mode tracking is bounded and held only for the current connection, session and
control scope; no opaque handle is persisted in history or logs.

The strict guarantee covers no AX provider opt-in writes, no activation and no
input authority. Existing semantic-window, snapshot and capture timeout handling
can still gracefully restart the helper and revoke restoration tails. A timeout
therefore proves neither helper continuity nor native cleanup. Keep earlier
resource barriers in place and verify the helper/control scope before comparing
subsequent samples; this option does not change cancellation isolation.

## Capture-only window observations

A device advertising `exact_window_capture_only_v1` can bind and observe an
exact window through its pixel-only capture path. Use `get_window` with
`capture_only:true` and observe the returned handle with `observe_window`.
The binding retains capture-only mode when the later request omits the flag.

This mode has no AX tree, keyboard diagnostics or input authority. Results
acknowledge `capture_only:true`, `diagnostic_only:true` and
`input_authority:false`. Observations carry `observation_id:null` and
`visual_actionable:false`. The gateway checks these fields before publishing
results or saving a raster. It refuses `act_window` on a known capture-only
handle and refuses conversion between strict AX and capture-only handles.
Normal interaction requires a separate binding and fresh authorization. The
gateway tracks up to 128 capture-only handles per connection/session and
evicts the oldest when the scope fills. Desktop independently validates every
handle and rejects expired bindings.

When the client advertises `background_window_native_input_v1`, bound `click`,
`double_click`, and `type` actions accept `"input_method":"native"`. After an
AX action, observe the actual target and plan the remaining action from the
current state. For example, an observed missing suffix may be inserted with a
fresh bound `type` action carrying this field. The selected native event path
uses the existing exact-window admission, cleanup, and delivery receipts.

## Post-action visual feedback

On clients advertising `window_visual_feedback_v1`, set `visual_feedback: true`
on an actionable `observe_window` and on the subsequent standalone
`act_window` that uses its observation ID. A successful, settled action can
return a new exact-window `observation` in the same response.

The action result reports `visual_feedback.status` as `changed`, `unchanged`,
or `insufficient_evidence`. A comparable post-action sample includes its
`observation_id`. The comparison concerns decoded pixels of the same window
and geometry at the two sample times. Animations and cursors can change pixels,
and delayed UI changes can occur after the sample. Use the returned screenshot
to check the expected outcome. Delivery and cleanup retain their existing
receipts and rules.

Setting `visual_feedback: true` only on the observation leaves a subsequent
action on its normal execution path. Requests with `visual_feedback` on a
top-level action other than `observe_window` or `act_window`, or on a
`capture_only` or `ax_read_only` observation, fail Remote validation with
HTTP 400.

The prior bound observation ID is single-use and expires after 30 seconds.
An action using an expired or consumed ID fails before dispatch with
HTTP 409 (`stale_observation`). Observe again before choosing the next
action. If two actions in the same batch use one ID and the first is sent,
the second is rejected and the first keeps its `sent` receipt. Multi-action
requests skip automatic post-action sampling, so the first action's
visual feedback can report `insufficient_evidence`.

Independent UI changes can produce changed pixels even after a no-op. Equal
pixels do not establish a failed action and must never authorize replay.
Insufficient evidence conveys no comparison conclusion. Verified effect
feedback requires a separate bound observation in the history.
