import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordViewport } from '../../src/recording.ts';

for (const [fadeInSeconds, fadeOutSeconds, duration = 2] of [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [2, 2],
  [0, 1, 0.75], [0, 1, 1.5]]) {
  test(`WAV ends at ${duration}s with ${fadeInSeconds}s fade in and ${fadeOutSeconds}s fade out against a 2s limit`, async () => {
    const sampleRate = 8000;
    const limit = sampleRate * 2;
    const end = duration * sampleRate;
    let position = 0;
    const { blob, extension } = await recordViewport(null, {
      container: 'auto', duration: 2, fadeInSeconds, fadeOutSeconds, sampleRate, fps: 60,
      audio: { codec: 'pcm-s16', bitrate: 128000 },
    }, new AbortController().signal, async () => {
      const start = position;
      position = Math.min(position + 3001, end);
      const pcm = new Float32Array((position - start) * 2);
      for (let i = 0; i < pcm.length; i += 2) { pcm[i] = 0.5; pcm[i + 1] = -0.25; }
      return { start, pcm, done: position === end };
    }, () => {});
    assert.equal(extension, '.wav');
    const wav = Buffer.from(await blob.arrayBuffer());
    let offset = 12;
    while (offset < wav.length && wav.toString('ascii', offset, offset + 4) !== 'data') {
      const length = wav.readUInt32LE(offset + 4);
      offset += 8 + length + (length % 2);
    }
    assert.equal(wav.readUInt32LE(offset + 4), end * 4);
    for (let frame = 0; frame < end; frame++) {
      const gainIn = fadeInSeconds ? Math.min(1, frame / (fadeInSeconds * sampleRate)) : 1;
      const gainOut = fadeOutSeconds ? Math.min(1, (limit - 1 - frame) / (fadeOutSeconds * sampleRate - 1)) : 1;
      const gain = gainIn * gainOut;
      const left = wav.readInt16LE(offset + 8 + frame * 4);
      const right = wav.readInt16LE(offset + 10 + frame * 4);
      assert.ok(Math.abs(left - gain * 16384) <= 1 && Math.abs(right + gain * 8192) <= 1,
        `Unexpected stereo gain at sample ${frame}: ${left}, ${right}`);
    }
  });
}
