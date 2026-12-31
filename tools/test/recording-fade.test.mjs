import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordViewport } from '../../src/recording.ts';

for (const fadeSeconds of [0, 1, 2]) {
  test(`WAV keeps the requested duration and applies a ${fadeSeconds}s export fade`, async () => {
    const sampleRate = 8000;
    const limit = sampleRate * 2;
    let position = 0;
    const { blob, extension } = await recordViewport(null, {
      container: 'auto', duration: 2, fadeSeconds, sampleRate, fps: 60,
      audio: { codec: 'pcm-s16', bitrate: 128000 },
    }, new AbortController().signal, async () => {
      const start = position;
      position = Math.min(position + 3001, limit);
      const pcm = new Float32Array((position - start) * 2);
      for (let i = 0; i < pcm.length; i += 2) { pcm[i] = 0.5; pcm[i + 1] = -0.25; }
      return { start, pcm, done: position === limit };
    }, () => {});
    assert.equal(extension, '.wav');
    const wav = Buffer.from(await blob.arrayBuffer());
    let offset = 12;
    while (offset < wav.length && wav.toString('ascii', offset, offset + 4) !== 'data') {
      const length = wav.readUInt32LE(offset + 4);
      offset += 8 + length + (length % 2);
    }
    assert.equal(wav.readUInt32LE(offset + 4), limit * 4);
    const fadeStart = limit - fadeSeconds * sampleRate;
    for (let frame = 0; frame < limit; frame++) {
      const gain = frame <= fadeStart ? 1 : (limit - 1 - frame) / (limit - 1 - fadeStart);
      const left = wav.readInt16LE(offset + 8 + frame * 4);
      const right = wav.readInt16LE(offset + 10 + frame * 4);
      assert.ok(Math.abs(left - gain * 16384) <= 1 && Math.abs(right + gain * 8192) <= 1,
        `Unexpected stereo gain at sample ${frame}: ${left}, ${right}`);
    }
  });
}
