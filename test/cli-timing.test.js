import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { CliTiming, timingOptions, validateTimingRecord, summarizeTiming, readTimingSummary, TIMING_PHASES } from '../scripts/cli-timing.js';
import { ROOT } from './helpers.js';
const run = promisify(execFile);
const workflow = 'b76cc326-8ec7-4d3c-8360-5bc3bb37ba47';
const record = (start, end, id, extra = {}) => ({ schema: 1, source: 'agent_cli', timing_id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(id).padStart(12,'0')}`,
  workflow_id: workflow, call_id: null, command: 'act', outcome: 'success', started_at_ms: start, finished_at_ms: end,
  elapsed_ms: end-start, request_count: 1, phase_ms: Object.fromEntries(TIMING_PHASES.map(k => [k, 0])), ...extra });

test('monotonic phases include thrown and rejected work while wall drift is explicit', async () => {
  let now = 0, wall = 1000;
  const timer = new CliTiming({ now: () => now, wall: () => wall });
  assert.throws(() => timer.measure('request_prepare', () => { now += 3; throw new Error('fixture'); }));
  await assert.rejects(timer.measureAsync('http_to_headers', async () => { now += 40; throw new Error('fixture'); }));
  wall = 900;
  const r = timer.record('act', workflow, 'transport_or_usage_error');
  assert.equal(r.phase_ms.request_prepare, 3); assert.equal(r.phase_ms.http_to_headers, 40);
  assert.equal(r.elapsed_ms, 43); assert.equal(r.finished_at_ms, 900);
  assert.equal(summarizeTiming([r]).clock_anomaly_records, 1);
  assert.equal(summarizeTiming([r]).intercall_gap_ms, null);
});

test('summary accounts union/gaps/overlap without double counting or invented attribution', () => {
  const summary = summarizeTiming([record(100,200,1), record(150,180,2), record(250,350,3)]);
  assert.equal(summary.wall_span_ms, 250); assert.equal(summary.observed_call_union_ms, 200);
  assert.equal(summary.elapsed_cli_sum_ms, 230); assert.equal(summary.intercall_gap_ms, 50);
  assert.equal(summary.overlapping_call_ms, 30);
  assert.equal(summary.attribution.pure_network_ms, null);
  assert.equal(summary.attribution.model_inference_ms, null);
  assert.equal(summary.attribution.intercall_gap, 'unattributed');
});

test('summary rejects payloads, freeform identifiers, mismatched workflows and duplicate calls', async () => {
  const good = record(100,200,1);
  assert.equal(validateTimingRecord(good), good);
  for (const value of [{ ...good, text: 'private fixture' }, { ...good, workflow_id: '/private/path' },
    { ...good, phase_ms: { ...good.phase_ms, user_text: 123 } }, { ...good, command: 'private-title' },
    { ...good, elapsed_ms: Infinity }, { ...good, call_id: '/private/path' }]) {
    assert.throws(() => validateTimingRecord(value), { code: 'invalid_timing_metadata' });
  }
  assert.throws(() => summarizeTiming([good,good]));
  assert.throws(() => summarizeTiming([good,{...record(250,350,2), workflow_id:'aaaaaaaa-aaaa-4aaa-8aaa-000000000000'}]));
  assert.throws(() => summarizeTiming([{...good,workflow_id:null}]));
  assert.throws(() => summarizeTiming(Array.from({length:257},(_,i) => record(i*2,i*2+1,i))));
  await assert.rejects(readTimingSummary(Readable.from(['x'.repeat(256*1024+1)])), { code:'invalid_timing_metadata' });
  await assert.rejects(readTimingSummary(Readable.from(['{"private":"fixture"}\n'])), { code:'invalid_timing_metadata' });
  const streamed = await readTimingSummary(Readable.from([JSON.stringify(good)+'\n']));
  assert.equal(streamed.records,1);
  assert.deepEqual(timingOptions({timing:true}), {enabled:true,workflow:null});
  assert.throws(() => timingOptions({timingWorkflow:''}));
});

test('real CLI opt-in measures delayed HTTP, large screenshot processing and safe output; default unchanged', async t => {
  const dir = mkdtempSync(join(tmpdir(),'cr-timing-'));
  writeFileSync(join(dir,'agent.token'),'fixture-token',{mode:0o600});
  let requests = 0;
  const server = createServer(async (req,res) => {
    requests++;
    for await (const _chunk of req) { /* consume */ }
    await new Promise(r => setTimeout(r,35));
    res.writeHead(200,{'Content-Type':'application/json'}); res.flushHeaders();
    await new Promise(r => setTimeout(r,35));
    res.end(JSON.stringify({device_id:'fixture-device',status_code:200,body:{status:'ok',executed:1,
      call_id:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      observation:{ screenshot:{ b64:Buffer.alloc(256*1024,7).toString('base64'), width:10,height:10 },
        private_title:'owner-private-fixture-title', ax:{nodes:[]} }}}));
  });
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  t.after(() => new Promise(r => server.close(r)));
  const env = {...process.env,COMPUTER_REMOTE_DATA_DIR:dir,COMPUTER_REMOTE_SHOT_DIR:join(dir,'shots'),COMPUTER_REMOTE_AGENT_URL:`http://127.0.0.1:${server.address().port}`};
  const args = [join(ROOT,'scripts/computer.js'),'act','[{"type":"observe_window","handle":"fixture"}]','--no-screenshot'];
  const plain = await run(process.execPath,args,{env});
  assert.equal(JSON.parse(plain.stdout).cli_timing,undefined); assert.equal(plain.stderr,'');
  const timed = await run(process.execPath,[...args,'--timing-workflow',workflow],{env});
  const result=JSON.parse(timed.stdout), timing=result.cli_timing;
  validateTimingRecord(timing);
  assert.equal(timing.workflow_id,workflow); assert.equal(timing.request_count,1);
  assert.ok(timing.phase_ms.http_to_headers >= 30); assert.ok(timing.phase_ms.response_decode >= 30);
  assert.ok(timing.phase_ms.result_processing > 0); assert.ok(timing.phase_ms.serialization_preflight > 0);
  assert.ok(timing.elapsed_ms >= timing.phase_ms.http_to_headers + timing.phase_ms.response_decode);
  assert.equal(timing.call_id,'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  const safe=JSON.stringify(timing);
  for (const forbidden of ['owner-private-fixture-title','fixture-token','fixture-device',dir,'base64','screenshot']) assert.ok(!safe.includes(forbidden));
  // UUIDs may legitimately contain the hex substring b64; only a payload key
  // violates this assertion.
  assert.doesNotMatch(safe, /"b64"\s*:/);
  assert.doesNotMatch('{"timing_id":"a4391e85-ca10-498f-b646-1393fec222e4"}', /"b64"\s*:/);
  assert.match('{"b64":"fixture-payload"}', /"b64"\s*:/);
  assert.equal(timed.stderr,'');
  let rejected;
  try { await run(process.execPath,[...args,'--timing-workflow','private-label'],{env}); } catch(e) { rejected=e; }
  assert.equal(JSON.parse(rejected.stderr).code,'invalid_timing_metadata'); assert.equal(requests,2);
  let invalid;
  try { await run(process.execPath,[join(ROOT,'scripts/computer.js'),'act','invalid-json','--timing'],{env}); } catch(e) { invalid=e; }
  const failed=JSON.parse(invalid.stderr);
  assert.equal(failed.cli_timing.outcome,'transport_or_usage_error'); assert.equal(failed.cli_timing.request_count,0);
  const summary = await new Promise((resolve,reject) => {
    const child=execFile(process.execPath,[join(ROOT,'scripts/computer.js'),'timing-summary'],{env},(err,stdout,stderr) => err?reject(new Error(stderr)):resolve(JSON.parse(stdout)));
    child.stdin.end(JSON.stringify(timing)+'\n');
  });
  assert.equal(summary.records,1); assert.equal(summary.workflow_id,workflow);
});
