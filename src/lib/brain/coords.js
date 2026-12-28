// Computer Use Brain: the ONE place that converts model screenshot pixels into
// window points for act_window. Nothing else in the Brain does coordinate math.
//
//   image pixel (as sent to the model)
//     -> captured pixel   (x capture_width / image_width; 1 when not downscaled)
//     -> window point     (x image_to_window.x_scale from the Desktop observation;
//                          falls back to 1 / screenshot scale, i.e. 2x Retina -> 0.5)
// Window points are window-local; the Desktop adds the screen origin and
// re-checks the captured frame, so a moved window invalidates the observation
// there (stale_observation), never here by guessing.

function err(code, message) { return Object.assign(new Error(message), { code }); }
const pos = (v) => Number.isFinite(v) && v > 0;

/**
 * Build a mapping record from observation facts. Returns null when the facts
 * are insufficient (then pixel actions are refused, never guessed).
 */
export function makeMapping({ image_width, image_height, capture_width, capture_height, image_to_window, screenshot_scale, window_width, window_height } = {}) {
  const cw = capture_width ?? image_width, ch = capture_height ?? image_height;
  if (![image_width, image_height, cw, ch].every(pos)) return null;
  let xs = image_to_window?.x_scale, ys = image_to_window?.y_scale;
  if (!pos(xs) || !pos(ys)) {
    if (!pos(screenshot_scale)) return null;
    xs = ys = 1 / screenshot_scale;
  }
  const ww = pos(window_width) ? window_width : cw * xs;
  const wh = pos(window_height) ? window_height : ch * ys;
  return Object.freeze({ image_width, image_height, capture_width: cw, capture_height: ch,
    x_scale: (cw / image_width) * xs, y_scale: (ch / image_height) * ys, window_width: ww, window_height: wh });
}

/** Image pixel -> window point. Throws {code:'no_mapping'|'out_of_bounds'}. */
export function imageToWindow(px, py, mapping) {
  if (!mapping) throw err('no_mapping', 'no screenshot mapping for this observation');
  if (!Number.isFinite(px) || !Number.isFinite(py)) throw err('out_of_bounds', 'pixel must be finite');
  if (px < 0 || py < 0 || px >= mapping.image_width || py >= mapping.image_height) throw err('out_of_bounds', `pixel (${px},${py}) is outside the ${mapping.image_width}x${mapping.image_height} screenshot`);
  const x = Math.round(px * mapping.x_scale * 100) / 100;
  const y = Math.round(py * mapping.y_scale * 100) / 100;
  if (x < 0 || y < 0 || x >= mapping.window_width || y >= mapping.window_height) throw err('out_of_bounds', `point (${x},${y}) is outside the window`);
  return { x, y };
}

/** Window centre in points (for a scroll without an explicit point). */
export function windowCenter(mapping) {
  if (!mapping) throw err('no_mapping', 'no screenshot mapping for this observation');
  return { x: Math.floor(mapping.window_width / 2), y: Math.floor(mapping.window_height / 2) };
}
