import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { summarize } from '../scripts/failure-report.js';

const start = '2026-12-07', end = '2026-12-14', version = '0.1.17';
const stamp = Date.parse(start + 'T00:00:00+08:00');
const row = (status, code, time = stamp) => ({ recorded_at_ms: time, call_id: randomUUID(), status,
  actions: [{type:'get_window', value:'PRIVATE'}], error_code:code });
const line = (call, v = version) => 'test diagnostic ' + JSON.stringify({
  event:'execute_result', call_id:call.call_id, client_version:v, message:'PRIVATE'
});

test('UTC+8 inclusive start, exclusive end, diagnostic joins fail closed and output excludes content', async () => {
  const calls = [row('ok'), row('error','ambiguous_target'), row('paused','cancelled'),
    row('ok'), row('ok'), row('ok'), row('ok', null, stamp-1),
    row('ok',null, Date.parse(end+'T00:00:00+08:00')), row('error','PRIVATE')];
  const lines = ['malformed diagnostic {', ...calls.filter((_,i)=>i!==3&&i!==4).map(c=>line(c)),
    line(calls[4],'0.1.16'), line(calls[5],'0.1.16')];
  const result = await summarize(calls,lines,start,end,version);
  assert.equal(result.retained,7);
  assert.equal(result.matched,4);
  assert.equal(result.otherVersion,1);
  assert.equal(result.unattributed,2);
  assert.equal(result.counts.paused,1);
  assert.equal(result.counts.error,2);
  assert.equal(result.nonOkPercent,75);
  assert.equal(result.reasons['error/ambiguous_target/get_window'],1);
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE|call_id/);
});

test('missing data gives no rate and invalid periods are rejected', async () => {
  assert.equal((await summarize([],[],start,end,version)).nonOkPercent,null);
  await assert.rejects(summarize([],[],end,start,version));
  await assert.rejects(summarize([],[],'2026-02-31',end,version));
  await assert.rejects(summarize([],[],start,end,'PRIVATE'));
});
