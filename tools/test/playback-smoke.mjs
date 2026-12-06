import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { test } from 'node:test';
import { loadSync } from '../../dist/engine/clysm/web/lib.mjs';

const files = process.argv.slice(2);
assert.ok(files.length, 'Pass at least one music file to test');
const module = await WebAssembly.compile(await readFile(new URL('../../dist/engine/closynth.wasm', import.meta.url)));
const settings = { speedMilli: 1000, sampleRate: 32000, fps: 60, resampler: 'nearest' };

for (const path of files) {
  const name = basename(path);
  test(`${name} renders audible PCM`, async () => {
    const file = await readFile(path);
    const bytes = file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength);
    const player = loadSync(module).exports;
    const { songs, frameSize } = player.openFile(name, bytes, settings);
    assert.ok(songs.length, 'expected a playable song');
    assert.equal(frameSize, 533);
    const pcm = new Float32Array(2 * frameSize);
    let audible = false;
    for (let i = 0; i < 2 * settings.fps && !audible; i++) {
      const ended = player.renderInto(pcm, false);
      for (const sample of pcm) {
        assert.ok(Number.isFinite(sample), 'expected finite PCM');
        audible ||= sample !== 0;
      }
      if (ended) break;
    }
    assert.deepEqual(player.eventErrorMessages(0), [], 'unexpected note-on errors');
    assert.ok(audible, 'expected non-silent PCM within the first two seconds');
  });
}
