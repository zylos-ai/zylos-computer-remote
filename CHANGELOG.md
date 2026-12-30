# Changelog

## [0.1.11]

Paired with OpenMax Computer Use 0.1.21.

- Advertise the Remote version during device handshake.
- Provide an authenticated reset for safe input session recovery when the paired client confirms cleanup.
- Keep pairing, device connections and CLI output usable with Core sandbox mode.

- Add goal-level `brain` task routes and CLI commands. The component uses Core inference with the automatically granted `infer.use` permission. Set `COMPUTER_REMOTE_BRAIN_MODEL` to enable model tasks (see [docs/brain.md](docs/brain.md)). On macOS, model tasks require a Core version with [zylos-core#2396](https://github.com/zylos-ai/zylos-core/pull/2396).
- Report app stream screenshot provenance and bounded post-action capture errors alongside input receipts.

## [0.1.10]

Paired with OpenMax Computer Use 0.1.20.

- Support opt-in exact-window post-action visual comparison against the preceding observation on capable Desktop clients.

## [0.1.9]

Paired with OpenMax Computer Use 0.1.19.

- Report macOS account identity and current console session for capable clients. Account-session refusals require owner action before continuing.
- Add the capability-negotiated host command and stdin protocol, with explicit local authorization and bounded receipts.
- Support exact-window capture-only observations, with pixel-only bindings and no input authority.
- Add opt-in app authorization outcome notifications via `COMPUTER_REMOTE_C4_SINGLE_ORIGIN` and `COMPUTER_REMOTE_C4_CONTROL_SCRIPT`.
- Support the persistent optional `manual-agent-name` file when the environment setting is absent.

- Support Desktop's `focus_tail_feedback_v1` capability and versioned `focus_tail_feedback` snapshots. Proven pending owner-focus cleanup temporarily defers effect feedback until a newer verified clear snapshot arrives. Future clean receipts can acquire provenance. The original pending receipt stays ineligible and genuine uncertainty remains sticky.
- Publish allowlisted pending and unresolved outcome states, target-cleanup evidence and protection lineage through the diagnostics serializer.
- Support explicit native input for fresh bound click, double-click and type actions on capable clients. Reject top-level `input_method` before dispatch.
- Report released owner protection, foreground restoration evidence, and pending handoff or cleanup through Agent diagnostics.
- Deploy Remote before the Desktop build advertising this capability. Older Desktop clients retain the existing contract. Older Remote versions fail closed for effect feedback on pending-tail Desktop receipts.

## [0.1.8] - 2026-12-16

Paired with OpenMax Computer Use 0.1.18.

- Record signed unpair requests from Workspace-bound devices and let the local Agent list and acknowledge pending reports.
- Read the renamed AX node field `window_node_index` (Desktop #35), falling back to `window_index` from older Desktop builds; the new name wins when both are present.
- Add compact AX observation (`--observe ax`, `compact`, `post_state:"ax"`): numbered AX text plus a change summary instead of full snapshot JSON / screenshot.
- Add element-indexed actions (`element: i`) resolved by the gateway onto refs of the latest snapshot in the same connection+session; stale indexes are refused before dispatch.
- Render compact AX text from Desktop `parent_index` / `window_index` (grouped by window, original numbers kept) and show the reported truncation reason; old depth indentation remains the fallback.
- Refuse the whole batch before dispatch when an auto-mode `type` follows a write without `window_id`, `ref` or `element` (`batch_target_required`, 422), aligned with Desktop. Indexed and explicit foreground typing remain allowed.
- Report stale element indexes as a local pre-dispatch rejection (409, `failure_origin: gateway_precheck`) asking for a fresh observation; no replay.
- Map Mac precondition errors (`stale_ref`, `stale_target`, `ambiguous_target`, …) (including `foreground_target_changed`, `target_identity_required`) to 409 and `bad_request` to 422 with `failure_origin: mac_precondition`; `retryable` is computed by the gateway only (upstream values dropped) when nothing was sent, cleanup/restoration is resolved and Desktop allows retry. Owner pause/stop is 423 `user_control`, other cancellations 499 `cancelled` (observe and verify, no replay), malformed Mac responses 502 `mac_response_invalid`; real Mac execution failures stay 500.
- Surface per-step `transaction.keyboard_timing_ms` as `keyboard_timing_ms` in results, CLI timing records and timing summaries.
- failure-report reads rotated logs (`out.log.N`, `out__*.log[.gz]`, extra paths), dedupes by call and lists unmatched calls separately.
- Forward `screenshot_options` (`max_edge`, `format: jpeg`, `quality`) only to clients advertising `screenshot_options_v1`; CLI `--shot-edge` / `--jpeg`.

## [0.1.7] - 2026-12-02

- Add Workspace enrollment with signed device proof, authenticated online confirmation, and scoped revocation.
- Read operation summaries and individual record details through the existing opt-in client permissions.
- Clarify how to verify file selection and recover foreground focus while preserving unresolved input restrictions.
- Provide an optional configured Agent name for manual pairings. Desktop 0.1.14 displays the name with a manual source tag.

## [0.1.6] - 2026-11-19

Paired with OpenMax Computer Use 0.1.10.

- Add owner-approved asynchronous read-only directory requests, status and cancellation. Remote callers cannot select paths, approve requests or request new write rights.
- Accept only `background_preferred`; callers using `background_only` or `foreground_allowed` must migrate. Foreground steps require an explicit agent plan; no automatic fallback or replay.
- Add explicit effect-feedback provenance checks, history effect filtering and mechanism summaries; improve application attribution for semantic actions. Effect conclusions are agent attestations, not server semantic verification.
- Add CLI timing and workflow summaries. Invocation gaps are not model-thinking measurements.
- Add explicit capture backend, strict read-only accessibility, keyboard and foreground-owner diagnostic contracts; validate and sanitize their results.
- Match explicit page/line/pixel scrolling, normalized scrollbar positioning and foreground paste to advertised desktop capabilities.
- Improve structured conflict, locked-screen, delivery and cleanup reporting.

Directory authorization has scoped live acceptance. Human-input coexistence is partial; system-panel wheel scrolling, capture and Save/keyboard gaps remain. Lock-state reporting does not enable locked-session operation, unlock or wake. Publishing does not install, restart or Resume controls.


## [0.1.5] - 2026-11-17

- Add authenticated cached updater diagnostics endpoint and CLI, negotiated via
  `updater_diagnostics_v1` with desktop 0.1.9.
- Preserve only bounded sanitized status, signature phase timing, local check
  requests and recent persistent history with process timestamps and storage health.
- Use a separate read-only request/result lane without action sessions, native
  helpers, filesystem queries, update checks, installation or control writes.
- Recheck current connection, capability and Pause/Stop; reject stale replies,
  unknown pause state and unsupported clients. No raw log/path/URL/error forwarding.
- Validate 112 remote tests against the intended desktop peer, including actual
  isolated desktop/controller/WebSocket/CLI and persisted history round-trips.

## [0.1.4] - 2026-11-17

- Clarify when to prefer authorized file upload over reproducing browser Save.
- Explain complete-text insertion, explicit paste and ordinary foreground UI Copy/Paste, including clipboard effects and uncertain-input barriers.
- Reduce avoidable agent roundtrips without skipping fresh observations or effect checks; distinguish call time from inter-call gaps in reports.
- Guidance and version metadata only; no native focus, visibility or capture fix is claimed.

## [0.1.3] - 2026-11-16

- Add private, bounded operation history with authenticated CLI/API queries by
  device, app, action and status. Store only reference metadata; no input payloads,
  screenshots, coordinates, paths or reusable authority. History never proves UI
  effect or authorizes replay, and unavailable history does not block execution.
- Add private bounded operation-reference history with authenticated API/CLI queries, strict metadata redaction and no replay/UI-effect authority.

- Add explicit authorized Agent-to-Mac file import with separate directory WRITE
  permission, bounded sequential chunks, SHA-256 verification and no overwrite.
  Old read grants stay read-only; uncertain replies never cause input/file replay.
- Negotiate exact foreground window text and standard file chooser capabilities
  with desktop 0.1.7; preserve current-session, Stop and local permission checks.
- Add fast permission probes with optional explicit authorization waiting, a
  lightweight gateway health command, correlated inclusive client phase timings
  and gateway roundtrip timings, and content-free geometry/effect diagnostics.
- Clarify safe opaque-window and file-panel workflows and read-only reconciliation
  after uncertain delivery. Retain the patched ws dependency from 0.1.2.

## [0.1.2] - 2026-11-16

- Update `ws` to `^8.20.1` and refresh the lockfile to fix
  [GHSA-58qx-3vcg-4xpx](https://github.com/advisories/GHSA-58qx-3vcg-4xpx),
  which could disclose uninitialized memory when sending TypedArray close reasons.
- Add a loopback regression test verifying the exact initialized byte content of
  a TypedArray close reason or its explicit byte view when wider TypedArrays
  are rejected. Desktop 0.1.3 compatibility is unchanged.

## [0.1.1] - 2026-11-12

- Pair with OpenMax Computer Use desktop 0.1.3: background-first agent planning
  with explicit foreground preparation/completion, safe task continuation and
  foreground recovery context. Preferred calls require the new client policy
  capability; strict background-only and legacy explicit policies remain.
- Correlate calls, build, input ownership, delivery/cleanup and bounded ordered
  incidents without recording text, screenshots, titles or credentials. Preserve
  task progress on shared foreground-resource yields; never replay uncertain input.
- Preserve explicit authorization waits and per-resource mutation/foreground
  gates; carry allowlisted late native outcome metadata on subsequent reads
  without publishing payloads or treating terminal replies as cleanup proof.
- Include the deployed exact-window, file-transfer and signed-resume contracts.
  OS privacy/Keychain grants remain owner-local; no automatic permission grant,
  user Pause/Stop resume or gateway foreground fallback is introduced.

## [0.1.0] - 2026-11-01

- Initial release: direct device gateway for the Coco Computer Use Mac client
  (cws-connect device wire protocol: pair/unpair/ws, ES256 auth, close codes
  4000/4001/4401/4408), loopback agent lane, `scripts/computer.js` CLI.
