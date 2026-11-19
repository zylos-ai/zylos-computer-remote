// Shared explicit semantic page intent. Keep byte-identical in the desktop,
// gateway and CLI. Page actions never adapt pixel scrolls or select a fallback.
export const AX_SCROLL_PAGE_CAPABILITY = 'ax_scroll_page_v1';
export const AX_PAGE_ACTIONS = Object.freeze([
  'scroll_up_by_page', 'scroll_down_by_page', 'scroll_left_by_page', 'scroll_right_by_page',
]);
export const isAxPageAction = action => AX_PAGE_ACTIONS.includes(action);
export function validateAxPageRequest(request) {
  if (request?.type !== 'ax_action' || !isAxPageAction(request.action)) return;
  if (typeof request.ref !== 'string' || !request.ref) throw Object.assign(new Error('ax_action page action needs ref'), { status: 400 });
  // One explicitly selected page. Never silently discard a caller's amount,
  // pixel point, repeat count, route selection or other semantic intent.
  const allowed = ['type', 'ref', 'action', 'bundle_id', 'pid', 'window_id', 'expect'];
  if (request.bundle_id !== undefined && (typeof request.bundle_id !== 'string' || !request.bundle_id)) throw Object.assign(new Error('AX page bundle_id must be non-empty'), { status: 400 });
  for (const field of ['pid', 'window_id']) {
    if (request[field] !== undefined && (!Number.isSafeInteger(request[field]) || request[field] <= 0)) throw Object.assign(new Error('AX page ' + field + ' must be positive'), { status: 400 });
  }
  for (const field of Object.keys(request)) {
    if (!allowed.includes(field)) throw Object.assign(new Error('Unsupported AX page action field: ' + field), { status: 400 });
  }
}
export function requiredSemanticActionCapabilities(actions) {
  return actions.some(a => a?.type === 'ax_action' && isAxPageAction(a.action)) ? [AX_SCROLL_PAGE_CAPABILITY] : [];
}

export function semanticPageEvidence(action, value) {
  if (!isAxPageAction(action)) return null;
  const direction = action.slice(7, -8);
  const native = 'AXScroll' + direction[0].toUpperCase() + direction.slice(1) + 'ByPage';
  if (value?.unit !== 'page' || value.count !== 1 || value.direction !== direction
    || value.requested_action !== action || value.native_action !== native
    || value.targeting !== 'validated_semantic_reference_ancestry' || value.native_events_posted !== 0
    || value.automatic_fallback !== false || value.automatic_replay_allowed !== false || value.effect !== 'unverified') return null;
  return { unit: 'page', count: 1, direction, requested_action: action, native_action: native,
    targeting: 'validated_semantic_reference_ancestry', native_events_posted: 0,
    automatic_fallback: false, automatic_replay_allowed: false, effect: 'unverified' };
}
