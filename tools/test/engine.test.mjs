import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { loadSync } from '../../dist/engine/clysm/web/lib.mjs';

const romPath = process.env.ROM || new URL('../../../vgmplay/ROM/pokeemerald.gba', import.meta.url);
const module = await WebAssembly.compile(await readFile(new URL('../../dist/engine/closynth.wasm', import.meta.url)));
const rom = await readFile(romPath);
const bytes = rom.buffer.slice(rom.byteOffset, rom.byteOffset + rom.byteLength);
const settings = { speedMilli: 1000, sampleRate: 32000, fps: 60, resampler: 'nearest' };
const engine = () => loadSync(module).exports;

for (const [env, name, song] of [
  ['SDAT', 'swan_sound_data.sdat', 'BGM_VS_NORAPOKE'],
  ['BCSAR', 'mset.bcsar', 'BGM_CTR_MSET'],
]) {
  test(`${name}: ${song} at 32000 Hz / nearest`, { skip: !process.env[env] }, async t => {
    const file = await readFile(process.env[env]);
    const player = engine();
    const opened = player.openFile(name, file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength), settings);
    const index = opened.songs.indexOf(song);
    assert.ok(index >= 0);
    assert.equal(opened.frameSize, 533);
    player.selectSong(index);
    const initial = player.snapshot(-1);
    const pcm = new Float32Array(2 * opened.frameSize);
    let peak = 0;
    let elapsed = 0;
    const blocks = 240;
    for (let i = 0; i < blocks; i++) {
      const start = performance.now();
      assert.equal(player.renderInto(pcm, false, true), false);
      elapsed += performance.now() - start;
      for (const sample of pcm) {
        assert.ok(Number.isFinite(sample));
        peak = Math.max(peak, Math.abs(sample));
      }
    }
    if (env === 'SDAT') {
      const live = player.snapshot(-1);
      const addedChannel = live.channels.find(row => !initial.channels.some(old => old.index === row.index));
      const addedTrack = live.tracks.find(row => !initial.tracks.some(old => old.index === row.index));
      assert.ok(addedTrack?.rows.length, 'allocated track must have an event catalog');
      assert.ok(addedChannel, 'allocated channel must appear in the snapshot');
      player.setChannel('mute', addedChannel.index);
      assert.equal(player.snapshot(-1).channels.find(row => row.index === addedChannel.index).enabled, false);
      player.resetSong();
      const reset = player.snapshot(-1);
      assert.deepEqual(reset.channels.map(row => row.index), initial.channels.map(row => row.index));
      assert.deepEqual(reset.tracks.map(row => row.index), initial.tracks.map(row => row.index));
    }
    assert.ok(peak > 0, 'expected audible PCM');
    const budget = blocks * opened.frameSize / settings.sampleRate * 1000;
    t.diagnostic(`${budget.toFixed(0)} ms audio in ${elapsed.toFixed(1)} ms (${(budget / elapsed).toFixed(2)}× realtime)`);
  });
}

