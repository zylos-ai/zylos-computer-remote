import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const own = new URL('../src/lib/window-actions.js', import.meta.url);
const peers = process.env.COMPUTER_REMOTE_CONTRACT_PEERS ? process.env.COMPUTER_REMOTE_CONTRACT_PEERS.split(path.delimiter).filter(Boolean) : [
  new URL('../../zylos-openmax/src/cli/window-actions.js', import.meta.url),
  new URL('../../coco-computer-use-desktop/src/core/window-action-contract.js', import.meta.url),
];
test('all available workspace window action contract copies are byte-identical', t => {
  if (process.env.COMPUTER_REMOTE_CONTRACT_PEERS) {
    assert.ok(peers.length > 0 && peers.every(p => fs.existsSync(p)), 'Explicit contract peers must exist');
  } else if (!peers.every(p => fs.existsSync(p))) return t.skip('cross-repository sources are not present in this checkout');
  const canonical = fs.readFileSync(own);
  for (const peer of peers) assert.ok(fs.readFileSync(peer).equals(canonical), `Window contract differs: ${peer.pathname || peer}`);
});
