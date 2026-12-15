// Compact observation + element-index addressing (cu-speedup phase 1).
//
// The Mac already returns AX snapshots with opaque `ref`s and runs batches
// stop-on-first-failure. What costs latency on the agent side is (1) reading a
// full-size PNG after every step and (2) parsing bulky snapshot JSON to find a
// ref. This module lets the gateway:
//   - render the latest AX snapshot as numbered compact text ([i] role "name"),
//   - resolve `element: i` in later actions to that snapshot's ref,
//   - summarize what changed between two snapshots of the same session,
//   - optionally append one read-only ax_snapshot to a batch (post_state:"ax").
// Index i is the node's position in snapshot.nodes, so it is identical whether
// the agent read compact text or the raw nodes array. Refs stay validated on
// the Mac (stale_ref / stale_target), so an index can never bypass checks.

export const SCREENSHOT_OPTIONS_CAPABILITY = 'screenshot_options_v1';
export const POST_STATE_SNAPSHOT = Object.freeze({ type: 'ax_snapshot', max_depth: 12, max_nodes: 256 });
const NOISE_ROLES = new Set(['AXGroup', 'AXUnknown', 'AXSplitGroup', 'AXLayoutArea', 'AXLayoutItem', 'AXScrollArea', 'AXSplitter']);
const MAX_TEXT = 60;
const MAX_CHANGE_LINES = 24;

function bad(message, code = 'invalid_actions') { return Object.assign(new Error(message), { status: 400, code }); }

// Rejected by this gateway before dispatch: nothing reached the Mac.
export const STALE_INDEX_HINT = 'Rejected locally by the gateway (stale element index); nothing was sent to the Mac. Observe again (ax_snapshot or --observe ax) and use the new numbers. Do not replay automatically.';
function stale(message) { return Object.assign(new Error(`${message}. ${STALE_INDEX_HINT}`), { status: 409, code: 'stale_element_index' }); }

function clip(v) {
  if (v === undefined || v === null || v === '') return '';
  if (typeof v === 'object') v = v.value ?? '';
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s;
}

function nodeName(n) { if (n?.is_secure) return ""; return clip(n?.title) || clip(n?.label) || clip(n?.description) || clip(n?.placeholder); }

function nodeLine(n, i) {
  const role = String(n?.role || '?').replace(/^AX/, '');
  const name = nodeName(n);
  const value = n?.is_secure ? '' : clip(n?.value);
  const flags = [];
  if (n?.enabled === false) flags.push('disabled');
  if (n?.focused === true) flags.push('focused');
  if (n?.selected === true) flags.push('selected');
  if (n?.checked === true) flags.push('checked');
  if (n?.is_secure) flags.push('secure');
  return `[${i}] ${role}${n?.subrole ? `/${String(n.subrole).replace(/^AX/, '')}` : ''}${name ? ` "${name}"` : ''}${value && value !== name ? ` =${JSON.stringify(value)}` : ''}${flags.length ? ` (${flags.join(',')})` : ''}`;
}

function interesting(n) {
  return !NOISE_ROLES.has(n?.role) || !!nodeName(n) || !!clip(n?.value) || n?.focused === true;
}

// Desktop annotates nodes with parent_index / window_node_index (older
// builds: window_index; the new name wins when both are present), positions in the
// same nodes array). When present, rebuild the real tree so a button never
// appears under an unrelated menu just because BFS order put it there.
function windowNodeIndex(n) {
  return Number.isInteger(n?.window_node_index) ? n.window_node_index : Number.isInteger(n?.window_index) ? n.window_index : null;
}

function hasTreeIndexes(nodes) {
  return nodes.some(n => Number.isInteger(n?.parent_index) || windowNodeIndex(n) !== null);
}

function treeOrder(nodes) {
  const children = nodes.map(() => []);
  const roots = [];
  nodes.forEach((n, i) => {
    const p = n?.parent_index;
    // Parents always precede children in the transport order; anything else is untrusted.
    if (Number.isInteger(p) && p >= 0 && p < i) children[p].push(i); else roots.push(i);
  });
  // Group by window: nodes outside any window (menu bar) first, then each
  // window's subtree; original order within a group.
  const windowOf = i => windowNodeIndex(nodes[i]) ?? -1;
  const byWindow = list => [...list].sort((a, b) => windowOf(a) - windowOf(b) || a - b);
  const order = [];
  const visit = (i, depth) => {
    const shown = interesting(nodes[i]);
    if (shown) order.push([i, Math.min(16, depth)]);
    for (const c of byWindow(children[i])) visit(c, shown ? depth + 1 : depth);
  };
  byWindow(roots).forEach(i => visit(i, 0));
  return order;
}

