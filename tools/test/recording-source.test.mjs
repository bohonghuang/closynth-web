import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecordingSource, recordingFps, recordingSeconds } from '../../src/recording-source.ts';

test('video frames select the matching engine block without splitting or drifting the PCM timeline', () => {
  const rate = 32000;
  const blockFrames = 269;
  let rendered = 0;
  let displayed;
  const source = new RecordingSource(rate, blockFrames, pcm => {
    for (let i = 0; i < pcm.length; i += 2) {
      pcm[i] = rendered;
      pcm[i + 1] = -1 - rendered++;
    }
    return false;
  }, () => ({ start: rendered - blockFrames }));
  let cursor = 0;
  for (let frame = 0; frame < recordingSeconds * recordingFps; frame++) {
    const { start, pcm, snapshot } = source.next();
    if (snapshot) displayed = snapshot.start;
    assert.equal(start, cursor);
    assert.equal(displayed, start - start % blockFrames);
    assert.equal(pcm.length / 2, Math.floor((frame + 1) * rate / recordingFps) - start);
    for (let i = 0; i < pcm.length; i += 2) {
      if (pcm[i] !== cursor || pcm[i + 1] !== -1 - cursor) assert.fail(`Lost PCM at ${cursor}`);
      cursor++;
    }
  }
  assert.equal(cursor, recordingSeconds * rate);
});

test('retains the last partial block and leaves the rest of the video silent', () => {
  const source = new RecordingSource(360, 4, pcm => {
    pcm.set([1, -1, 2, -2, 3, -3, 4, -4]);
    return true;
  }, () => ({ finished: true }));
  assert.deepEqual(source.next(), { start: 0, pcm: Float32Array.of(1, -1, 2, -2, 3, -3, 4, -4, 0, 0, 0, 0), snapshot: { finished: true } });
  assert.deepEqual(source.next(), { start: 6, pcm: new Float32Array(12), snapshot: undefined });
});

test('audio-only batches preserve adjacent stereo samples at the requested rate', () => {
  const rate = 44100;
  let cursor = 0;
  const source = new RecordingSource(rate, 727, pcm => {
    for (let i = 0; i < pcm.length; i += 2) {
      pcm[i] = cursor;
      pcm[i + 1] = -++cursor;
    }
    return false;
  });
  for (let seconds = 0; seconds < 3; seconds++) {
    const { start, pcm, snapshot } = source.next(recordingFps);
    assert.equal(start, seconds * rate);
    assert.equal(pcm.length, 2 * rate);
    assert.equal(pcm[0], start);
    assert.equal(pcm.at(-1), -(start + rate));
    assert.equal(snapshot, undefined);
  }
});
