// Only fixed, bounded selected-source proof leaves the native capture boundary.
// No titles, app labels, paths, URLs, images or unrelated window identities.
const bad = () => Object.assign(new Error('Masked screenshot scene proof is malformed'), { code: 'capture_failed' });
const index = value => Number.isInteger(value) && value >= 0 && value < 4096;
const positive = value => Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
const windowID = value => Number.isInteger(value) && value > 0 && value <= 0xffffffff;
const coordinate = value => Number.isFinite(value) && Math.abs(value) <= 1e7;

export function maskedCaptureMetadata(value) {
  if (value === undefined) return null; // Older helper has no new scene proof.
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.backend !== 'authorized_window_composite'
    || value.order_source !== 'cg_onscreen_only_front_to_back'
    || value.membership_source !== 'cg_all_windows_identity_only'
    || value.relative_order_proof !== 'cg_above_including_each_selected_source'
    || value.scene_assurance !== 'sampled_not_atomic'
    || value.content_freshness_verified !== false || value.unmasked_display_equivalence !== false
    || !Number.isInteger(value.source_count) || value.source_count < 0 || value.source_count > 4096
    || value.sources_truncated !== (value.source_count > 64)
    || !Array.isArray(value.sources) || value.sources.length !== Math.min(value.source_count, 64)) throw bad();
  let previous = -1;
  const seen = new Set();
  const sources = value.sources.map(source => {
    const frame = source?.frame;
    if (!source || !windowID(source.window_id) || !positive(source.pid)
      || !index(source.on_screen_rank) || source.on_screen_rank <= previous
      || !index(source.inventory_index_not_order) || !Number.isInteger(source.layer) || Math.abs(source.layer) > 0x7fffffff
      || source.on_current_space !== true || seen.has(source.window_id)
      || !frame || !['x','y','width','height'].every(key => coordinate(frame[key])) || frame.width <= 0 || frame.height <= 0) throw bad();
    seen.add(source.window_id); previous = source.on_screen_rank;
    return { window_id: source.window_id, pid: source.pid, on_screen_rank: source.on_screen_rank,
      inventory_index_not_order: source.inventory_index_not_order, layer: source.layer, on_current_space: true,
      frame: { x: frame.x, y: frame.y, width: frame.width, height: frame.height } };
  });
  return { backend: value.backend, order_source: value.order_source, membership_source: value.membership_source,
    relative_order_proof: value.relative_order_proof, scene_assurance: value.scene_assurance,
    content_freshness_verified: false, unmasked_display_equivalence: false,
    source_count: value.source_count, sources_truncated: value.sources_truncated, sources };
}
