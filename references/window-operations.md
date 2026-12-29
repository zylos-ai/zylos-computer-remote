# Window operation reference

This reference describes the negotiated routing contract used by gateway 0.1.6
and desktop 0.1.10. Check the actual connected client capabilities before dispatch; this document does not assert live effect
acceptance, and an older client may not implement these routes.

## Route policy and task continuity

Normal CLI/API calls use `background_preferred`: choose background first. After
a read-only readiness miss or confirmed `not_sent` refusal, briefly foreground
preparation can make app controls/capture/receiver readiness available. Restore
the original foreground when the user has not changed their choice, observe the
target afresh in background and plan a NEW background action. Direct foreground
completion is the next option if this preparation cannot make background usable.
The gateway does not replay or escalate. Only `background_preferred` is accepted;
removed `background_only` and `foreground_allowed` values are rejected before dispatch. Explicit foreground
preparation/completion is available within the preferred policy after fresh
observation and known prior delivery. No legacy strict policy remains available. Preferred policy requires `background_preferred_policy_v1`
before any batch dispatch. Grants, Pause/Stop, identity/conflict checks and
uncertain-action barriers are unchanged.

Target foreground input with `target_app`; activate via an explicit `focus_app`
only when needed, then observe before using desktop coordinates. Same-app and
unknown-owner activity yields. Shared foreground resource contention can yield
only the current call (`foreground_resource_busy`) without ending task progress.
Keep the task's completed effects independently from session-owned handles.
Rebind/observe/verify/replan after a yield. The existing execution/recovery fields
remain authoritative; never automatically replay partial/uncertain input.

For an explicitly selected foreground key, use a fresh bound `act_window` action
`{"type":"press","key":"cmd+shift+g","delivery_mode":"foreground"}`.
This requires `foreground_window_key_v1`, an already-front exact receiver,
and a fresh unused observation. It never activates an app or falls back from
another attempted route. The default/`auto` press route remains background.
Removed policy values are rejected before dispatch; use only `background_preferred`.
Verify the app's effect separately after its matched key-release receipt.

`task_continuation` is authoritative: `waiting_for_authorization` /
`wait_for_authorization` blocks foreground escalation for missing/denied grants,
secure fields and monitoring failures. `current_resource_mutation_allowed:false`
keeps that write resource blocked even when read-only recovery is allowed.
Subsequent read-only results can include bounded `native_outcomes`, keyed by
`native_request_id`, with `awaiting_native`, `terminal`, `helper_exited`,
`awaiting_focus_tail`, `awaiting_observation`, `cleanup_unverified` or
`tail_authority_released` state,
`mutation_blocked`, counts and cleanup evidence. A late reply or helper exit alone
provides insufficient proof of successful cleanup. No input payload is returned
by this outcome interface, and no outcome authorizes automatic write replay.

### Owner protection outcome fields

- `tail_authority_released` records release of the prior owner-focus protection. Read `mutation_blocked` before planning further input and verify the previous action's effect.
- `owner_tail_disposition` can be `verified`, `yielded_to_user`, `revoked_clean` or `unresolved`. Respect the user's foreground choice after a yield. For unresolved protection, follow the continuation and cleanup evidence.
- `target_process_changed:true` records a target process change. Rebind and observe the intended window before planning the next action.
- `owner_restoration_unverified:true` records unverified foreground restoration. `cleanup.owner_restoration_verified:true` provides positive restoration evidence. Check target cleanup and foreground restoration independently.

### Detached owner-focus cleanup and effect feedback

The `focus_tail_feedback_v1` Desktop capability advertises a versioned
`focus_tail_feedback` snapshot in raw action results. The snapshot has `version: 1`,
a positive increasing integer `sequence` and a `state` of `clear`, `pending` or
`uncertain`. `pending` requires at least one outcome with `awaiting_focus_tail`,
`delivery_state: sent`, `mutation_blocked: false`,
`automatic_replay_allowed: false`, a positive `protection_lineage`, no error,
`cleanup.completed: null`, `cleanup.target_cleanup_completed: true` and
`cleanup.tail_pending: true`. Every other outcome must meet the established
terminal-cleanup contract. A matching successful mutation receipt may report
`cleanup.completed: null` and `background_tail.admission:
native_pre_mutation_drain_v1` with pending owner cleanup. A verified terminal event
allows Desktop to retire that outcome. The next valid higher-sequence clear
snapshot restores eligibility for future feedback. The original pending mutation
receipt remains ineligible. Genuine uncertainty, unverified owner authority
release and inconsistent snapshots leave feedback blocked on that connection.
The snapshot changes feedback eligibility only. Input admission and replay follow
the existing desktop continuation contract.