test('real ROM, transport state, channel overrides and output rate changes', () => {
  const player = engine();
  const opened = player.openFile('pokeemerald.gba', bytes, settings);
  assert.equal(opened.songs[0], '0');
  const song = opened.songs.indexOf('390');
  assert.ok(song >= 0);
  assert.ok(opened.resamplers.includes('nearest'));
  assert.equal(opened.frameSize, 533);
  player.selectSong(song);
  const first = player.snapshot(4);
  assert.ok(first.tracks.length > 0);
  const program = first.channelFields.indexOf('program');
  const trackZero = player.snapshot(-1).tracks.find(row => row.index === 0);
  const programChange = trackZero.rows.indexOf('PROGRAM-CHANGE');
  assert.ok(program >= 0 && programChange >= 0);
  player.jumpTrack(0, programChange, false);
  assert.equal(player.snapshot(4).channels[0].fields[program], first.channels[0].fields[program]);
  player.jumpTrack(0, programChange, true);
  assert.notEqual(player.snapshot(4).channels[0].fields[program], first.channels[0].fields[program]);
  player.resetSong();
  const pcm = new Float32Array(1066);
  let nonzero = [false, false];
  let keys = false, moved = false, countdown = false;
  for (let i = 0; i < 60 && !(nonzero.every(Boolean) && keys && moved && countdown); i++) {
    assert.equal(player.renderInto(pcm, false), false);
    pcm.forEach((sample, j) => {
      assert.ok(Number.isFinite(sample));
      if (sample !== 0) nonzero[j & 1] = true;
    });
    const snapshot = player.snapshot(4);
    keys ||= snapshot.channels.some(channel => channel.keys.some(Boolean));
    moved ||= snapshot.tracks.some((track, j) => track.position !== first.tracks[j].position);
    countdown = snapshot.tracks.some(track => track.remaining > 0 && track.remaining < 1);
  }
  assert.ok(nonzero.every(Boolean) && keys && moved && countdown, JSON.stringify({ nonzero, keys, moved, countdown }));
  const waiting = player.snapshot(-1).tracks.find(row => row.remaining > 0 && row.remaining < 1);
  assert.ok(waiting);
  player.jumpTrack(waiting.index, waiting.position, false);
  const reset = player.snapshot(-1).tracks.find(row => row.index === waiting.index);
  assert.equal(reset.position, waiting.position);
  assert.equal(reset.remaining, 0);
  assert.ok(reset.eventSerial > waiting.eventSerial);
  player.jumpTrack(waiting.index, waiting.total - 1, false);
  const jumped = player.snapshot(-1).tracks.find(row => row.index === waiting.index);
  assert.equal(jumped.position, waiting.total - 1);
  assert.equal(jumped.remaining, 0);

  const before = player.snapshot(4);
  const track = before.tracks.find(track => track.position + 1 < track.total);
  assert.ok(track);
  const history = player.snapshot(-1).tracks.find(row => row.index === track.index);
  assert.equal(history.rows.length, track.total);
  assert.equal(history.rows[track.position], track.rows[0]);
  assert.strictEqual(player.snapshot(-1).tracks.find(row => row.index === track.index).rows, history.rows);
  player.stepTrack(track.index, 1, false);
  const stepped = player.snapshot(4).tracks.find(row => row.index === track.index);
  assert.equal(stepped.position, track.position + 1);
  assert.equal(stepped.remaining, 0);
  const nextHistory = player.snapshot(-1).tracks.find(row => row.index === track.index);
  assert.strictEqual(nextHistory.rows, history.rows);
  assert.ok(nextHistory.eventSerial > history.eventSerial);
  assert.equal(nextHistory.rows[stepped.position], stepped.rows[0]);

  const index = before.channels[0].index;
  player.setChannel('mute', index);
  assert.equal(player.snapshot(4).channels[0].enabled, false);
  player.setChannel('solo', index);
  assert.deepEqual(player.snapshot(4).channels.filter(channel => channel.enabled).map(channel => channel.index), [index]);
  player.setChannel('solo', index);
  assert.ok(player.snapshot(4).channels.every(channel => channel.enabled));
  player.setChannel('invert', 0);
  assert.ok(player.snapshot(4).channels.every(channel => !channel.enabled));
  player.setChannel('invert', 0);

  const original = player.snapshot(4);
  assert.equal(player.configure({ ...settings, sampleRate: 44100 }), 735);
  assert.deepEqual(player.snapshot(4), original);
  const resized = new Float32Array(1470);
  assert.equal(player.renderInto(resized, false), false);
  assert.ok(resized.every(Number.isFinite));
  player.enterSynth();
  const frozen = player.snapshot(4).tracks.map(track => track.position);
  assert.equal(player.renderInto(resized, true), false);
  assert.deepEqual(player.snapshot(4).tracks.map(track => track.position), frozen);
});

test('manual piano notes use channel instruments, velocity and note-off', () => {
  const player = engine();
  const opened = player.openFile('pokeemerald.gba', bytes, settings);
  const song = opened.songs.indexOf('390');
  const pcm = new Float32Array(opened.frameSize * 2);
  const key = 60;
  const channel = 1;
  const sounding = () => !!(player.snapshot(0).channels[channel].keys[key >>> 5] & (1 << (key & 31)));

  function audition(velocity) {
    player.selectSong(song);
    const events = player.snapshot(-1).tracks.find(track => track.index === channel).rows;
    player.jumpTrack(channel, events.indexOf('PROGRAM-CHANGE'), true);
    assert.equal(player.noteOn(channel, key, velocity), true);
    let peak = 0;
    for (let i = 0; i < 8; i++) {
      player.renderInto(pcm, true);
      for (const sample of pcm) peak = Math.max(peak, Math.abs(sample));
    }
    assert.ok(sounding());
    player.noteOff(channel, key);
    for (let i = 0; i < 90 && sounding(); i++) player.renderInto(pcm, true);
    assert.equal(sounding(), false);
    return peak;
  }

  const soft = audition(.25);
  const hard = audition(.9);
  assert.ok(soft > 0 && hard > soft, `soft=${soft}, hard=${hard}`);
});

test('empty, unknown and unavailable backends do not open', () => {
  assert.throws(() => engine().openFile('empty.gba', new Uint8Array(0).buffer, settings));
  assert.throws(() => engine().openFile('valid.unknown', bytes, settings), /Unrecognized file format/);
  assert.throws(() => engine().openFile('valid.sdat', bytes, settings), /backend/i);
});
