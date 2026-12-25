// Brain task registry: one active task per device, bounded memory of finished tasks.
import crypto from 'node:crypto';
import { BrainTask, TERMINAL_STATES } from './task.js';
import { createLaneDevice } from './lane-device.js';

const MAX_FINISHED = 50;
const bad = (status, code, message) => Object.assign(new Error(message), { status, code });

/**
 * deps: {resolveDevice(explicit)->{device_id}, execute(body)->{status_code,body}, model|null, decider?, log?, limits?, now?,
 *        deviceFactory?({execute, device, target})}
 */
export function createBrainService({ resolveDevice, execute, model = null, decider = null, log = null, limits = {}, now = Date.now, deviceFactory = createLaneDevice }) {
  const tasks = new Map();
  const activeByDevice = new Map();

  function prune() {
    const finished = [...tasks.values()].filter(t => TERMINAL_STATES.has(t.state));
    for (const t of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED))) tasks.delete(t.id);
  }

  function get(id) {
    const t = tasks.get(String(id));
    if (!t) throw bad(404, 'unknown_task', `unknown brain task ${id}`);
    return t;
  }

  function parseTarget(body) {
    const app = body.target_app ?? body.target?.app ?? body.target?.bundle_id;
    if (typeof app !== 'string' || !app.trim() || app.length > 256) throw bad(400, 'invalid_target', 'target_app (bundle id) is required');
    const win = body.target_window ?? body.target?.window_id;
    if (win !== undefined && !(Number.isInteger(win) && win > 0)) throw bad(400, 'invalid_target', 'target_window must be a positive CGWindowID');
    const pid = body.target?.pid;
    if (pid !== undefined && !(Number.isInteger(pid) && pid > 0)) throw bad(400, 'invalid_target', 'target.pid must be a positive integer');
    return { bundle_id: app.trim(), ...(win !== undefined ? { window_id: win } : {}), ...(pid !== undefined ? { pid } : {}) };
  }

  return {
    modelConfigured: () => !!model,
    start(body = {}) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad(400, 'invalid_request', 'body must be an object');
      const allowed = new Set(['device', 'goal', 'target_app', 'target_window', 'target', 'mode']);
      for (const k of Object.keys(body)) if (!allowed.has(k)) throw bad(400, 'invalid_request', `unexpected field ${k}`);
      const target = parseTarget(body);
      const d = resolveDevice(body.device);
      const busy = activeByDevice.get(d.device_id);
      if (busy && !TERMINAL_STATES.has(busy.state)) throw bad(409, 'device_busy', `brain task ${busy.id} is still ${busy.state} on this device`);
      const id = crypto.randomUUID();
      const device = deviceFactory({ execute, device: d.device_id, target, now });
      const task = new BrainTask({ id, goal: body.goal, target, mode: body.mode ?? 'background', device, model, decider, log, limits, now, deviceId: d.device_id });
      tasks.set(id, task);
      activeByDevice.set(d.device_id, task);
      task.start().finally(() => { if (activeByDevice.get(d.device_id) === task) activeByDevice.delete(d.device_id); prune(); });
      return task.view();
    },
    get: (id) => get(id).view(),
    task: (id) => get(id),
    stop: (id) => get(id).stop(),
    answer: (id, body = {}) => get(id).answer(body || {}),
    async stopAll() { await Promise.all([...tasks.values()].map(t => t.stop().catch(() => null))); },
  };
}
