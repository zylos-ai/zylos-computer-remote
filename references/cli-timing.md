# Measure CLI work and workflow gaps

Use optional timing flags when measuring an authorized task:

```bash
node "$C" act '<fresh authorized actions>' --device DEVICE_ID --no-screenshot --timing-workflow WORKFLOW_UUID
```

`--timing` adds `cli_timing` to the ordinary success or error result. A UUID supplied
with `--timing-workflow` enables timing and correlates calls in one workflow.
Flags stay in the CLI and are never sent as API options. Normal action results,
observations, delivery/cleanup states and effect verification still apply.
No timing option creates authority, retries an input, clears a block, or proves
that an app acted. For comparison, use the same task, input state and acceptance
criteria and report unsuccessful or incomplete runs separately.

Measurements begin inside CLI `main`, after module loading. Monotonic elapsed and
phase times include argument parsing, request preparation (local token/port reads
and request JSON encoding), HTTP dispatch until response headers, response body
receipt and JSON parsing, and execute-result processing (including screenshot
decoding and file saving). `serialization_preflight` measures complete result JSON
encoding before attaching timing metadata. `request_count` includes all HTTP
requests made by this CLI call, such as file-transfer chunks. Phases are summed
across those requests. Total elapsed includes other handler work and timing overhead.
Final encoding of the added timing metadata and stdout drain are excluded.

`http_to_headers` is a composite round trip: client/gateway work, waits and transport
can all contribute. `response_decode` includes waiting for the body as well as JSON
parsing. Screenshot extraction is local result processing, not image inference.
Existing client/gateway timings can explain remote intervals but overlap CLI HTTP
intervals and must not be added to them. The CLI cannot directly observe model
inference, model-side image processing, scheduler waits or pure network time.

The timing object contains only a fixed schema, UUIDs, fixed command/outcome,
timestamps, request count and numeric durations. It contains no action payload,
app/window title, typed text, screenshot, path, URL, credentials or device label.
Ordinary command output may contain private observations; extract only `.cli_timing`
when recording timing-only evidence in the authorized reporting destination. The
feature does not persist or transmit a separate telemetry file.

## Summarize one workflow

Feed one complete `cli_timing` JSON object per line to `timing-summary` on stdin:

```bash
node "$C" timing-summary < timing-only.ndjson
```

Input is limited to 256 records and 256 KiB. The command rejects unknown fields,
full action responses, invalid metadata, mixed/missing workflow UUIDs and duplicate
timing UUIDs. It performs no gateway or device request and writes no files. Its
summary reports CLI duration sums, phase sums, observed call interval union,
wall span, overlapping call time, outcomes and uncovered inter-call gaps. Input
records are agent-side measurements, not cryptographically attested events.

Gaps remain unattributed. They may include model/image processing, transport,
scheduling, commentary or other work; the summary does not label them as model
inference. Overlapping calls are counted once in the wall interval union, while
phase and CLI sums remain per-call totals. Wall-clock intervals with an end before
start or a difference from monotonic duration greater than one second are flagged;
wall span, union, overlap and gaps then return `null`. Clock changes smaller than
that tolerance may affect wall intervals. Comparing spans between machines requires
independent clock alignment. Missing calls cannot be detected from these records.
