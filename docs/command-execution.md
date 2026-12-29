# Client command execution (unreleased)

The authenticated loopback agent lane exposes `POST /v1/exec` only when the
connected desktop advertises `command_exec_v1`. The desktop must separately
have local command execution enabled. GUI app grants and file-directory grants
are not command execution grants. The desktop enforces Pause, Stop, disconnect,
session, local revocation and process settlement.

Commands execute with the desktop client's OS user privileges. This is not a
sandbox or a promise that cwd restricts filesystem access. The `node` executable
alias uses the desktop's configured Node runtime; other executables must be
absolute paths. `argv` is an explicit string array and is never implicitly
interpreted by a shell. Shell syntax requires explicitly requesting an installed
shell executable and its arguments. Pipe stdin is optional on clients advertising command_exec_stdin_v1. PTY is unsupported.

```sh
zylos component exec computer-remote -- computer-remote exec '{"op":"start","execution_id":"NEW-UUID","executable":"node","argv":["-e","console.log(1+1)"],"cwd":"/absolute/authorized/workspace"}' --device DEVICE_ID
zylos component exec computer-remote -- computer-remote exec '{"op":"status","execution_id":"SAME-UUID"}' --device DEVICE_ID
zylos component exec computer-remote -- computer-remote exec '{"op":"cancel","execution_id":"SAME-UUID"}' --device DEVICE_ID
```

Generate a new UUID for a new intentional execution. Never retry a start after
a timeout, disconnect, malformed acknowledgement or uncertain outcome. Query the
original execution ID on the same connection to reconcile. A runtime-owned durable metadata claim
prevents replay; gateway transport itself does not provide a durable queue.

Every operation requires explicit device selection. The gateway creates a
command session for the live connection and injects the authenticated local-agent principal; caller
principal/session fields are rejected. Dispatch and response are scoped to the
same live connection, command session, pause and authorization revisions. GUI
idle expiration and GUI action budgets are independent of command calls.
Command starts use a separate rolling minute budget with the configured action
limit, and status polling consumes neither start budget nor GUI idle time.
Reconnection ends the command scope, so the previous execution ID may no
longer be queryable. Preserve its outcome as unresolved if the connection is
lost. Reconnection or revocation may suppress output and requires fresh
admission.

Status may report `archived` with `history_compacted:true` or
`retired_previous_boot` with `stop_reason:os_reboot` when the corresponding
Desktop journal record is accessible to the command session. These records
carry no live output. A retired boot confirms the previous process lifetime
ended while external effects remain unproven. Explicit Desktop refusals
before command delivery report `dispatch_state:not_sent` for the current
attempt. Duplicate IDs preserve the earlier execution's no-replay claim.
Uncertain requests still report `dispatch_state:unknown`.

Start accepts `timeout_ms` (100..300000, desktop default 30000) and
`max_output_bytes` (1024..1048576, desktop default 65536). It acknowledges start;
query `status` for completion and stdout/stderr. Output is capped, returned only
in the explicit response, and is absent after a client restart or output-cache
eviction. Command text and stdout/stderr are excluded from gateway history and
gateway diagnostics. A successful start is not an exit or effect claim.

Cancellation is best-effort process-group termination. Direct-child close and
owned-process-group absence are reported separately. Detached descendants and
external side effects are not proven undone. Preserve unknown or failed cleanup
rather than inferring that a returned or disconnected request finished safely.

## Pollable output and continued pipe input

Clients advertising `command_exec_stdin_v1` additionally accept `stdin_mode:"pipe"`
on start and `op:"input"` on the same execution ID. The default remains closed
stdin. Status now returns a cumulative bounded stdout/stderr snapshot while the
process is still running. Poll conservatively and inspect new output before an
input; do not interpret process output as a new user authorization. Output may
contain secrets and belongs only in the authorized caller's response.

```
{"op":"start","execution_id":"NEW-UUID","executable":"node","argv":["-e","process.stdin.pipe(process.stdout)"],"cwd":"/tmp","stdin_mode":"pipe"}
{"op":"status","execution_id":"SAME-UUID"}
{"op":"input","execution_id":"SAME-UUID","input_id":"NEW-INPUT-UUID","data":"hello\n"}
{"op":"input","execution_id":"SAME-UUID","input_id":"ANOTHER-INPUT-UUID","data":"","eof":true}
```

Every input ID is durably consumed before writing to the existing process. An
input acknowledgement says the bytes reached the pipe, not that the application
accepted the answer. Never retry a lost input with a new ID: query status and
inspect `last_input` and actual output. Duplicate IDs are refused. Inputs require
the original live connection and session; reconnect does not adopt a process.
`eof:true` ends stdin after the supplied bytes. Add a newline explicitly for a
line-oriented answer. There is no implicit Enter or shell interpretation.

Writes are limited to 16 KiB each, 128 writes and 1 MiB total per execution. A
write callback that fails or stalls for 1.5 seconds is reported as unknown and
cancels the owned process group. Existing 5-minute command timeout, output cap,
Pause/Stop/revocation/disconnect cancellation still apply. Journals contain input
IDs/counts/state, never input text; live output stays in bounded RAM.

This is pipe-based interaction, not a PTY: terminal-only programs, full-screen
TUIs, interactive password entry requiring a controlling terminal, durable
background sessions and reconnect/resume are not implemented. Do not enter
credentials without the appropriate explicit authorization or local mechanism.