Deploy the supporting Remote version before Desktop adds this capability. A new
Remote paired with an older Desktop uses the existing feedback contract. An older
Remote paired with the new Desktop fails closed for feedback after the first
pending owner-focus result. Roll back Desktop before an older Remote if necessary.

### Continue after an unverified effect or foreground change

1. Take a fresh, exact-window screenshot or AX snapshot. If a dialog closed,
   bind and observe its successor. When the intended result is visible, record
   it and plan the next step without repeating the prior action.
2. If the only remaining issue is foreground placement and the current
   continuation permits input, inspect the current front app and next
   receiver. Use a separate `focus_app` call when needed. Confirm the intended
   PID and window are focused in a new observation before sending input.
   `focus_app` activates the application. Its success alone cannot establish
   which window has focus. Preserve a foreground choice made by the user.
3. When the affected resource still reports pending or unverified cleanup, or
   `current_resource_mutation_allowed:false`, inspect the prior outcome
   read-only. A screenshot can establish the app result while cleanup remains
   unresolved. A fresh screenshot, idle state, or focus switch cannot release
   that existing input barrier. Continue with independent resources when
   permitted.


## Brief foreground preparation, then return to background

This is an agent-planned sequence, not an atomic API action. Apply it only to a
read-only readiness failure or a proven zero-delivery refusal. If the preceding
input is partial/uncertain or native cleanup is pending, use the returned
read-only outcome inspection instead; do not escalate or repeat it.

Record `frontmost_app` from a fresh read-only result and, where accessible, bind
the original process/window before switching. Keep this identity in task state.
If the foreground app/window cannot be identified safely, do not promise exact
restoration. The placeholders below must be filled from actual returned metadata;
select exact PID/window candidates if a bind is ambiguous. `TARGET_BUNDLE` and
`ORIGINAL_BUNDLE` must be allowed apps, not protected system/credential UI.

These are **separate calls**, with result inspection between them. Do not run the
block as a blind script. `$C` is the CLI path and `DEVICE_ID` is the selected device.

```bash
# Read current foreground and app readiness; save the returned frontmost_app.
zylos component exec computer-remote -- computer-remote apps --device DEVICE_ID
# Where accessible, save the original window binding/identity before activation.
zylos component exec computer-remote -- computer-remote act '[{"type":"get_window","bundle_id":"ORIGINAL_BUNDLE"}]' --device DEVICE_ID --no-screenshot

# After inspecting the original background/read-only miss or not_sent refusal:
zylos component exec computer-remote -- computer-remote act '{"interaction_policy":"background_preferred","target_app":"TARGET_BUNDLE","actions":[{"type":"focus_app","bundle_id":"TARGET_BUNDLE"}]}' --device DEVICE_ID --no-screenshot
zylos component exec computer-remote -- computer-remote act '[{"type":"get_window","bundle_id":"TARGET_BUNDLE"}]' --device DEVICE_ID --no-screenshot
zylos component exec computer-remote -- computer-remote act '[{"type":"observe_window","handle":"NEW_FOREGROUND_HANDLE"}]' --device DEVICE_ID --no-screenshot
# Inspect this NEW observation to confirm capture/control/receiver readiness.

# Only if current evidence permits restoring the original foreground choice:
zylos component exec computer-remote -- computer-remote act '{"interaction_policy":"background_preferred","target_app":"ORIGINAL_BUNDLE","actions":[{"type":"focus_app","bundle_id":"ORIGINAL_BUNDLE"}]}' --device DEVICE_ID --no-screenshot
zylos component exec computer-remote -- computer-remote act '[{"type":"get_window","bundle_id":"ORIGINAL_BUNDLE"}]' --device DEVICE_ID --no-screenshot
zylos component exec computer-remote -- computer-remote act '[{"type":"observe_window","handle":"NEW_ORIGINAL_HANDLE"}]' --device DEVICE_ID --no-screenshot
# Check frontmost_app AND the original window/receiver state. App activation
# alone is not proof the exact old window was restored. Preserve user choice.

# Rebind/observe the target AFTER restoration, while it is in background.
zylos component exec computer-remote -- computer-remote act '[{"type":"get_window","bundle_id":"TARGET_BUNDLE"}]' --device DEVICE_ID --no-screenshot
zylos component exec computer-remote -- computer-remote act '[{"type":"observe_window","handle":"NEW_BACKGROUND_HANDLE"}]' --device DEVICE_ID --no-screenshot
# Plan a NEW action from that observation; substitute the newly mapped points.
zylos component exec computer-remote -- computer-remote act '[{"type":"act_window","handle":"NEW_BACKGROUND_HANDLE","observation_id":"NEW_BACKGROUND_OBSERVATION_ID","action":{"type":"scroll","x":120,"y":80,"delta_y":100}}]' --device DEVICE_ID --no-screenshot
zylos component exec computer-remote -- computer-remote act '[{"type":"observe_window","handle":"NEW_BACKGROUND_HANDLE"}]' --device DEVICE_ID --no-screenshot
```

