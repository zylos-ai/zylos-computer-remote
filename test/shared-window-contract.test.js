import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const own = new URL('../src/lib/window-actions.js', import.meta.url);
const peers = [
  new URL('../../zylos-openmax/src/cli/window-actions.js', import.meta.url),
  new URL('../../coco-computer-use-desktop/src/core/window-action-contract.js', import.meta.url),
];
test('all available workspace window action contract copies are byte-identical', t => {
  if (!peers.every(p => fs.existsSync(p))) return t.skip('cross-repository sources are not present in this checkout');
  const canonical = fs.readFileSync(own);
  for (const peer of peers) assert.deepEqual(fs.readFileSync(peer), canonical, peer.pathname);
});