function truncationNote(snapshot) {
  if (snapshot?.complete !== false) return '';
  const parts = [];
  if (typeof snapshot.incomplete_reason === 'string' && snapshot.incomplete_reason) parts.push(`reason=${snapshot.incomplete_reason}`);
  if (Number.isInteger(snapshot.nodes_pending)) parts.push(`nodes_pending=${snapshot.nodes_pending}`);
  const limits = snapshot.limits || {};
  if (Number.isInteger(limits.max_nodes)) parts.push(`max_nodes=${limits.max_nodes}`);
  if (Number.isInteger(limits.max_depth)) parts.push(`max_depth=${limits.max_depth}`);
  return parts.length ? ` (truncated: ${parts.join(' ')})` : ' (truncated)';
}

/** Numbered, indented text for an AX snapshot. Noise containers without text are elided (their index is still valid). */
export function renderAxCompact(snapshot) {
  const nodes = Array.isArray(snapshot?.nodes) ? snapshot.nodes : [];
  const lines = [];
  if (hasTreeIndexes(nodes)) {
    for (const [i, depth] of treeOrder(nodes)) lines.push(`${'  '.repeat(depth)}${nodeLine(nodes[i], i)}`);
  } else {
    nodes.forEach((n, i) => {
      if (!interesting(n)) return;
      const depth = Number.isInteger(n?.depth) ? Math.max(0, Math.min(16, n.depth)) : 0;
      lines.push(`${'  '.repeat(depth)}${nodeLine(n, i)}`);
    });
  }
  const t = snapshot?.target || {};
  const head = `# ax snapshot${snapshot?.snapshot_id !== undefined ? ` ${snapshot.snapshot_id}` : ''}${t.bundle_id ? ` app=${t.bundle_id}` : ''} nodes=${nodes.length}${truncationNote(snapshot)}`;
  return [head, ...lines].join('\n');
}

function keyOf(n) { return `${n?.role || ''}|${nodeName(n)}|${n?.is_secure ? '' : clip(n?.value)}|${n?.enabled === false ? 0 : 1}${n?.focused ? 'f' : ''}${n?.selected ? 's' : ''}`; }

/** Multiset diff between two snapshots: what appeared / disappeared / changed text. */
export function diffAx(prevNodes, nextNodes) {
  const count = new Map();
  for (const n of prevNodes) count.set(keyOf(n), (count.get(keyOf(n)) || 0) + 1);
  const added = [];
  for (const [i, n] of nextNodes.entries()) {
    const k = keyOf(n); const c = count.get(k) || 0;
    if (c > 0) count.set(k, c - 1); else if (interesting(n)) added.push(`+ ${nodeLine(n, i)}`);
  }
  const removed = [];
  const left = new Map(count);
  for (const n of prevNodes) {
    const k = keyOf(n); const c = left.get(k) || 0;
    if (c > 0) { left.set(k, c - 1); if (interesting(n)) removed.push(`- ${nodeLine(n, '-').replace('[-] ', '')}`); }
  }
  const lines = [...added, ...removed];
  return { added: added.length, removed: removed.length, unchanged: lines.length === 0,
    lines: lines.slice(0, MAX_CHANGE_LINES), ...(lines.length > MAX_CHANGE_LINES ? { more: lines.length - MAX_CHANGE_LINES } : {}) };
}

// An indexed action must not silently lose a competing target, input mode or guard.
export function validateElementFields(a, i) {
  const type = a.type || a.action;
  const allowed = new Set(['type', 'element', 'snapshot_id', 'expect']);
  if (!a.type || type === 'ax_action') allowed.add('action');
  if (type === 'click' || type === 'left_click') allowed.add('button');
  if (type === 'ax_action') { allowed.add('ax_action'); allowed.add('name'); }
  if (type === 'type' || type === 'ax_type') allowed.add('text');
  if (type === 'ax_set_value') allowed.add('value');
  for (const key of Object.keys(a)) if (!allowed.has(key)) throw bad(`actions[${i}] cannot combine element with ${key}`);
  if (a.button !== undefined && a.button !== 'left') throw bad('element click supports left only');
  if (a.snapshot_id !== undefined && (!Number.isSafeInteger(a.snapshot_id) || a.snapshot_id < 0)) throw bad('invalid snapshot_id');
}

/** Per-device memory of the latest snapshot, scoped to (connection, session). */
export class ElementIndex {
  constructor() { this.byScope = new WeakMap(); }

