const test = require('node:test');
const assert = require('node:assert/strict');
const { placeNewGroup } = require('../src/main/sidebar-order');

const app = (id) => ({ type: 'app', id });
const group = (id) => ({ type: 'group', id });

test('a source above the target: the group takes the target slot', () => {
  const order = [app('a'), app('b'), app('c'), app('d')];
  assert.deepEqual(placeNewGroup(order, 'a', 'c', 'g1'), [app('b'), group('g1'), app('d')]);
});

test('a source below the target: the group takes the target slot', () => {
  const order = [app('a'), app('b'), app('c'), app('d')];
  assert.deepEqual(placeNewGroup(order, 'd', 'b', 'g1'), [app('a'), group('g1'), app('c')]);
});

test('adjacent source and target', () => {
  const order = [app('a'), app('b'), app('c')];
  assert.deepEqual(placeNewGroup(order, 'a', 'b', 'g1'), [group('g1'), app('c')]);
  assert.deepEqual(placeNewGroup(order, 'c', 'b', 'g1'), [app('a'), group('g1')]);
});

test('a source not in the top-level order (dragged out of a group)', () => {
  const order = [app('a'), group('g0'), app('c')];
  assert.deepEqual(placeNewGroup(order, 'x', 'c', 'g1'), [app('a'), group('g0'), group('g1')]);
});

test('a target missing from the order: the group is appended', () => {
  const order = [app('a'), app('b')];
  assert.deepEqual(placeNewGroup(order, 'a', 'zzz', 'g1'), [app('b'), group('g1')]);
});

test('the input order is not mutated', () => {
  const order = [app('a'), app('b'), app('c')];
  const copy = structuredClone(order);
  placeNewGroup(order, 'a', 'c', 'g1');
  assert.deepEqual(order, copy);
});
