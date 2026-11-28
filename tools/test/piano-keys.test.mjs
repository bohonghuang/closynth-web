import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stagePianoNote } from '../../src/piano-input.ts';
import { pianoKey, pianoVelocity } from '../../src/piano-keys.ts';

test('black keys take priority only in the upper half, with velocity scaled to their height', () => {
  assert.equal(pianoKey(1, .25), 1);
  assert.equal(pianoKey(1, .5), 2);
  assert.equal(pianoVelocity(1, .375), .75);
  assert.equal(pianoVelocity(2, .375), .375);
});

test('only a sampled key can be triggered; crossing below black keys stays on white keys', () => {
  assert.deepEqual([.5, 1, 2, 3.5].map(x => pianoKey(x, .75)), [0, 2, 4, 5]);
  assert.equal(pianoKey(-1, .25), null);
  assert.equal(pianoKey(1, 1), null);
});

test('rapid moves replace stale hits and a quick release preserves only the last hit', () => {
  const pending = new Map();
  const first = { key: 60, velocity: .5 };
  const latest = { key: 65, velocity: .8 };
  stagePianoNote(pending, 0, first);
  stagePianoNote(pending, 1, first);
  stagePianoNote(pending, 0, { key: 63, velocity: .25 });
  stagePianoNote(pending, 0, latest);
  stagePianoNote(pending, 0, null);
  assert.deepEqual([...pending], [[0, { ...latest, release: true }], [1, first]]);
  stagePianoNote(pending, 0, first);
  assert.deepEqual(pending.get(0), first);
});
