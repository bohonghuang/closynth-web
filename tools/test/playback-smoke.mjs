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
    const { libraries, errors } = player.addLibraries([await readInput(path)], settings);
    assert.deepEqual(errors, []);
    assertAudible(player, player.selectSong(libraries[0].id, -1, settings).frameSize);
  });
}

test('subtick changes resize PCM without resetting the song', async () => {
  const player = loadSync(module).exports;
  const doubled = { ...settings, subtick: 2 };
  const { libraries, errors } = player.addLibraries([await readInput(files[0])], doubled);
  assert.deepEqual(errors, []);
  const { frameSize } = player.selectSong(libraries[0].id, -1, doubled);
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
    assert.throws(() => player.addLibraries([patch], settings), /No recognized backend input/);
    assert.throws(() => player.addLibraries([library, patch, { ...library, name: 'other.GSFLIB' }], settings),
      /Multiple music libraries cannot be mixed/);
    for (const inputs of [[library, patch, invalid], [patch, library, invalid], [patch, invalid, library]]) {
      const { libraries: [added], errors } = player.addLibraries(inputs, settings);
      assert.deepEqual(errors, []);
      assert.equal(added.name, library.name);
      assert.deepEqual(added.songs.map(song => song.name), [patch.name, invalid.name]);
      const [first, second] = added.songs;
      const { frameSize, song } = player.selectSong(added.id, -1, settings);
      assert.equal(song, first.id);
      assertAudible(player, frameSize);
      assert.throws(() => player.selectSong(added.id, second.id, settings));
      player.selectSong(added.id, first.id, settings);
      assertAudible(player, frameSize);
      player.removeLibrary(added.id);
      player.clearPlayer();
    }
  });

  test('libraries coexist, retain ordered edits, and reopen from the beginning', async () => {
    const patch = await readInput(join(psf, 'emerald.minigsf'));
    const gsf = await readInput(join(psf, 'emerald.gsflib'));
    const gbs = await readInput(files[0]);
    const player = loadSync(module).exports;
    const broken = { name: 'broken.gba', bytes: new ArrayBuffer(0) };
    const { libraries: [gba, gb], errors } = player.addLibraries([gsf, broken, gbs], settings);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /^broken\.gba:/);
    assert.deepEqual([gba.name, gb.name], [gsf.name, gbs.name]);
    const entry = player.appendSongFiles(gba.id, [patch]).songs.at(-1);
    assert.equal(entry.name, patch.name);
    let list = player.appendSongExpression(gba.id, '(1 "2" 1)');
    assert.deepEqual(list.songs.slice(-4).map(song => song.name), [patch.name, '1', '2', '1']);
    list = player.appendSongExpression(gba.id, '"3"');
    assert.equal(list.songs.at(-1).name, '3');
    list = player.appendSongExpression(gba.id, '4');
    assert.equal(list.songs.at(-1).name, '4');
    assert.deepEqual(player.appendSongExpression(gba.id, '()').songs, list.songs);
    for (const expression of ['(', '1 2', '(1 . 2)', '#.(+ 1 1)']) {
      assert.throws(() => player.appendSongExpression(gba.id, expression));
    }
    const { frameSize } = player.selectSong(gba.id, entry.id, settings);
    const initial = player.snapshot(-1).tracks.map(track => track.position);
    assertAudible(player, frameSize);
    assert.notDeepEqual(player.snapshot(-1).tracks.map(track => track.position), initial);
    player.selectSong(gba.id, entry.id, settings);
    assert.deepEqual(player.snapshot(-1).tracks.map(track => track.position), initial);
    assertAudible(player, player.selectSong(gb.id, -1, settings).frameSize);
    player.selectSong(gba.id, entry.id, settings);
    assert.deepEqual(player.snapshot(-1).tracks.map(track => track.position), initial);
    const remaining = player.removeSong(gba.id, entry.id).songs;
    assert.deepEqual(remaining, list.songs.filter(song => song.id !== entry.id));
    const empty = player.addLibraries([gbs, patch], settings).libraries[0];
    assert.deepEqual(player.removeSong(empty.id, empty.songs[0].id).songs, []);
    assert.equal(player.selectSong(empty.id, -1, settings).song, -1);
    player.removeLibrary(gb.id);
    assert.throws(() => player.selectSong(gb.id, -1, settings), /no longer exists/);
  });
}