The example scroll is a new task step, not a replay of the action that exposed the
readiness problem. Replace its action and numeric coordinates with the intended
operation and points mapped from `NEW_BACKGROUND_OBSERVATION_ID`. Verify its
actual effect. If background is still unsupported with known delivery state,
choose a separately observed foreground completion plan; if no appropriate route
works, report the ordered scene/route/effect/cleanup evidence.

Preparation does not authorize automatic OS privacy grants, TCC interaction,
Keychain dialogs, credentials, user Pause/Stop recovery or browser-debug access.
If live user input changes the foreground choice, preserve it instead of restoring
against them. The entire sequence remains subject to same-app/unknown ownership
and shared foreground resource yield checks.

## Discovery and operation fields

Call `zylos component exec computer-remote -- computer-remote devices`, `capabilities`, or `apps` for readiness and discovery.
Use `zylos component exec computer-remote -- computer-remote act` with at most 10 top-level actions per call. A window bind,
observation and mutation normally require separate calls because later calls
must use the values returned by earlier calls.

| Action | Fields |
|---|---|
| `get_app` | `bundle_id` |
| `get_window` | Exactly one of `bundle_id` or `app_handle`; optional `pid`, `window_id` for explicit selection |
| `observe_window` | `handle` |
| `act_window` | `handle`, `observation_id`, `action` |
| `launch_app` | `bundle_id`, `activate:false` only; no implicit foreground activation |

Read `window_handle.handle` after a successful bind and `observation` after a
successful observation. Select an exact returned candidate if discovery is
ambiguous; do not substitute an old PID/window ID. Bindings depend on the session,
process birth, window identity and current app authorization.

An observation combines screenshot and AX data with bounded, non-atomic
consistency. A screenshot failure can leave useful AX content but no visual
action token. Only a valid non-null observation ID authorizes `act_window`.
Do not treat AX content as a pixel coordinate frame when visual capture failed.

## Coordinates and freshness

For the exact observation screenshot, convert image pixel `(px,py)` to window
points with the returned mapping:

```text
x = px * observation.image_to_window.x_scale
y = py * observation.image_to_window.y_scale
```

Require that the mapping exists and is finite. Pass these window-local points
unchanged to `act_window`; do not add screen origin or multiply by the display
backing scale. The client checks the exact captured frame and native uniform
scale and translates to screen points. Validate both drag endpoints against the
same fresh observation. Reject points outside its window dimensions.

An observation is single-use, expires after 30 seconds, and is superseded by a
new observation of the same handle. The runtime consumes it before native
execution. Geometry, grants, session and identity are checked again before
dispatch. If content changes while deciding, obtain a new observation and replan;
its ID does not prove that dynamic content stayed unchanged.

## Candidate route selection

- Left single click: read-only AX hit-test and ancestry proof; use a narrow
  eligible AXPress target or native input on a read-only miss. The limited Chrome
  web-label exception applies only to Press, never Open or ShowMenu.
- Right single click: use advertised AXShowMenu only on enabled eligible controls;
  otherwise native right-click may be selected before mutation. Popup/menu and
  secure subtree refusals remain terminal. An AXShowMenu error cannot authorize
  native fallback.
- `open`: explicit semantic AXOpen intent at a freshly observed point. If no
  eligible advertised action is found, refuse. Physical double-click remains a
  distinct request; it is never automatically reinterpreted as open.
- Text insertion: prepare a proven, focused, enabled, editable receiver and test
  whether AXSelectedText is settable without writing it. Native Unicode typing
  is allowed only after a read-only unsupported/unavailable decision; known stale,
  secure or disabled targets refuse. A failed attempted AX setter is uncertain,
  even if the AX error says the setter/action is unsupported. Terminal grids skip
  AX insertion because writable AXSelectedText does not prove PTY delivery.
