// Fast path: trivial goals are translated locally, without a model call.
// The resulting actions still go through the same safety gate as model plans.
import { normalizeKey, keyAllowed } from './keys.js';

const RULES = [
  [/^(?:please\s+)?scroll\s+(up|down)(?:\s+a\s+bit)?$/i, m => [{ type: 'scroll', direction: m[1].toLowerCase(), amount: 5 }]],
  [/^(?:向|往)?(上|下)(?:滚动?|滑|翻)(?:一下)?$/, m => [{ type: 'scroll', direction: m[1] === '上' ? 'up' : 'down', amount: 5 }]],
  [/^(?:please\s+)?press\s+(?:the\s+)?(return|enter|escape|esc|tab|space|page\s?up|page\s?down)(?:\s+key)?$/i, m => key(m[1])],
  [/^(?:please\s+)?press\s+((?:cmd|command)\s*\+\s*[a-z])$/i, m => key(m[1].replace(/\s+/g, ''))],
  [/^按(?:一下)?\s*(回车|enter|return)(?:键)?$/i, () => key('return')],
  [/^按(?:一下)?\s*(esc|escape|退出)(?:键)?$/i, () => key('escape')],
  [/^按(?:一下)?\s*(tab|制表)(?:键)?$/i, () => key('tab')],
  [/^按(?:一下)?\s*(?:空格)(?:键)?$/i, () => key('space')],
];

function key(raw) {
  const k = normalizeKey(raw);
  return k && keyAllowed(k) ? [{ type: 'key', key: k }] : null;
}

/** Returns {actions, expected_result, rule} or null. */
export function matchFastPath(goal) {
  if (typeof goal !== 'string') return null;
  const g = goal.trim().replace(/[。.!！]+$/, '');
  if (!g || g.length > 64) return null;
  for (const [re, build] of RULES) {
    const m = g.match(re);
    if (!m) continue;
    const actions = build(m);
    if (actions) return { actions, expected_result: `fast path: ${actions.map(a => a.type === 'key' ? `key ${a.key}` : `scroll ${a.direction}`).join(', ')}`, rule: re.source };
  }
  return null;
}
