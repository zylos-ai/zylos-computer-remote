export const VISUAL_FEEDBACK_CAPABILITY = 'window_visual_feedback_v1';
// Shared window action contract. Keep this self-contained module byte-identical
// in the desktop client, local gateway and OpenMax CLI; no action aliases here.
export const WINDOW_ACTION_CONTRACT = 'window_actions_v1';
export const NATIVE_INPUT_CAPABILITY = 'background_window_native_input_v1';
export const SCROLL_TRANSPORT_CAPABILITY = 'background_window_scroll_transport_v1';
export const SCROLL_UNIT_CAPABILITY = 'background_window_scroll_unit_v1';
export const SCROLL_POSITION_CAPABILITY = 'background_window_scroll_position_v1';
export const SCROLL_UNITS = Object.freeze(['pixel', 'line']);
export const SCROLL_TRANSPORTS = Object.freeze(['private_pid', 'public_pid']);
export const STRICT_AX_OBSERVATION_CAPABILITY = 'strict_ax_observation_v1';
export const KEYBOARD_DIAGNOSTICS_CAPABILITY = 'exact_window_keyboard_diagnostics_v1';
export const CAPTURE_ONLY_CAPABILITY = 'exact_window_capture_only_v1';
export const CAPTURE_BACKEND_CAPABILITY = 'exact_window_capture_backend_v1';
export const CAPTURE_BACKENDS = Object.freeze(['screencapture_cli', 'screencapturekit']);
export const DEVICE_CAPABILITY_ENFORCEMENT = 'device_capability_enforcement_v1';
export const WINDOW_ACTION_SCHEMA = Object.freeze({
  click: ['x','y','button','input_method'], double_click: ['x','y','button','input_method'], open: ['x','y'],
  focus_field: ['x','y'], move: ['x','y'], drag: ['x','y','to_x','to_y','button'],
  scroll: ['x','y','delta_x','delta_y','scroll_transport','scroll_unit'], press: ['key','delivery_mode'], type: ['text','input_method'], paste: ['text','delivery_mode'], choose_file: ['root_id', 'relative_path'],
  set_scroll_position: ['ref','axis','position'],
});
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const object = (v) => v && typeof v === 'object' && !Array.isArray(v);
function fields(a, allowed) {
  for (const k of Object.keys(a)) if (!allowed.includes(k)) throw bad('Unsupported window operation field: ' + k);
}
function token(v, name) {
  if (typeof v !== 'string' || !v || v.length > 256) throw bad(name + ' must be a non-empty string of at most 256 characters');
  return v;
}
function positive(v, name) {
  if (!Number.isInteger(v) || v <= 0) throw bad(name + ' must be a positive integer');
  return v;
}
function finite(v, name) {
  if (!Number.isFinite(v) || Math.abs(v) > 1e7) throw bad(name + ' must be finite and bounded');
  return v;
}
export const WINDOW_ACTIONS = new Set(['get_foreground_owner', 'get_app', 'get_window', 'observe_window', 'act_window', 'launch_app']);
export function rejectUnboundScrollPosition(a) {
  if (a?.type === 'set_scroll_position' || a?.action === 'set_scroll_position'
    || a?.name === 'set_scroll_position' || a?.ax_action === 'set_scroll_position'
    || Object.hasOwn(a || {}, 'axis') || Object.hasOwn(a || {}, 'position')
    || a?.type !== 'act_window' && a?.action?.type === 'set_scroll_position') throw bad('set_scroll_position is supported only as a bound act_window action');
}
export function scrollPositionEvidence(value, requested) {
  if (value?.version !== 1 || value.axis !== requested?.axis || value.position !== requested?.position
    || !['horizontal','vertical'].includes(value.axis) || !Number.isFinite(value.position) || value.position < 0 || value.position > 1
    || value.value_type !== 'CFNumber' || value.targeting !== 'observed_scroll_area_same_pid_direct_parent'
    || value.ax_value_sets !== 1 || value.native_events_posted !== 0 || value.effect !== 'unverified'
    || value.automatic_fallback !== false || value.automatic_replay_allowed !== false) return null;
  return { version:1, axis:value.axis, position:value.position, value_type:'CFNumber',
    targeting:'observed_scroll_area_same_pid_direct_parent', ax_value_sets:1, native_events_posted:0,
    effect:'unverified', automatic_fallback:false, automatic_replay_allowed:false };
}
export function normalizeWindowAction(a) {
  if (!object(a)) throw bad('Window operation must be an object');
  rejectUnboundScrollPosition(a);
  switch (a.type) {
    case 'get_foreground_owner':
      fields(a, ['type']);
      return {type:a.type};
    case 'get_app':
    case 'launch_app':
      fields(a, a.type === 'launch_app' ? ['type', 'bundle_id', 'activate'] : ['type', 'bundle_id']);
      if (a.type === 'launch_app' && a.activate !== false) throw bad('launch_app requires activate:false');
      return { type: a.type, bundle_id: token(a.bundle_id, 'bundle_id'), ...(a.type === 'launch_app' ? { activate: false } : {}) };
    case 'get_window':
      fields(a, ['type', 'bundle_id', 'app_handle', 'pid', 'window_id', 'ax_read_only', 'capture_only']);
      if (a.ax_read_only !== undefined && a.ax_read_only !== true) throw bad('ax_read_only must be true when supplied');
      if (a.capture_only !== undefined && a.capture_only !== true) throw bad('capture_only must be true when supplied');
      if (a.capture_only === true && (a.ax_read_only === true || a.keyboard_diagnostics === true)) throw bad('capture_only cannot request AX reads or keyboard diagnostics');
      if ((a.bundle_id !== undefined) === (a.app_handle !== undefined)) throw bad('get_window requires exactly one of bundle_id or app_handle');
      return { type: a.type, ...(a.app_handle !== undefined ? { app_handle: token(a.app_handle, 'app_handle') } : { bundle_id: token(a.bundle_id, 'bundle_id') }),
        ...(a.pid !== undefined ? { pid: positive(a.pid, 'pid') } : {}),
        ...(a.window_id !== undefined ? { window_id: positive(a.window_id, 'window_id') } : {}),
        ...(a.ax_read_only === true ? { ax_read_only: true } : {}), ...(a.capture_only === true ? { capture_only: true } : {}) };
    case 'observe_window':
      fields(a, ['type', 'handle', 'capture_backend', 'keyboard_diagnostics', 'ax_read_only', 'capture_only', 'visual_feedback']);
      validateVisualFeedback(a);
      if (a.ax_read_only !== undefined && a.ax_read_only !== true) throw bad('ax_read_only must be true when supplied');
      if (a.capture_only !== undefined && a.capture_only !== true) throw bad('capture_only must be true when supplied');
      if (a.capture_only === true && (a.ax_read_only === true || a.keyboard_diagnostics === true)) throw bad('capture_only cannot request AX reads or keyboard diagnostics');
      if (a.keyboard_diagnostics !== undefined && a.keyboard_diagnostics !== true) throw bad('keyboard_diagnostics must be true when supplied');
      if (a.capture_backend !== undefined && !CAPTURE_BACKENDS.includes(a.capture_backend)) throw bad('capture_backend must be screencapture_cli|screencapturekit');
      return { type: a.type, handle: token(a.handle, 'handle'), ...(a.visual_feedback === true ? { visual_feedback: true } : {}), ...(a.capture_backend !== undefined ? { capture_backend: a.capture_backend } : {}), ...(a.keyboard_diagnostics === true ? { keyboard_diagnostics: true } : {}), ...(a.ax_read_only === true ? { ax_read_only: true } : {}), ...(a.capture_only === true ? { capture_only: true } : {}) };
    case 'act_window': {
      fields(a, ['type', 'handle', 'observation_id', 'action', 'visual_feedback']);
      validateVisualFeedback(a);
      const op = a.action;
      if (!object(op)) throw bad('act_window requires an action object');
      const type = op.type;
      let out;
      if (['click', 'double_click', 'open', 'focus_field', 'move', 'drag', 'scroll'].includes(type)) {
        fields(op, ['type', ...WINDOW_ACTION_SCHEMA[type]]);
        out = { type, x: finite(op.x, 'x'), y: finite(op.y, 'y') };
        if (out.x < 0 || out.y < 0) throw bad('Window coordinates must be non-negative');
        if (op.button !== undefined) {
          if (!['left', 'right', 'middle'].includes(op.button)) throw bad('button must be left|right|middle');
          out.button = op.button;
        }
        if (type === 'drag') {
          out.to_x = finite(op.to_x, 'to_x'); out.to_y = finite(op.to_y, 'to_y');
          if (out.to_x < 0 || out.to_y < 0) throw bad('Window coordinates must be non-negative');
        }
        if (type === 'scroll') {
          if (op.scroll_unit !== undefined) {
            if (!SCROLL_UNITS.includes(op.scroll_unit)) throw bad('scroll_unit must be pixel|line');
            out.scroll_unit = op.scroll_unit;
          }
          if (op.scroll_unit === 'line' && ['delta_x','delta_y'].some(k => Object.hasOwn(op, k) && !Number.isInteger(op[k]))) throw bad('line scroll deltas must be integers');
          out.delta_x = finite(op.delta_x ?? 0, 'delta_x'); out.delta_y = finite(op.delta_y ?? 0, 'delta_y');
          if (!out.delta_x && !out.delta_y) throw bad('scroll requires non-zero delta');
          if (op.scroll_transport !== undefined) {
            if (!SCROLL_TRANSPORTS.includes(op.scroll_transport)) throw bad('scroll_transport must be private_pid|public_pid');
            out.scroll_transport = op.scroll_transport;
          }
        }
      } else if (type === 'set_scroll_position') {
        fields(op, ['type', 'ref', 'axis', 'position']);
        if (!['horizontal','vertical'].includes(op.axis)) throw bad('scrollbar axis must be horizontal|vertical');
        if (!Number.isFinite(op.position) || op.position < 0 || op.position > 1) throw bad('scrollbar position must be a finite number from 0 to 1');
        out = { type, ref: token(op.ref, 'ref'), axis: op.axis, position: op.position };
      } else if (type === 'press') {
        fields(op, ['type', 'key', 'delivery_mode']);
        out = { type, key: token(op.key, 'key') };
        if (out.key.length > 128) throw bad('key must be at most 128 characters');
        if (op.delivery_mode !== undefined && !['auto', 'foreground'].includes(op.delivery_mode)) throw bad('press delivery_mode must be auto|foreground');
        if (op.delivery_mode !== undefined) out.delivery_mode = op.delivery_mode;
      } else if (type === 'choose_file') {
        fields(op, ['type', 'root_id', 'relative_path']);
        if (typeof op.root_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(op.root_id)) throw bad('Invalid root_id');
        const relative = op.relative_path;
        if (typeof relative !== 'string' || !relative || relative.length > 4096 || relative.startsWith('/')
          || relative.includes('\\') || relative.includes('\0') || relative.split('/').some(part => !part || part === '.' || part === '..')) throw bad('Invalid relative_path');
        out = { type, root_id: op.root_id, relative_path: relative };
      } else if (type === 'type' || type === 'paste') {
        fields(op, type === 'paste' ? ['type', 'text', 'delivery_mode'] : ['type', 'text', 'input_method']);
        if (typeof op.text !== 'string' || !op.text || op.text.length > 100000) throw bad('text must contain 1..100000 characters');
        out = { type, text: op.text };
        if (type === 'paste' && op.delivery_mode !== undefined) {
          if (!['auto', 'foreground'].includes(op.delivery_mode)) throw bad('paste delivery_mode must be auto|foreground');
          out.delivery_mode = op.delivery_mode;
        }
      } else throw bad('Unsupported window action: ' + type);
      if (op.input_method !== undefined) {
        if (!['click','double_click','type'].includes(type) || op.input_method !== 'native') throw bad('input_method must be native for click, double_click or type');
        out.input_method = op.input_method;
      }
      return { type: a.type, handle: token(a.handle, 'handle'), observation_id: token(a.observation_id, 'observation_id'), action: out, ...(a.visual_feedback === true ? { visual_feedback: true } : {}) };
    }
    default: throw bad('Unsupported window operation: ' + a.type);
  }
}