- Explicit AX refs, replace/set-value, paste and foreground input retain their
  own requested semantics. AXValue readback or AX setter success does not prove
  DOM input handlers, application behavior or the visible task result.
- Scroll uses wheel events. Drag and physical double-click use native event
  plans. No browser DOM/CDP, AXScrollToVisible or universal hover is implied.

AX preparation and post-action assurance run in the protected process/scene
scope. A read-only miss may choose a later route; an attempted action is terminal.
No generic route silently retries an input through foreground/HID. Under preferred policy an agent may explicitly choose a foreground route after a fresh observation and known prior effects. Honor any explicit task constraint that forbids activation.

## Capability negotiation

The gateway and client preflight capabilities before dispatch. Bound operations
require app/window handles, observations and `window_actions_v1`, plus their
operation capability. Semantic `open` adds `background_window_open`. An older
client/helper without that capability must be refused before any batch prefix
is sent. Do not simulate `open` through double-click to evade this refusal.

The schema can contain experiments that are not compiled in a normal build.
In particular, do not call `focus_field` without an explicit advertised
`background_window_focus_field` capability and authorization for that build.
Capability presence means transport support; it is not proof that every app
accepts the operation or that live task acceptance has passed.

## Explicit interfaces

Use these only when the task specifically needs their semantics or a diagnostic
comparison. Their coordinate, target and authorization contracts differ from the
default bound-window workflow.

| Interface | Available actions and meaning |
|---|---|
| Desktop observation | `screenshot`; optional `--app` masking. Whole-desktop screenshots use their own current image-pixel mapping. |
| Foreground desktop input | `click`/left/right/middle aliases, `double_click`, `move`, `drag`, `scroll`, `keypress`/`key`; use desktop screenshot pixels and the current foreground receiver. `focus_app` explicitly requests app activation and may prompt locally. |
| Generic `type` | Auto insertion uses the candidate's shared native text selector. Explicit foreground, explicit AX refs and replacement retain their existing semantics. Do not assume an old client uses the new selector. |
| AX-only | `ax_inspect`, `ax_snapshot`, `ax_click`, `ax_action`, `ax_set_value`, `ax_type`; use fresh returned AX references/indices as required by that action. Do not add native fallback after an attempted AX mutation. |
| Legacy exact-target background | `background_click`, `background_double_click`, `background_move`, `background_drag`, `background_scroll`, `background_keypress`, `background_type`; retain their explicit bundle/PID/window and screenshot coordinate contracts. They do not acquire a fresh bound observation token automatically. |
| Conditional wait | `wait` with bounded duration or supported condition fields. There is no gateway `ax_wait` or `ax_verify` action name merely because related native/expectation functionality exists. |

For AX action fields and expectation/condition shapes, inspect the installed
CLI's `src/lib/actions.js` and client capability response before forming an
unfamiliar request. The compatibility table lists real gateway entry points;
it does not promise all native helper methods are exposed. Do not count aliases
as independent capabilities, or assume all legacy actions now share one router.

## File chooser planning

Use `choose_file` when the device advertises `background_window_file_chooser`
and the file resolves through a granted `root_id` and `relative_path`.
Determine the next action from the current picker state, the previous receipt
and the destination app's observed effect.

- **Identify the receiver.** Use the app PID, CG window IDs, AX relationships
  and focus to distinguish a host window, its Open panel and any child dialog.
  Bind and observe the surface that owns the action. For `choose_file`
  navigation, the contract uses the enclosing Open panel's exact window.
  A foreground confirmation acts on the independently proved focused child.
- **Advance from what the picker shows.** If the requested file is visible,
  verify its identity and select it. If already exactly selected, Open may be
  the next stage. If the file is elsewhere, use an available supported
  navigation route. Before input, confirm current policy allows it and the
  expected receiver is ready. After input, check the directory or selection
  before planning the next step. Verify that the destination app received the
  exact file.
