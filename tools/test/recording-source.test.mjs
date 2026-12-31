import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecordingSource } from '../../src/recording-source.ts';

for (const [rate, fps, blockFrames] of [[32000, 47, 681], [32000, 60, 267], [44100, 60, 735]]) {
  test(`video uses the PCM onset of each sampled block (${rate} Hz, ${fps} FPS, ${blockFrames} samples/block)`, () => {
    let rendered = 0;
    const source = new RecordingSource(rate, fps, blockFrames, pcm => {
      for (let i = 0; i < pcm.length; i += 2) {
        pcm[i] = rendered;
        pcm[i + 1] = -1 - rendered++;
      }
      return false;
    }, () => ({ start: rendered - blockFrames }));
    const limit = rate * 2;
    const ticks = Math.ceil((limit + blockFrames) * fps / rate);
    const starts = [...new Set(Array.from({ length: ticks }, (_, i) =>
      Math.floor(i * rate / fps / blockFrames) * blockFrames).filter(start => start < limit))];
    let cursor = 0;
    for (const [i, expected] of starts.entries()) {
      const { start, pcm, snapshot, done } = source.next(1, limit);
      assert.equal(start, cursor);
      assert.equal(start, expected);
      assert.equal(snapshot.start, start);
      assert.equal(pcm.length / 2, (starts[i + 1] ?? limit) - start);
      assert.equal(done, false);
      for (let j = 0; j < pcm.length; j += 2) {
        if (pcm[j] !== cursor || pcm[j + 1] !== -1 - cursor) assert.fail(`Lost PCM at ${cursor}`);
        cursor++;
      }
    }
    assert.equal(cursor, limit);
  });
}

test('returns the last partial video frame without padding and signals natural song end', () => {
  let rendered = 0;
  const source = new RecordingSource(360, 60, 3, pcm => {
    for (let i = 0; i < pcm.length; i += 2) { pcm[i] = ++rendered; pcm[i + 1] = -rendered; }
    return rendered === 9;
  }, () => ({ start: rendered - 3 }));
  assert.deepEqual(source.next(), { start: 0, pcm: Float32Array.of(1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6), snapshot: { start: 0 }, done: false });
  assert.deepEqual(source.next(), { start: 6, pcm: Float32Array.of(7, -7, 8, -8, 9, -9), snapshot: { start: 6 }, done: true });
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

test('pads an early song end to the fade export limit without changing the last picture', () => {
  let rendered = 0;
  const source = new RecordingSource(12, 3, 2, pcm => {
    pcm.fill(++rendered);
    return rendered === 3;
  }, () => ({ frame: rendered }));
  const first = source.next(1, 11, true);
  assert.deepEqual(first.pcm, Float32Array.of(1, 1, 1, 1, 2, 2, 2, 2));
  const partial = source.next(1, 11, true);
  assert.deepEqual(partial.pcm, Float32Array.of(3, 3, 3, 3, 0, 0, 0, 0));
  assert.deepEqual(partial.snapshot, { frame: 3 });
  assert.equal(partial.done, false);
  assert.deepEqual(source.next(1, 11, true), {
    start: 8, pcm: new Float32Array(6), snapshot: undefined, done: true,
  });
  assert.equal(rendered, 3);
});
