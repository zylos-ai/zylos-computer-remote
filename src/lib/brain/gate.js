// Deterministic action gate for both planned actions and local commands.
import { elementName } from './elements.js';
import { keyAllowed } from './keys.js';

export const GATE_ACTIONS = Object.freeze(new Set(['press', 'type', 'set_value', 'click', 'scroll', 'key', 'wait']));
const RISK_EN = /\b(send|submit|delete|remove|pay|payment|purchase|buy|checkout|check\s?out|transfer)\b/i;
const RISK_ZH = ['发送', '提交', '删除', '支付', '购买', '付款', '转账'];
export const activatesFocusedControl = action => action.type === 'key' && ['return', 'space'].includes(action.key);

export function riskWord(text) {
  if (typeof text !== 'string' || !text) return null;
  const m = text.match(RISK_EN);
  if (m) return m[1].toLowerCase();
  return RISK_ZH.find(w => text.includes(w)) || null;
}

function sameTarget(target, obsTarget) {
  if (!obsTarget) return false;
  if (target.bundle_id && obsTarget.bundle_id !== target.bundle_id) return false;
  if (target.pid !== undefined && obsTarget.pid !== undefined && obsTarget.pid !== target.pid) return false;
  if (target.window_id !== undefined && obsTarget.window_id !== undefined && String(obsTarget.window_id) !== String(target.window_id)) return false;
  return true;
}

/**
 * Pure rule check. input: {action, node, target (locked), obsTarget, approved?: reason string}
 * -> {verdict, reason}
 */
export function ruleCheck({ action, node, target, obsTarget, approved = null }) {
  if (!action || !GATE_ACTIONS.has(action.type)) return { verdict: 'deny', reason: 'action_not_allowed' };
  if (action.type === 'wait') return { verdict: 'allow', reason: 'no_input' };
  if (!target || !sameTarget(target, obsTarget)) return { verdict: 'deny', reason: 'cross_window' };
  const nodeWindowId = node?.cg_window_id ?? (Number.isInteger(node?.window_id) ? node.window_id : undefined);
  if (node && !sameTarget(target, { bundle_id: node.bundle_id ?? target.bundle_id, pid: node.pid, window_id: nodeWindowId })) return { verdict: 'deny', reason: 'cross_window' };
  if (['press', 'type', 'set_value'].includes(action.type) && !node) return { verdict: 'deny', reason: 'element_missing' };
  if (action.type === 'key' && !keyAllowed(action.key)) return { verdict: 'deny', reason: 'key_not_allowed' };
  const asks = [];
  const text = action.type === 'type' ? action.text : action.type === 'set_value' ? action.value : null;
  const checksTarget = ['press', 'click', 'type', 'set_value'].includes(action.type) || activatesFocusedControl(action);
  const targetWord = node && checksTarget ? riskWord(`${elementName(node)} ${node.role || ''} ${node.subrole || ''}`) : null;
  if (targetWord) asks.push(`risk_word_target:${targetWord}`);
  const textWord = riskWord(text);
  if (textWord) asks.push(`risk_word_text:${textWord}`);
  const pending = asks.filter(r => r !== approved);
  return pending.length ? { verdict: 'ask_user', reason: pending[0] } : { verdict: 'allow', reason: asks.length ? `approved:${approved}` : 'rules_passed' };
}
