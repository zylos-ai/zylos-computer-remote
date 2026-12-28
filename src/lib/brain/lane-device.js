// Device adapter for the Brain over the agent lane's own `execute()` (the same
// path as POST /v1/execute). Element actions use the existing `element: i`
// addressing (compact-observe ElementIndex: stale indices are refused locally
// with nothing sent). Keys / pointer actions go through bound act_window with
// a fresh observation_id, so input can never land in another window.
import { makeMapping } from './coords.js';

const STALE_CODES = new Set(['stale_element_index', 'stale_ref', 'stale_target', 'stale_observation', 'stale_handle', 'element_not_found']);
const AX_LIMITS = { max_depth: 12, max_nodes: 256 };

function fail(code) { return Object.assign(new Error(code), { code }); }

/** Classify an execute() result into a Brain receipt. Unknown == possibly delivered. */
export function classifyReceipt(r) {
  const b = r?.body || {};
  const code = typeof b.error === 'string' ? b.error : b.error?.code;
  const notSent = b.executed === 0 && (b.dispatch_state === 'not_sent' || b.delivery_state === 'not_sent'
    || b.execution?.delivery_state === 'not_sent' || b.rejected_locally === true || b.failure_origin === 'gateway_precheck');
  const base = { status_code: r?.status_code ?? null, executed: Number.isInteger(b.executed) ? b.executed : null, error_code: code || null, call_id: b.call_id || null };
  if (r?.status_code === 200 && b.status === 'ok') return { ...base, delivery: 'delivered' };
  if (r?.status_code === 429 || code === 'rate_limited') return { ...base, delivery: 'rate_limited' };
  if (code === 'device_timeout') return { ...base, delivery: 'unknown' };
  if (STALE_CODES.has(code) && b.executed === 0 && b.execution?.delivery_state !== 'uncertain') return { ...base, delivery: 'stale' };
  if (notSent || (b.executed === 0 && r?.status_code >= 400 && r?.status_code < 500 && b.execution?.delivery_state !== 'uncertain' && b.execution?.delivery_state !== 'unknown')) return { ...base, delivery: 'not_sent' };
  return { ...base, delivery: 'unknown' };
}

function snapshotObs(s, at) {
  return { at, snapshot_id: s.snapshot_id ?? null, target: s.target || {}, nodes: s.nodes, complete: s.complete !== false };
}

