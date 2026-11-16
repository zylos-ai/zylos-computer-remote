# Changelog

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
