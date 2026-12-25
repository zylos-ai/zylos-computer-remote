// Element helpers over AX snapshot nodes (same node shape compact-observe.js renders).
const clip = (v) => {
  if (v === undefined || v === null) return '';
  if (typeof v === 'object') v = v.value ?? '';
  return String(v).replace(/\s+/g, ' ').trim().slice(0, 200);
};

export function elementName(n) {
  if (!n || n.is_secure) return '';
  return clip(n.title) || clip(n.label) || clip(n.description) || clip(n.placeholder);
}
export const elementValue = (n) => (n && !n.is_secure ? clip(n.value) : '');
export const isSecure = (n) => !!n && (n.is_secure === true || n.role === 'AXSecureTextField' || n.subrole === 'AXSecureTextField');

/** Same element identity: role + name (+subrole). Index-only equality is never enough. */
export function sameElement(a, b) {
  return !!a && !!b && a.role === b.role && (a.subrole || '') === (b.subrole || '') && elementName(a) === elementName(b);
}

/** Locate the counterpart of `planNode` (at plan index i) in a newer node list. */
export function findCounterpart(planNode, i, nodes) {
  if (!planNode || !Array.isArray(nodes)) return -1;
  if (Number.isInteger(i) && sameElement(planNode, nodes[i])) return i;
  const hits = [];
  nodes.forEach((n, j) => { if (sameElement(planNode, n)) hits.push(j); });
  return hits.length === 1 ? hits[0] : -1;
}

const ACTIONABLE = new Set(['AXButton', 'AXTextField', 'AXTextArea', 'AXSearchField', 'AXCheckBox', 'AXRadioButton',
  'AXPopUpButton', 'AXComboBox', 'AXLink', 'AXMenuItem', 'AXMenuButton', 'AXTab', 'AXTabGroup', 'AXSlider', 'AXCell', 'AXRow', 'AXSecureTextField', 'AXDisclosureTriangle', 'AXIncrementor']);

/** Elements-only is enough when at least one actionable, named-or-editable element exists. */
export function elementsUsable(obs) {
  const nodes = obs?.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) return false;
  return nodes.some(n => n && ACTIONABLE.has(n.role) && n.enabled !== false && (elementName(n) || /Text|Search|Combo/.test(n.role)));
}

const DIALOG_ROLES = new Set(['AXSheet', 'AXDialog']);
const DIALOG_SUBROLES = new Set(['AXDialog', 'AXSystemDialog', 'AXFloatingWindow']);
const dialogCount = (nodes) => (nodes || []).filter(n => n && (DIALOG_ROLES.has(n.role) || DIALOG_SUBROLES.has(n.subrole))).length;
export const newDialogAppeared = (before, after) => dialogCount(after) > dialogCount(before);

export const focusedIndex = (nodes) => (nodes || []).findIndex(n => n?.focused === true);

/** Smallest node whose window-point frame contains (x,y); null without frame data. */
export function hitTest(nodes, x, y) {
  let best = null, area = Infinity;
  for (const n of nodes || []) {
    const f = n?.frame;
    if (!f || ![f.x, f.y, f.width, f.height].every(Number.isFinite)) continue;
    if (x >= f.x && y >= f.y && x < f.x + f.width && y < f.y + f.height && f.width * f.height < area) { best = n; area = f.width * f.height; }
  }
  return best;
}
