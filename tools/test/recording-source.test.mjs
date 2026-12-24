import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecordingSource } from '../../src/recording-source.ts';

test('video frames select the matching engine block without splitting or drifting the PCM timeline', () => {
  const rate = 32000;
  const fps = 47;
  const blockFrames = 269;
  let rendered = 0;
  let displayed;
  const source = new RecordingSource(rate, fps, blockFrames, pcm => {
    for (let i = 0; i < pcm.length; i += 2) {
      pcm[i] = rendered;
      pcm[i + 1] = -1 - rendered++;
    }
    return false;
  }, () => ({ start: rendered - blockFrames }));
  let cursor = 0;
  const duration = 2;
  for (let frame = 0; frame < duration * fps; frame++) {
    const { start, pcm, snapshot } = source.next();
    if (snapshot) displayed = snapshot.start;
    assert.equal(start, cursor);
    assert.equal(displayed, start - start % blockFrames);
    assert.equal(pcm.length / 2, Math.floor((frame + 1) * rate / fps) - start);
    for (let i = 0; i < pcm.length; i += 2) {
      if (pcm[i] !== cursor || pcm[i + 1] !== -1 - cursor) assert.fail(`Lost PCM at ${cursor}`);
      cursor++;
    }
  }
  assert.equal(cursor, duration * rate);
});

test('returns the last partial frame without padding and signals the end on that frame', () => {
  const source = new RecordingSource(360, 60, 7, pcm => {
    pcm.set([1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7]);
    return true;
  }, () => ({ finished: true }));
  assert.deepEqual(source.next(), { start: 0, pcm: Float32Array.of(1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6), snapshot: { finished: true }, done: false });
  assert.deepEqual(source.next(), { start: 6, pcm: Float32Array.of(7, -7), snapshot: undefined, done: true });
});

test('audio-only batches preserve adjacent stereo samples at the requested rate', () => {
  const rate = 44100;
  const fps = 30;
  const block = 727;
  let cursor = 0;
  const source = new RecordingSource(rate, fps, block, pcm => {
    for (let i = 0; i < pcm.length; i += 2) {
      pcm[i] = cursor;
      pcm[i + 1] = -++cursor;
    }
    return cursor === 62 * block;
  });
  const first = source.next(fps);
  assert.equal(first.start, 0);
  assert.equal(first.pcm.length, 2 * rate);
  assert.equal(first.pcm.at(-1), -rate);
  assert.equal(first.done, false);
  const last = source.next(fps);
  assert.equal(last.start, rate);
  assert.equal(last.pcm.length, 2 * (62 * block - rate));
  assert.equal(last.pcm[0], rate);
  assert.equal(last.pcm.at(-1), -62 * block);
  assert.equal(last.done, true);
});

test('signals the end on an exact frame boundary without requesting another engine block', () => {
  const source = new RecordingSource(32000, 50, 640, pcm => {
    pcm.fill(1);
    return true;
  });
  const last = source.next();
  assert.equal(last.pcm.length, 1280);
  assert.equal(last.pcm.at(-1), 1);
  assert.equal(last.done, true);
});
