import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stagePianoNote } from '../../src/piano-input.ts';
import { pianoKey, pianoVelocity, pianoWindow } from '../../src/piano-keys.ts';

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

test('split keyboard fits the full chord, preferring medium when ranges overlap or none fit', () => {
  const keys = (...notes) => {
    const words = [0, 0, 0, 0];
    for (const key of notes) words[key >> 5] |= 1 << (key & 31);
    return words;
  };
  for (const [notes, extra, first, last] of [
    [[], undefined, 36, 95], [[0, 59], undefined, 0, 59], [[60, 119], undefined, 60, 119],
    [[36, 59], undefined, 36, 95], [[60, 95], undefined, 36, 95], [[0, 127], undefined, 36, 95],
    [[64], 119, 60, 119], [[120], undefined, 36, 95], [[31, 32], undefined, 0, 59],
  ]) {
    const window = pianoWindow(keys(...notes), extra);
    assert.equal(window.whites, 35);
    assert.equal(pianoKey(0, .25, window), first);
    assert.equal(pianoKey(1, .25, window), first + 1);
    assert.equal(pianoKey(window.whites - .01, .75, window), last);
    assert.equal(pianoKey(window.whites, .75, window), null);
  }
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
