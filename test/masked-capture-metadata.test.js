import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskedCaptureMetadata } from '../src/lib/masked-capture-metadata.js';
import { interpretExecute } from '../src/lib/actions.js';

function proof() {
  return { backend: 'authorized_window_composite', order_source: 'cg_onscreen_only_front_to_back',
    membership_source: 'cg_all_windows_identity_only', relative_order_proof: 'cg_above_including_each_selected_source',
    scene_assurance: 'sampled_not_atomic', content_freshness_verified: false, unmasked_display_equivalence: false,
    source_count: 2, sources_truncated: false, sources: [
      { window_id: 2, pid: 20, on_screen_rank: 1, inventory_index_not_order: 12, layer: 0, on_current_space: true, frame: { x: 0, y: 0, width: 10, height: 10 } },
      { window_id: 1, pid: 10, on_screen_rank: 3, inventory_index_not_order: 2, layer: 0, on_current_space: true, frame: { x: 0, y: 0, width: 10, height: 10 } },
    ] };
}

test('masked capture forwards only bounded selected scene proof and keeps all-space index distinct from rank', () => {
  const value = proof(); value.title = 'PRIVATE_TITLE'; value.sources[0].path = 'PRIVATE_PATH';
  const clean = maskedCaptureMetadata(value);
  assert.equal(clean.sources[0].on_screen_rank, 1);
  assert.equal(clean.sources[0].inventory_index_not_order, 12);
  assert.equal(clean.scene_assurance, 'sampled_not_atomic');
  assert.equal(clean.content_freshness_verified, false);
  assert.equal(clean.unmasked_display_equivalence, false);
  assert.doesNotMatch(JSON.stringify(clean), /PRIVATE/);
  assert.equal(maskedCaptureMetadata(undefined), null);
});

test('malformed, unbounded, contradictory and misleading capture proof is refused', () => {
  const changes = [
    value => { value.order_source = 'cg_all_windows_front_to_back'; },
    value => { value.content_freshness_verified = true; },
    value => { value.unmasked_display_equivalence = true; },
    value => { value.sources[1].on_screen_rank = 0; },
    value => { value.sources[1].window_id = 2; },
    value => { value.sources[0].on_current_space = false; },
    value => { value.source_count = 5000; },
    value => { value.sources[0].frame.width = Infinity; },
    value => { value.sources[0].pid = 0; },
    value => { value.sources_truncated = true; },
  ];
  for (const change of changes) {
    const value = proof(); change(value);
    assert.throws(() => maskedCaptureMetadata(value), error => error.code === 'capture_failed');
  }
});

test('source proof bounds include 64/65/4096 and full uint32 window IDs', () => {
  for (const count of [0, 64, 65, 4096]) {
    const value = proof();
    value.source_count = count; value.sources_truncated = count > 64;
    value.sources = Array.from({ length: Math.min(count, 64) }, (_, i) => ({ ...proof().sources[0],
      window_id: 0xffffffff - i, on_screen_rank: i, inventory_index_not_order: 4095 - i }));
    assert.equal(maskedCaptureMetadata(value).sources.length, Math.min(count, 64));
  }
  for (const id of [0, -1, 0x100000000, 1.5]) {
    const value = proof(); value.sources[0].window_id = id;
    assert.throws(() => maskedCaptureMetadata(value));
  }
  for (const mutate of [v => v.sources.pop(), v => v.sources.push(v.sources[0]),
    v => v.sources[0].on_screen_rank = 4096, v => v.sources[0].inventory_index_not_order = -1,
    v => v.sources[0].frame.height = 0, v => v.sources[0].frame.x = NaN,
    v => v.sources[0].pid = 0x80000000]) {
    const value = proof(); mutate(value); assert.throws(() => maskedCaptureMetadata(value));
  }
});


test('execute preserves sanitized top-level and nested proof and refuses before writing any image', () => {
  const value = proof(); value.title = 'PRIVATE'; value.sources[0].url = 'PRIVATE';
  const shot = { b64: 'AA==', width: 10, height: 10, capture_metadata: value };
  let saves = 0;
  const save = () => { saves++; return 'owned.png'; };
  const envelope = { status_code: 200, body: { status: 'ok', screenshot: shot, observation: { screenshot: shot } } };
  const out = interpretExecute(envelope, { save });
  assert.equal(saves, 2);
  assert.deepEqual(out.screenshot.capture_metadata, maskedCaptureMetadata(value));
  assert.deepEqual(out.observation.screenshot.capture_metadata, maskedCaptureMetadata(value));
  assert.doesNotMatch(JSON.stringify(out), /PRIVATE/);
  saves = 0;
  envelope.body.observation.screenshot = { ...shot, capture_metadata: { ...value, source_count: 65 } };
  assert.throws(() => interpretExecute(envelope, { save }), { code: 'capture_failed' });
  assert.equal(saves, 0);
});

test('execute relays app stream provenance and keeps input receipts if post-action capture fails', () => {
  const save = () => 'app.png';
  const screenshot = { b64: 'AA==', width: 10, height: 10, capture_source: 'app_stream' };
  const render = body => interpretExecute({ status_code: 200, body: { status: 'ok', ...body } }, { save });
  const captured = render({ screenshot: { ...screenshot, app: 'com.example.editor' } });
  assert.equal(captured.screenshot.capture_source, 'app_stream');
  assert.equal(render({ screenshot }).screenshot.capture_source, undefined);
  assert.equal(render({ screenshot: { ...screenshot, app: 'com.example.editor', capture_source: 'unknown' } })
    .screenshot.capture_source, undefined);
  assert.equal(captured.screenshot_error, undefined);

  const receipt = { type: 'act_window', mechanism: 'AXPress', delivery_state: 'sent' };
  const failed = render({ executed: 1, action_results: [receipt],
    screenshot_error: { code: 'window_not_found', message: 'PRIVATE' } });
  assert.equal(failed.executed, 1);
  assert.deepEqual(failed.action_results, [receipt]);
  assert.deepEqual(failed.screenshot_error, { code: 'window_not_found' });
  assert.equal(failed.screenshot, undefined);
});

test('execute reports capture failure without relaying invalid error codes', () => {
  const render = code => interpretExecute({
    status_code: 200,
    body: { status: 'ok', executed: 1, screenshot_error: { code, message: 'PRIVATE' } },
  }, { save: () => assert.fail('no screenshot to save') });

  for (const code of ['ECONNRESET', 'a'.repeat(65), 12, '', 'capture_failed\n', undefined]) {
    const result = render(code);
    assert.equal(result.executed, 1);
    assert.deepEqual(result.screenshot_error, { code: 'capture_failed' });
  }
  const longestValidCode = 'a'.repeat(64);
  assert.deepEqual(render(longestValidCode).screenshot_error, { code: longestValidCode });
});
