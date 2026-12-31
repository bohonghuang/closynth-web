import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeInstrumentWav } from '../../src/instrument-wav.ts';

const tag = (view, offset) => String.fromCharCode(...new Uint8Array(view.buffer, offset, 4));

function readWav(bytes) {
  const view = new DataView(bytes);
  assert.equal(tag(view, 0), 'RIFF');
  assert.equal(view.getUint32(4, true), bytes.byteLength - 8);
  assert.equal(tag(view, 8), 'WAVE');
  assert.equal(tag(view, 12), 'fmt ');
  assert.equal(view.getUint32(16, true), 16);
  assert.equal(view.getUint16(20, true), 1);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(tag(view, 36), 'data');
  const dataBytes = view.getUint32(40, true);
  assert.equal(bytes.byteLength, 44 + dataBytes);
  return {
    channels: view.getUint16(22, true),
    rate: view.getUint32(24, true),
    byteRate: view.getUint32(28, true),
    blockAlign: view.getUint16(32, true),
    samples: Array.from({ length: dataBytes / 2 }, (_, i) => view.getInt16(44 + 2 * i, true)),
  };
}

test('WAV keeps native stereo rate and interleaving across chunks and clips to PCM limits', () => {
  const wav = encodeInstrumentWav([Float32Array.of(-2, 0.5, -0.5), Float32Array.of(2, NaN, Infinity)], 16799, 2);
  assert.deepEqual(readWav(wav), {
    channels: 2, rate: 16799, byteRate: 67196, blockAlign: 4,
    samples: [-32768, 16384, -16384, 32767, 0, 32767],
  });
});

test('empty mono WAV is valid, but incomplete stereo frames are rejected', () => {
  assert.deepEqual(readWav(encodeInstrumentWav([], 8000, 1)), {
    channels: 1, rate: 8000, byteRate: 16000, blockAlign: 2, samples: [],
  });
  assert.throws(() => encodeInstrumentWav([Float32Array.of(0)], 8000, 2), /whole frames/);
});
