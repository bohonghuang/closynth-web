import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { loadSync } from '../../dist/engine/clysm/web/lib.mjs';

const files = process.argv.slice(2);
assert.ok(files.length, 'Pass at least one music file to test');
const module = await WebAssembly.compile(await readFile(new URL('../../dist/engine/closynth.wasm', import.meta.url)));
const settings = { speedMilli: 1000, sampleRate: 32000, fps: 60, subtick: 1, resampler: 'nearest' };

async function readInput(path) {
  const file = await readFile(path);
  return { name: basename(path), bytes: file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) };
}

function assertAudible(player, frameSize, subtick = 1) {
  assert.equal(frameSize, Math.round(settings.sampleRate / (settings.fps * subtick)));
  const pcm = new Float32Array(2 * frameSize);
  let audible = false;
  for (let i = 0; i < 2 * settings.fps * subtick && !audible; i++) {
    const ended = player.renderInto(pcm, false);
    for (const sample of pcm) {
      assert.ok(Number.isFinite(sample), 'expected finite PCM');
      audible ||= sample !== 0;
    }
    if (ended) break;
  }
  assert.deepEqual(player.eventErrorMessages(0), [], 'unexpected note-on errors');
  assert.ok(audible, 'expected non-silent PCM within the first two seconds');
}

for (const path of files) {
  test(`${basename(path)} renders audible PCM`, async () => {
    const player = loadSync(module).exports;
    const { songs, frameSize } = player.openFiles([await readInput(path)], settings);
    assert.ok(songs.length, 'expected a playable song');
    assertAudible(player, frameSize);
  });
}

test('subtick changes resize PCM without resetting the song', async () => {
  const player = loadSync(module).exports;
  const doubled = { ...settings, subtick: 2 };
  const { frameSize } = player.openFiles([await readInput(files[0])], doubled);
  assertAudible(player, frameSize, 2);
  const before = player.snapshot(-1).tracks.map(track => track.position);
  const smaller = player.configure({ ...settings, subtick: 4 });
  assert.deepEqual(player.snapshot(-1).tracks.map(track => track.position), before);
  assertAudible(player, smaller, 4);
  assertAudible(player, player.configure(settings));
});

const psf = process.env.PSF_FIXTURES;
if (psf) {
  test('one backend input anywhere in the selection, with the remaining files as songs', async () => {
    const patch = await readInput(join(psf, 'emerald.minigsf'));
    const library = await readInput(join(psf, 'emerald.gsflib'));
    const invalid = { name: 'invalid.minigsf', bytes: new ArrayBuffer(0) };
    const player = loadSync(module).exports;
    assert.throws(() => player.openFiles([patch], settings), /No recognized backend input/);
    assert.throws(() => player.openFiles([library, patch, { ...library, name: 'other.GSFLIB' }], settings),
      /Multiple backend inputs: emerald\.gsflib and other\.GSFLIB/);
    for (const inputs of [[library, patch, invalid], [patch, library, invalid], [patch, invalid, library]]) {
      const { name, songs, frameSize } = player.openFiles(inputs, settings);
      assert.equal(name, library.name);
      assert.deepEqual(songs, [patch.name, invalid.name]);
      assertAudible(player, frameSize);
      assert.throws(() => player.selectSong(1));
      player.selectSong(0);
      assertAudible(player, frameSize);
    }
  });
}
