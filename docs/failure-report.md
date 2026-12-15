# Weekly Computer Use failure report

Run this locally on the Agent host with read access to the existing Remote operation history and diagnostic log. Pass the two file paths explicitly. For example, with the default data directory and a seven-day reporting window, use

```sh
base="$HOME/zylos/components/computer-remote"
node scripts/failure-report.js 2026-12-07 2026-12-14 0.1.17 \
  "$base/operation-history/calls.json" "$base/logs/out.log"
```

Rotated siblings of the log (`out.log.1`, `out.log.2.gz`, pm2-logrotate `out__<date>.log[.gz]`) are read automatically; further log paths can be appended. The same result line in several files counts once.

The first date is inclusive and the second is exclusive, both at midnight UTC+8. The script reads the supplied files locally and prints aggregates. Share the counts only. Keep both input files private.

- Each retained history record is one call, including a multi-action batch. The version comes from the execute_result diagnostic with the same call ID. A missing version, conflicting matches or no matching result counts as unattributed. History records with the same call ID count once (`duplicateRecords`). Unattributed calls are listed separately under `unmatched` (`no_result`, `conflicting_versions`, `unknown_version` and their own status/code/action breakdown) and never enter the main rate. The installed version today does not determine the version for an earlier call.
- The denominator is matched calls for the requested release. Non-OK includes errors, pauses, denials, policy blocks, missing grants and unknown status. Review the separate counts before interpreting the rate as a reliability signal. An empty denominator returns null.
- The breakdown uses the action type only for a single-action request. A batch may fail after partial execution, so the report does not attribute its failure to the first action.
- Retention limits, logs deleted by rotation, calls rejected before dispatch and file operations can reduce coverage. Check the unattributed and other-version counts. For a before/after comparison use the same machine, comparable workload and matching coverage. Separate fixture traffic from routine work at collection time. No routine writes or input replay are required to run the report.
