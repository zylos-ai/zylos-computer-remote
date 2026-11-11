# Changelog

## [0.1.1] - 2026-11-11

- Add client-to-agent file listing and verified pulls for desktop v0.1.2. The
  owner grants directories once in local settings; the gateway only forwards
  read requests within those roots. The agent lane remains authenticated and
  loopback-only. Transfers use bounded sequential chunks, SHA-256 verification,
  private temporary files and publication without overwriting destinations.
- Publish the previously deployed exact-window action contracts, capability
  negotiation and explicit transport-uncertainty receipts. Refused or uncertain
  input is never automatically replayed.
- Preserve live pause/Stop, session and exact-connection checks across file
  requests; keep optional signed Resume intent support explicit and disabled
  unless a trusted issuer key is configured.
- Update agent guides and regression coverage for window actions, pairing,
  lifecycle cancellation, response correlation and file integrity.

## [0.1.0] - 2026-11-01

- Initial release: direct device gateway for the Coco Computer Use Mac client
  (cws-connect device wire protocol: pair/unpair/ws, ES256 auth, close codes
  4000/4001/4401/4408), loopback agent lane, `scripts/computer.js` CLI.
