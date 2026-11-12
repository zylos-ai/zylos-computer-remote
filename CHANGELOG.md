# Changelog

## [Unreleased]

- Optional Mac client update hint (`auth_ok.update`) and forced upgrade
  (`client_outdated` refusal below `min_version`), off by default via
  `COMPUTER_REMOTE_CLIENT_UPDATE_ENABLED`. Devices listing shows `outdated`.
  The gate also covers `/v1/files`. Clients sending no or an unparseable
  `client_version` are not gated (documented, policy undecided).
- Accept the client's `startup_pause` pause reason; whitelist reported
  `permissions` keys/values instead of storing them raw.
- Note: clients without `background_preferred_policy_v1` get 426
  `capability_unavailable` even for screenshots under the default policy.
  The Go fake-device e2e test now uses the explicit `foreground_allowed` policy.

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
