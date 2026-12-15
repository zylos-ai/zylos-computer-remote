import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAxCompact } from '../src/lib/compact-observe.js';

const tree = field => ({ nodes: [
  { ref: 'w1', role: 'AXWindow', title: 'One', ...field(0) },
  { ref: 'w2', role: 'AXWindow', title: 'Two', ...field(1) },
  { ref: 'x', role: 'AXButton', title: 'In two', parent_index: 1, ...field(1) },
  { ref: 'm', role: 'AXMenuBar', title: 'Menu' },
] });
const expected = ['[3] MenuBar "Menu"', '[0] Window "One"', '[1] Window "Two"', '  [2] Button "In two"'];
const lines = snapshot => renderAxCompact(snapshot).split('\n').slice(1);

test('window_node_index (Desktop #35) groups nodes by window', () => {
  assert.deepEqual(lines(tree(i => ({ window_node_index: i }))), expected);
});

test('older window_index is still read', () => {
  assert.deepEqual(lines(tree(i => ({ window_index: i }))), expected);
});

test('window_node_index wins when both fields are present', () => {
  // The stale old field would put both windows in reverse order.
  assert.deepEqual(lines(tree(i => ({ window_node_index: i, window_index: 9 - i }))), expected);
  assert.deepEqual(lines(tree(i => ({ window_index: i, window_node_index: 9 - i }))),
    ['[3] MenuBar "Menu"', '[1] Window "Two"', '  [2] Button "In two"', '[0] Window "One"']);
});