export function createLaneDevice({ execute, device, target, now = Date.now }) {
  let handle = null, handleInfo = null;
  const run = (actions, extra = {}) => execute({ device, action: 'computer.batch',
    params: { actions, screenshot_after: false, target_app: target.bundle_id, interaction_policy: 'background_preferred', ...extra } });

  async function bind() {
    if (handle) return handle;
    const r = await run([{ type: 'get_window', bundle_id: target.bundle_id, ...(Number.isInteger(target.window_id) ? { window_id: target.window_id } : {}),
      ...(Number.isInteger(target.pid) ? { pid: target.pid } : {}) }]);
    const h = r.body?.window_handle;
    const identity = h?.target ?? h;
    if (r.status_code !== 200 || r.body?.status !== 'ok' || typeof h?.handle !== 'string') throw fail(`bind_failed:${r.body?.error?.code || r.body?.error || r.status_code}`);
    if (identity.bundle_id !== target.bundle_id) throw fail('window_changed');
    for (const key of ['pid', 'window_id']) {
      if (target[key] !== undefined && identity[key] !== target[key]) throw fail('window_changed');
    }
    handle = h.handle; handleInfo = { pid: identity.pid, window_id: identity.window_id };
    return handle;
  }

  function stamp(obs) {
    const st = obs.target || {};
    // AX snapshots use an AX window id; the bound handle uses a CGWindowID.
    const cgWindowId = st.cg_window_id ?? (Number.isInteger(st.window_id) ? st.window_id : null);
    if ((st.bundle_id != null && st.bundle_id !== target.bundle_id) ||
        (st.pid != null && st.pid !== handleInfo.pid) ||
        (cgWindowId != null && cgWindowId !== handleInfo.window_id)) {
      handle = null;
      throw fail('window_changed');
    }
    obs.target = { ...st, bundle_id: target.bundle_id, pid: handleInfo.pid, window_id: handleInfo.window_id };
    obs.device_id = device;
    return obs;
  }

  async function observeWindow() {
    const h = await bind();
    const r = await run([{ type: 'observe_window', handle: h }]);
    if (r.status_code !== 200 || r.body?.status !== 'ok') { if (r.body?.error?.code === 'stale_handle') handle = null; throw fail(`observe_window_failed:${r.body?.error?.code || r.body?.error || r.status_code}`); }
    const observation = r.body.observation || {};
    if (observation.target && (observation.target.window_id !== handleInfo.window_id ||
        observation.target.pid !== handleInfo.pid || observation.target.bundle_id !== target.bundle_id)) throw fail('window_changed');
    return observation;
  }

  return {
    async observe({ image }) {
      const r = await run([{ type: 'ax_snapshot', bundle_id: target.bundle_id, ...(Number.isInteger(target.pid) ? { pid: target.pid } : {}), ...AX_LIMITS }]);
      const s = r.body?.ax_snapshot;
      if (r.status_code !== 200 || r.body?.status !== 'ok' || !Array.isArray(s?.nodes)) throw fail(`ax_snapshot_failed:${r.body?.error?.code || r.body?.error || r.status_code}`);
      const obs = snapshotObs(s, now());
      // Stamp device + window identity from the bound handle so every dispatch can be checked against it.
      await bind();
      stamp(obs);
      if (!image) return obs;
      const o = await observeWindow();
      const shot = o.screenshot;
      if (o.visual_actionable === true && typeof o.observation_id === 'string' && o.observation_id && shot?.b64) {
        obs.at = now();
        const geometry = o.geometry || o.target?.geometry || o.window?.geometry || null;
        obs.image = { b64: shot.b64, mime: shot.mime || 'image/png', width: shot.width, height: shot.height };
        obs.observation_id = o.observation_id;
        obs.mapping = makeMapping({ image_width: shot.width, image_height: shot.height, image_to_window: o.image_to_window,
          screenshot_scale: shot.scale ?? o.scale, window_width: geometry?.width, window_height: geometry?.height });
      } else obs.image_error = 'no_actionable_screenshot';
      return obs;
    },

    async act(step, obs, signal) {
      if (step.kind === 'element') {
        const a = step.op === 'press' ? { type: 'click', element: step.element, snapshot_id: step.snapshot_id }
          : step.op === 'type' ? { type: 'type', element: step.element, snapshot_id: step.snapshot_id, text: step.text }
            : { type: 'ax_set_value', element: step.element, snapshot_id: step.snapshot_id, value: step.value };
        if (step.snapshot_id === null || step.snapshot_id === undefined) delete a.snapshot_id;
        const r = await run([a]);
        const receipt = classifyReceipt(r);
        const post = r.body?.post_ax_snapshot;
        if (receipt.delivery === 'delivered' && Array.isArray(post?.nodes)) { const p = snapshotObs(post, now()); try { receipt.post = handleInfo ? stamp(p) : p; } catch { receipt.post = p; } }
        return receipt;
      }
      // Keys and pointer actions: bound to the locked window through act_window.
      let observationId = step.observation_id, point = step;
      try {
        if (!observationId) {
          const o = await observeWindow();
          observationId = o.observation_id;
          if (step.at === 'window_center') {
            const g = o.geometry || o.target?.geometry;
            if (!g?.width || !g?.height) return { delivery: 'not_sent', error_code: 'no_window_geometry' };
            point = { ...step, x: Math.floor(g.width / 2), y: Math.floor(g.height / 2) };
          }
        }
      } catch (e) { return { delivery: 'not_sent', error_code: e.code || 'observe_failed' }; }
      if (typeof observationId !== 'string' || !observationId) return { delivery: 'not_sent', error_code: 'no_observation_id' };
      const action = step.kind === 'key' ? { type: 'press', key: step.key }
        : step.op === 'click' ? { type: 'click', x: point.x, y: point.y }
          : { type: 'scroll', x: point.x, y: point.y, delta_x: step.delta_x, delta_y: step.delta_y };
      if (signal?.aborted) return { delivery: 'not_sent', error_code: 'stopped_by_user' };
      const r = await run([{ type: 'act_window', handle, observation_id: observationId, action }]);
      return classifyReceipt(r);
    },
  };
}
