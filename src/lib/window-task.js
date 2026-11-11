// Agent-side orchestration. Native focus/WindowServer locks must end before callbacks return.
export async function runWindowTask({ handle, observe, plan, act, verify, maxSteps = 8, signal }) {
  if (typeof handle !== 'string' || !handle) throw new Error('handle required');
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 32) throw new Error('maxSteps must be 1..32');
  if (![observe, plan, act, verify].every((f) => typeof f === 'function')) throw new Error('observe/plan/act/verify callbacks required');
  const history = [];
  const stopped = () => signal?.aborted;
  const result = (status, extra = {}) => ({ task_status: status, verified: status === 'passed', steps: history.length, history, ...extra });
  if (stopped()) return result('cancelled');
  let observation = await observe({ handle, signal });
  for (let step = 0; step < maxSteps; step++) {
    if (stopped()) return result('cancelled');
    const decision = await verify({ observation, history, signal });
    if (stopped()) return result('cancelled');
    if (!['passed', 'failed', 'uncertain', 'pending'].includes(decision?.status)) throw new Error('verify must return status passed|failed|uncertain|pending');
    if (decision.status === 'passed') return result('passed');
    if (decision.status === 'failed') return result('failed');
    const action = await plan({ observation, history, signal });
    if (stopped()) return result('cancelled');
    if (!action) return result('uncertain');
    const observationId = observation?.observation_id;
    if (typeof observationId !== 'string' || !observationId) throw new Error('Fresh observation_id required');
    const receipt = await act({ type: 'act_window', handle, observation_id: observationId, action }, { signal });
    history.push({ action_type: action.type, observation_id: observationId,
      status: receipt?.status, executed: receipt?.executed, error_code: receipt?.error?.code });
    if (stopped()) return result('cancelled');
    // Only an explicit pre-delivery stale refusal can be replanned. Never replay uncertain writes.
    const stale = receipt?.error?.code === 'stale_observation' && receipt?.executed === 0;
    if (!(receipt?.ok === true || receipt?.status === 'ok') && !stale) return result('blocked');
    observation = await observe({ handle, signal });
  }
  if (stopped()) return result('cancelled');
  const final = await verify({ observation, history, signal });
  if (stopped()) return result('cancelled');
  return result(final?.status === 'passed' ? 'passed' : final?.status === 'failed' ? 'failed' : 'budget_exhausted');
}