- **Use the refusal and receipt to recover.** A read-only binding refusal with
  `delivery_state:"not_sent"` and a continuation that permits progress allows
  a fresh binding and observation. Follow the current continuation for missing
  permission, uncertain delivery, unknown cleanup or ambiguous identity.

  - After `file_chooser_foreground_navigation_required`, do not repeat
    `choose_file` against the same scene. If foreground work is allowed, focus
    the proven receiver in a separate call, reobserve it, and plan a separate
    bound foreground Cmd+Shift+G. Verify that it opened the Go To sheet before
    planning the next chooser stage. An unidentified child dialog is not
    authority to type a path. These are separate decisions, never an automatic
    activation or retry sequence.
  - After `file_chooser_foreground_confirmation_required`, prove the focused
    Go To child again and activate the observed matching full-path suggestion.
    In live validation, AXConfirm could end editing and Return did not navigate.
    Do not replay the input or infer navigation from a receipt. Verify the new
    directory and file list before planning the next stage.
  - If a file appears selected but its full path is unavailable, inspect the
    scene read-only. Do not reopen Go To or accept a basename match as proof.

AX identifiers such as `open-panel` and `GoToWindow` can help identify these
surfaces when present. Use the enclosing Open panel for `choose_file` path
setting after observing the navigation sheet.


## Delivery and effect

Read `mechanism`, `transaction.route` and the available native/AX diagnostics.
Route explanations are not standardized across all compatibility interfaces.
Inspect refusal codes and compatibility nonselection/stage data when present.
AX mutation can have `events_posted:0`; use `ax_actions_attempted` and delivery
state too. A batch `executed` count does not count native event posts.

After uncertain/partial delivery or failed cleanup, observe only. Do not replay,
change delivery mode or switch APIs automatically. Record action delivery,
background/cleanup assurance and independently observed UI effect separately.
Honor Stop, protected app policy and owner-local OS/Keychain authorization.

When a click receipt confirms the input was sent and cleanup completed, and continuation
permits writes, verify the exact sheet and control again. If the expected
transition did not occur and the same enabled control advertises `AXPress`,
an explicit `ax_action` with its fresh reference can be a new step. Verify the
result and bind any successor window. If a modal appears alongside the main
window, choose its current PID/window ID from fresh discovery. A `stale_target`
on the modal calls for read-only re-discovery. The main window ID does not
authorize input into an unresolved modal.

## Text and execution planning

Keyboard typing, semantic insertion, explicit paste with bounded clipboard
restoration, and ordinary foreground UI Copy/Paste have different receiver and
clipboard requirements. A policy allowing
foreground work does not turn a bound paste into a foreground paste operation.
No generic foreground paste-with-text action is implied by the window schema.

For an explicitly requested copy/paste task, inspect the source selection and
exact destination receiver. If a route is confirmed not sent and cleanup is
established, plan a NEW supported route from fresh state. Ordinary foreground
Copy/Paste can copy the complete text in an authorized source field, then paste
once into the separately observed destination. It leaves the copied text in the
clipboard; do not claim the original clipboard was restored. Never read or seed
the general clipboard through shell or an unexposed API to make this route work.

A parent window and its active sheet can have different focus identities. A
`background_focus_unverified` or `minimized_or_hidden_window` refusal can describe
an unproved receiver or visibility state; it does not establish that the app
cannot paste. Record the failed route and actual effect separately. A visible
caret or a later successful read does not clear unknown delivery or cleanup.
Never change APIs or escalate after uncertain/partial input merely because the
field looks unchanged. Keep the resource blocked until concrete recovery evidence
establishes the earlier outcome; do not replay the consumed action.

For an editor with no AX text field, a fresh exact-window screenshot can show
an unambiguous caret in the intended field. When foreground interaction is
allowed, verify the current app, process and window and require
`foreground_window_text_v1` for exact-window foreground typing. The generic `type` action accepts
`delivery_mode:"foreground"` together with `bundle_id`, `pid` and `window_id`.
Set the request's `target_app` to the same bundle ID. These fields apply to the
generic action. Check the gateway schema before using an unfamiliar field.
Read back the editor after input and stop at the verified draft when publication
is outside the task.

Verify complete text after insertion: all paragraphs, newlines, punctuation and
absence of duplicates. A success receipt does not prove the text arrived or that
an application processed its input event. Keep application, field and route scope
with acceptance evidence; do not generalize one text field's result to every app.

For performance reports, record first intended action through final effect
verification. Separately report cumulative client/gateway call durations,
inter-call gaps, retries, and explicit user waits. Label warm state and omitted
setup. A gap after observation can include image processing, transport, model
reasoning, commentary and scheduling; do not attribute all of it to the client,
network or model without instrumentation. Do not sum overlapping inclusive phases
or describe one run as an absolute minimum.
When supplied, report `diagnostics.client_timing.duration_ms` as client time and
`gateway_timing_ms.dispatch_roundtrip` as the encompassing round trip. Count the
calls with timing and count calls lacking timing separately. Client receipt and
reply wall timestamps aid correlation. For cross-host wall-time subtraction,
verify the clocks first.

