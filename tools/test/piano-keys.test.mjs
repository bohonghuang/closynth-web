import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pianoKey, pianoVelocity, tracePiano } from '../../src/piano-keys.ts';

function transitions(from, to) {
  const hits = [];
  tracePiano(from, to, (key, y) => {
    if (hits.length && hits.at(-1).key === key) return;
    hits.push({ key, velocity: key === null ? null : pianoVelocity(key, y) });
  });
  return hits;
}

test('black keys take priority only in the upper half, with velocity scaled to their height', () => {
  assert.equal(pianoKey(1, .25), 1);
  assert.equal(pianoKey(1, .5), 2);
  assert.equal(pianoVelocity(1, .375), .75);
  assert.equal(pianoVelocity(2, .375), .375);
});

test('a single move follows every crossed key in order, excluding untouched black keys', () => {
  assert.deepEqual(transitions({ x: .5, y: .75 }, { x: 3.5, y: .75 }).map(hit => hit.key), [0, 2, 4, 5]);
  assert.deepEqual(transitions({ x: 3.5, y: .25 }, { x: .5, y: .25 }).map(hit => hit.key), [5, 4, 3, 2, 1, 0]);
  assert.deepEqual(transitions({ x: .5, y: .5 }, { x: 2.5, y: .5 }).map(hit => hit.key), [0, 2, 4]);
});

test('diagonal movement uses entry velocity, including entry at a black key’s bottom edge', () => {
  const hits = transitions({ x: .5, y: .8 }, { x: 1.5, y: .2 });
  assert.deepEqual(hits.map(hit => hit.key), [0, 1, 2]);
  assert.equal(hits[1].velocity, 1);
  assert.ok(Math.abs(hits[2].velocity - .32) < 1e-10);
  assert.deepEqual(transitions({ x: 1.2, y: -.3 }, { x: 1.2, y: 1.3 }).map(hit => hit.key), [null, 1, 2, null]);
});
