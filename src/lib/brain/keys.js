// Key allowlist shared by the fast path, the plan validator and the gate.
// Deliberately excludes close/quit/paste/send-style combos (cmd+w, cmd+q,
// cmd+v, cmd+return, cmd+delete) and destructive editing keys.
export const KEY_ALLOWLIST = Object.freeze(new Set([
  'return', 'escape', 'tab', 'shift+tab', 'space', 'up', 'down', 'left', 'right',
  'pageup', 'pagedown', 'home', 'end', 'cmd+a', 'cmd+c', 'cmd+f', 'cmd+z',
]));
const ALIASES = { enter: 'return', esc: 'escape', command: 'cmd', '⌘': 'cmd', 'page_up': 'pageup', 'page_down': 'pagedown', 'page up': 'pageup', 'page down': 'pagedown', arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right' };

/** Normalized key string ("Command+A" -> "cmd+a") or null when not a string. */
export function normalizeKey(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 32) return null;
  const s = raw.trim().toLowerCase();
  if (ALIASES[s]) return ALIASES[s];
  return s.split('+').map(p => p.trim()).map(p => ALIASES[p] || p).join('+');
}
export const keyAllowed = (k) => KEY_ALLOWLIST.has(k);