## Explicit exact-window capture backend

A client advertising `exact_window_capture_backend_v1` accepts an optional `capture_backend` on `observe_window`, with only `screencapture_cli` and `screencapturekit`. Omission keeps automatic routing. Explicit selection makes one exact-bound-window capture attempt with no fallback or observation retry. Live capability admission is repeated at dispatch; old or reconnected helpers cannot silently ignore the selection. The CLI validates bounded requested/actual selection metadata before saving a raster, and retains matching canonical and screenshot metadata. No backend proves app content freshness or clears an older unknown action/cleanup outcome. Bind and observe afresh for every step; never promote a foreign provider window into input or capture authority.

Capture failures can retain bounded native `capture_geometry` (expected frame and raster dimensions/scale) and `sck_sample` (sample validity/readiness, capped counts and fixed known-field/type/status classifications). Both CLI error and automatic attempt metadata are sanitized before output or image saving. These diagnostics contain no attachment dictionary, arbitrary key or raw image; they do not grant a visual token, prove freshness, or relax exact geometry. SCK ScreenshotManager samples without the required actual same-sample metadata remain unsupported.

## Strict AX diagnostic comparison

When `strict_ax_observation_v1` is advertised, bind with
`get_window {bundle_id,pid,window_id,ax_read_only:true}`, then observe that handle
with `observe_window {handle,ax_read_only:true}`. The strict mode skips AX provider
opt-in writes and preparation waits, and persists on the handle if the observation
later omits the flag. It can be combined with `keyboard_diagnostics:true` when that
separate capability is available. Ordinary observation behavior is unchanged.

Strict results have `diagnostic_only:true` and `input_authority:false`. They may
include an image, but never an actionable observation token or permission to call
`act_window`. Missing capability/acknowledgment fails closed. A successful strict
read remains a comparison sample; it never clears old uncertain input or cleanup,
provides effect-feedback provenance, or authorizes replay.

This mode guarantees no AX provider opt-in writes, no activation and no input
authority. Existing semantic-window/snapshot/capture timeouts may still trigger a
graceful helper restart and tail revocation. Do not treat a timeout as continuity
or cleanup proof, clear a resource barrier, or replay input. Verify helper/control
scope before using a subsequent comparison; cancellation isolation is unchanged.


## Capture-only window observations

When the client advertises `exact_window_capture_only_v1`, use
`get_window` with `capture_only:true` for an exact-window pixel-only binding.
Use the returned handle with `observe_window`; the mode is inherited even
when the flag is omitted. This mode provides a screen image without AX or
keyboard diagnostics. The response reports `capture_only:true`,
`diagnostic_only:true`, `input_authority:false`, and a null observation ID.
`act_window` and conversion to strict AX mode are refused. Obtain a new normal
binding and fresh observation for input. Gateway tracking retains 128
capture-only handles per connection/session, evicting the oldest when full;
Desktop remains authoritative for handle expiry.

When the client advertises `background_window_native_input_v1`, bound `click`,
`double_click`, and `type` actions accept `"input_method":"native"`. After an
AX action, observe the actual target and plan the remaining action from the
current state. For example, an observed missing suffix may be inserted with a
fresh bound `type` action carrying this field. The selected native event path
uses the existing exact-window admission, cleanup, and delivery receipts.

## Post-action visual feedback

With `window_visual_feedback_v1`, set `visual_feedback: true` on both the
actionable `observe_window` and its standalone `act_window`. Opting in
only on the observation leaves the subsequent action on its normal
execution path. Remote returns HTTP 400 for the flag on other action
types or on `capture_only` and `ax_read_only` observations.

The observation ID expires after 30 seconds and can be used once.
Actions using an expired or consumed ID fail before dispatch with
HTTP 409 (`stale_observation`). Use a new observation for the next action.
A sent action in a multi-action request keeps its delivery receipt and
can report `insufficient_evidence` because the batch skips automatic
post-action sampling.

A standalone same-window comparison can report `changed`, `unchanged`,
or `insufficient_evidence`. Independent UI changes or delayed repaint
affect the comparison. Never replay based on unchanged pixels. Verified
effect feedback requires a separate bound observation history entry.