// These capabilities describe transport support, not whether a particular app
// accepts background input. Runtime target checks and explicit refusals still apply.
function validateVisualFeedback(action) {
  if (action.visual_feedback !== undefined && action.visual_feedback !== true) throw bad('visual_feedback must be true when supplied');
  if (action.visual_feedback === true && (action.capture_only || action.ax_read_only)) throw bad('visual_feedback requires an actionable window');
}

export function requiredWindowCapabilities(actions) {
  const required = new Set();
  for (const action of actions) {
    rejectUnboundScrollPosition(action);
    if (Object.hasOwn(action || {}, 'visual_feedback') && !['observe_window', 'act_window'].includes(action?.type)) throw bad('visual_feedback is only supported by observe_window and act_window');
    if (Object.hasOwn(action || {}, 'capture_only') && !['get_window', 'observe_window'].includes(action?.type)) throw bad('capture_only is only supported by get_window and observe_window');
    if (Object.hasOwn(action || {}, 'scroll_unit')) throw bad('scroll_unit is supported only on a bound act_window scroll action');
    if (action?.type !== 'act_window' && Object.hasOwn(action?.action || {}, 'scroll_unit')) throw bad('scroll_unit is supported only on a bound act_window scroll action');
    if (!WINDOW_ACTIONS.has(action?.type)) continue;
    const a = normalizeWindowAction(action);
    if (a.visual_feedback === true) required.add(VISUAL_FEEDBACK_CAPABILITY);
    if (a.ax_read_only === true) required.add(STRICT_AX_OBSERVATION_CAPABILITY);
    if (a.capture_only === true) required.add(CAPTURE_ONLY_CAPABILITY);
    if (a.type === 'get_foreground_owner') { required.add('foreground_owner_snapshot_v1'); continue; }
    if (a.type === 'act_window') {
      required.add(WINDOW_ACTION_CONTRACT);
      if (a.action.input_method === 'native') required.add(NATIVE_INPUT_CAPABILITY);
      if (a.action.type === 'scroll' && a.action.scroll_unit !== undefined) required.add(SCROLL_UNIT_CAPABILITY);
      if (a.action.type === 'set_scroll_position') required.add(SCROLL_POSITION_CAPABILITY);
      if (a.action.type === 'scroll' && a.action.scroll_transport !== undefined) required.add(SCROLL_TRANSPORT_CAPABILITY);
    }
    if (a.type === 'get_app' || a.type === 'get_window') required.add('app_window_handles_v1');
    else if (a.type === 'observe_window') {
      required.add('window_observation_v1');
      if (a.capture_backend !== undefined) required.add(CAPTURE_BACKEND_CAPABILITY);
      if (a.keyboard_diagnostics === true) required.add(KEYBOARD_DIAGNOSTICS_CAPABILITY);
    }
    else if (a.type === 'launch_app') required.add('inactive_launch_v1');
    else {
      required.add('app_window_handles_v1');
      required.add('window_observation_v1');
      required.add({ click: 'background_window_click', double_click: 'background_window_click', open: 'background_window_open',
        focus_field: 'background_window_focus_field', move: 'background_window_pointer', drag: 'background_window_pointer',
        scroll: 'background_window_scroll', press: a.action.delivery_mode === 'foreground' ? 'foreground_window_key_v1' : 'background_window_key',
        type: 'background_window_type_text', paste: a.action.delivery_mode === 'foreground' ? 'foreground_window_paste_v1' : 'background_window_paste_plain_text', choose_file: 'background_window_file_chooser', set_scroll_position: SCROLL_POSITION_CAPABILITY }[a.action.type]);
    }
  }
  return [...required];
}
export function missingWindowCapabilities(actions, capabilities) {
  const available = new Set(Array.isArray(capabilities) ? capabilities : []);
  return requiredWindowCapabilities(actions).filter(capability => !available.has(capability));
}

export function hasWindowMutation(actions) {
  return actions.some(action => ['act_window', 'launch_app'].includes(action?.type));
}
