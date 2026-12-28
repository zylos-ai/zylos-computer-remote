// Local (no-model) checks after a step and for goal verification.
import { elementName, elementValue, findCounterpart, isSecure } from './elements.js';

/**
 * Step check. Returns {ok, reason}. `changed` is evidence of change only and
 * never implies the goal is done.
 */
export function stepCheck(action, planNode, planIndex, after, changed) {
  switch (action.type) {
    case 'type': case 'set_value': {
      const j = findCounterpart(planNode, planIndex, after);
      if (j < 0) return { ok: false, reason: 'target_element_gone' };
      if (isSecure(after[j])) return { ok: true, reason: 'secure_unreadable' };
      // Some fields (e.g. TextEdit AXTextArea) expose no value: the text was delivered but cannot be read back.
      // Treat as unverifiable, not as a mismatch, so the plan continues and nothing is typed twice.
      if (!hasValue(after[j])) return { ok: true, reason: 'value_unverifiable' };
      const v = elementValue(after[j]);
      const want = action.type === 'type' ? action.text : action.value;
      const ok = action.type === 'type' ? v.includes(want.replace(/\s+/g, ' ').trim()) : v === want.replace(/\s+/g, ' ').trim();
      return ok ? { ok: true, reason: 'value_read_back' } : { ok: false, reason: 'value_mismatch' };
    }
    case 'press': case 'click':
      return changed ? { ok: true, reason: 'ui_changed' } : { ok: false, reason: 'no_observable_change' };
    default:
      return { ok: true, reason: 'not_checked' };
  }
}

/** Goal check from a plan's `verify` spec against fresh nodes. */
export function goalCheck(verify, planNodes, nodes) {
  if (!verify) return { ok: false, reason: 'no_verify_spec' };
  let candidates;
  if (verify.element !== undefined) {
    const j = findCounterpart(planNodes?.[verify.element], verify.element, nodes);
    candidates = j >= 0 ? [nodes[j]] : [];
  } else {
    candidates = nodes.filter(n => elementName(n) === verify.name && (!verify.role || n.role === verify.role || n.role === `AX${verify.role}`));
  }
  if (verify.exists === false) return candidates.length === 0 ? { ok: true, reason: 'absent' } : { ok: false, reason: 'still_present' };
  if (candidates.length !== 1) return { ok: false, reason: candidates.length ? 'ambiguous' : 'not_found' };
  const n = candidates[0], v = elementValue(n);
  if ((verify.value_equals !== undefined || verify.value_contains !== undefined) && !hasValue(n)) return { ok: false, reason: 'value_unverifiable' };
  if (verify.value_equals !== undefined && v !== verify.value_equals) return { ok: false, reason: 'value_mismatch' };
  if (verify.value_contains !== undefined && !v.includes(verify.value_contains)) return { ok: false, reason: 'value_mismatch' };
  if (verify.focused !== undefined && (n.focused === true) !== verify.focused) return { ok: false, reason: 'focus_mismatch' };
  return { ok: true, reason: 'ax_verified' };
}

const hasValue = (n) => n && n.value !== undefined && n.value !== null;
