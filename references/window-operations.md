# Window operation reference

This reference describes the current window-action routing contract. Check the actual connected
client capabilities before dispatch; this document does not assert live effect
acceptance, and an older client may not implement these routes.

## Discovery and operation fields

Call `computer.js devices`, `capabilities`, or `apps` for readiness and discovery.
Use `computer.js act` with at most 10 top-level actions per call. A window bind,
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
No generic route silently raises a window or switches to foreground/HID.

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