  entry(deviceId, conn, sessionId) {
    const e = conn && sessionId && this.byScope.get(conn);
    return e && e.deviceId === deviceId && e.sessionId === sessionId ? e : null;
  }

  /** Map `element: i` actions onto refs from the latest snapshot. Returns new actions. */
  resolve(actions, deviceId, conn, sessionId) {
    if (!Array.isArray(actions) || !actions.some(a => a && typeof a === 'object' && Object.hasOwn(a, 'element'))) return actions;
    const e = this.entry(deviceId, conn, sessionId);
    return actions.map((a, i) => {
      if (!a || typeof a !== 'object' || !Object.hasOwn(a, 'element')) return a;
      if (!Number.isInteger(a.element) || a.element < 0) throw bad(`actions[${i}].element must be a non-negative integer index from the latest ax snapshot`);
      if (!e) throw stale(`actions[${i}].element: no AX snapshot in this session yet`);
      if (a.snapshot_id !== undefined && a.snapshot_id !== e.snapshotId) throw stale(`actions[${i}].element refers to snapshot ${a.snapshot_id}, latest is ${e.snapshotId}`);
      const ref = e.refs[a.element];
      if (typeof ref !== 'string' || !ref) throw stale(`actions[${i}].element ${a.element} is not in the latest snapshot (0..${e.refs.length - 1})`);
      validateElementFields(a, i);
      const { element, snapshot_id, ...rest } = a;
      const expectation = rest.expect === undefined ? {} : { expect: rest.expect };
      switch (rest.type) {
        case 'click': case 'ax_action': {
          if (rest.type === 'click' && rest.button && rest.button !== 'left') throw bad(`actions[${i}] element click supports the left button only; use ax_action show_menu`);
          const action = rest.type === 'ax_action' ? (rest.ax_action ?? rest.name ?? rest.action ?? 'press') : 'press';
          return { type: 'ax_action', ref, action, ...expectation };
        }
        case 'type': case 'ax_type':
          if (typeof rest.text !== 'string' || !rest.text) throw bad(`actions[${i}] element type needs non-empty text`);
          return { type: 'ax_type', ref, text: rest.text, ...expectation };
        case 'ax_set_value':
          if (typeof rest.value !== 'string') throw bad(`actions[${i}] ax_set_value needs value`);
          return { type: 'ax_set_value', ref, value: rest.value, ...expectation };
        default:
          throw bad(`actions[${i}] ${rest.type} does not accept element; use click, type, ax_action or ax_set_value`);
      }
    });
  }

  /** Record the newest snapshot in a result; returns { snapshot, changes } or null. */
  record(deviceId, conn, sessionId, result) {
    const snapshot = result?.post_ax_snapshot?.nodes ? result.post_ax_snapshot : result?.ax_snapshot?.nodes ? result.ax_snapshot : null;
    if (!snapshot || !conn || !sessionId) return null;
    if (!Array.isArray(snapshot.nodes) || snapshot.nodes.length > 1024 || snapshot.diagnostic_only
      || snapshot.nodes.some(n => !n || typeof n !== 'object' || n.diagnostic_only)) {
      this.forget(conn);
      return null;
    }
    const prev = this.entry(deviceId, conn, sessionId);
    const nodes = snapshot.nodes;
    const target = JSON.stringify([snapshot.target?.bundle_id, snapshot.target?.pid, snapshot.target?.window_id]);
    this.byScope.set(conn, { deviceId, sessionId, target, snapshotId: snapshot.snapshot_id,
      refs: nodes.map(n => n.is_secure || n.ref?.startsWith?.('diagnostic:') ? null : n.ref), nodes });
    return { snapshot, changes: prev?.target === target ? diffAx(prev.nodes, nodes) : null };
  }

  forget(scope) { this.byScope.delete(scope); }
}

/** Light gateway-side validation (the Mac validates again). */
export function validateScreenshotOptions(raw) {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'screenshot_options must be an object';
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'max_edge') { if (!Number.isInteger(v) || v < 320 || v > 1440) return 'screenshot_options.max_edge must be an integer 320..1440'; }
    else if (k === 'format') { if (!['png', 'jpeg'].includes(v)) return 'screenshot_options.format must be png|jpeg'; }
    else if (k === 'quality') { if (!Number.isInteger(v) || v < 30 || v > 95) return 'screenshot_options.quality must be an integer 30..95'; }
    else return `screenshot_options.${k} is not supported`;
  }
  return null;
}
