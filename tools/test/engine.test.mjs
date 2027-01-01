import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { loadSync } from '../../dist/engine/clysm/web/lib.mjs';

const romPath = process.env.ROM || new URL('../../../vgmplay/ROM/pokeemerald.gba', import.meta.url);
const module = await WebAssembly.compile(await readFile(new URL('../../dist/engine/closynth.wasm', import.meta.url)));
const settings = { speedMilli: 1000, sampleRate: 32000, fps: 60, subtick: 1, resampler: 'nearest' };
const engine = () => loadSync(module).exports;

let realRom;
function romBytes() {
  return realRom ??= readFile(romPath).then(rom => rom.buffer.slice(rom.byteOffset, rom.byteOffset + rom.byteLength));
}

function addLibrary(player, input, options = settings) {
  const { libraries, errors } = player.addLibraries([input], options);
  assert.deepEqual(errors, []);
  return libraries[0];
}

// Two note-ons use a Game Freak DPCM sample that parses but cannot play.
function compressedSampleRom() {
  const image = new Uint8Array(0x740);
  const view = new DataView(image.buffer);
  const pointer = (at, offset) => view.setUint32(at, 0x08000000 + offset, true);
  for (let i = 0; i < 20; i++) pointer(i * 8, i ? 0xac : 0xa0);
  for (const [header, track] of [[0xa0, 0xc0], [0xac, 0xe0]]) {
    image[header] = 1;
    pointer(header + 4, 0x100);
    pointer(header + 8, track);
  }
  image.set([0xbd, 0, 0xd0, 60, 100, 0xd0, 62, 100, 0xbd, 1, 0x90, 0xb1], 0xc0);
  image[0xe0] = 0xb1;
  for (let program = 1; program < 128; program++) image[0x100 + program * 12] = 1;
  pointer(0x104, 0x700);
  image[0x700] = 1;
  return image.buffer;
}

function waveformRom(length, loop, cycle = [...Array(16).fill(192), ...Array(16).fill(64)]) {
  const image = new Uint8Array(0x711 + length);
  image.set(new Uint8Array(compressedSampleRom()));
  const view = new DataView(image.buffer);
  image[0x700] = 0;
  image[0x703] = loop ? 0x40 : 0;
  view.setUint32(0x704, 16000 * 1024, true);
  view.setUint32(0x70c, length, true);
  image.set([255, 255, 255, 240], 0x108);
  for (let i = 0; i < length; i++) image[0x710 + i] = cycle[i % cycle.length];
  return image.buffer;
}

function readTraces(player, mode, width = 552) {
  const packet = player.waveforms(mode, width);
  const traces = [];
  for (let i = 0; i < packet.length;) {
    const channel = packet[i++], voice = packet[i++], count = packet[i++];
    assert.ok(count > 0 && i + count <= packet.length);
    const samples = packet.subarray(i, i += count);
    assert.ok(samples.every(Number.isFinite));
    traces.push({ channel, voice, samples });
  }
  return traces;
}

function waveformPlayer(keys, length, loop, options = settings, cycle) {
  const player = engine();
  const library = addLibrary(player, { name: 'scope.gba', bytes: waveformRom(length, loop, cycle) }, options);
  const { frameSize } = player.selectSong(library.id, -1, options);
  const pcm = new Float32Array(frameSize * 2);
  player.jumpTrack(0, 0, true);
  for (const key of keys) assert.equal(player.noteOn(0, key, 1), true);
  return { player, pcm };
}

test('channel slot edits keep Lisp precision and restore object locks after song ticks', () => {
  const player = engine();
  const library = addLibrary(player, { name: 'slots.gba', bytes: waveformRom(64, true) });
  const { frameSize } = player.selectSong(library.id, -1, settings);
  const pcm = new Float32Array(frameSize * 2);
  const initial = player.snapshot(-1);
  const channel = initial.channels[0];
  const slot = (name, action = 'read', source = '', delta = 0) =>
    player.channelSlot(channel.index, channel.objectId, name, action, source, delta);
  const field = name => player.snapshot(-1).channels[0].fields[initial.channelFields.indexOf(name)];

  const tune = slot('tune', 'write', '0.1234567');
  assert.equal(field('tune'), '0.12');
  assert.equal(tune.integer, false);
  assert.ok(Math.abs(Number(tune.source) - 0.1234567) < 1e-8);
  assert.deepEqual(slot('tune', 'write', tune.source), tune);
  for (const source of ['', '(', '1.0 2.0', '#.(+ 1 2)']) {
    assert.throws(() => slot('tune', 'write', source));
    assert.deepEqual(slot('tune'), tune);
  }

  assert.equal(slot('program').integer, true);
  assert.deepEqual(slot('program', 'step', '#x10', 1), { source: '17', integer: true, wheel: true, locked: false });
  assert.ok(Math.abs(Number(slot('tune', 'step', '0.25', 1).source) - 0.35) < 1e-7);
  assert.ok(Math.abs(Number(slot('tune', 'step', '0.25', -1).source) - 0.15) < 1e-7);
  assert.equal(slot('program', 'step', '17', -1).source, '16');
  assert.equal(slot('program', 'lock', '2').locked, true);
  player.renderInto(pcm, false);
  assert.equal(field('program'), 2, 'song events do not override the pinned program at render time');
  assert.equal(slot('program', 'write', '3').locked, true);
  player.jumpTrack(0, 0, true);
  assert.equal(field('program'), 0);
  player.renderInto(pcm, false);
  assert.equal(field('program'), 3);
  assert.equal(slot('program', 'unlock').locked, false);
  player.jumpTrack(0, 0, true);
  player.renderInto(pcm, false);
  assert.equal(field('program'), 1);

  slot('program', 'lock', '2');
  player.resetSong();
  const replacement = player.snapshot(-1).channels[0];
  assert.throws(() => slot('program', 'write', '3'), /no longer available/i);
  assert.equal(player.channelSlot(replacement.index, replacement.objectId, 'program', 'read', '', 0).locked, false);
  player.renderInto(pcm, false);
  assert.equal(field('program'), 1);
});

test('polyphony editor pins the limit across song resets and zero allows all voices', () => {
  const { player, pcm } = waveformPlayer([60, 61, 62], 64, true);
  const limit = (action = 'read', source = '', delta = 0) =>
    player.channelSlot(-1, 0, 'max-polyphony', action, source, delta);
  assert.equal(player.snapshot(-1).maxPolyphony, 0);
  assert.equal(limit('lock', '2').locked, true);
  assert.equal(player.snapshot(-1).liveVoices, 2);
  assert.throws(() => limit('write', '-1'));
  assert.throws(() => limit('write', '1.5'));
  assert.equal(limit('step', '2', -1).source, '1');
  player.resetSong();
  assert.equal(limit().locked, true);
  assert.equal(player.snapshot(-1).maxPolyphony, 1);
  player.jumpTrack(0, 0, true);
  for (const key of [60, 61, 62]) assert.equal(player.noteOn(0, key, 1), true);
  player.renderInto(pcm, true);
  assert.equal(player.snapshot(-1).liveVoices, 1);
  assert.equal(limit('unlock').locked, false);
  limit('write', '0');
  for (const key of [63, 64]) assert.equal(player.noteOn(0, key, 1), true);
  player.renderInto(pcm, true);
  assert.equal(player.snapshot(-1).liveVoices, 3);
});

test('instrument inspector probes, previews and exports an unwrapped source', () => {
  const { player } = waveformPlayer([], 64, false);
  const { index, objectId } = player.snapshot(-1).channels[0];
  const [entry] = player.instrumentOpen(index, objectId);
  assert.ok(entry.keys.includes(60));
  const { frames, traces } = player.instrumentWaveform(entry.id, 64);
  assert.equal(frames, 64);
  assert.equal(traces[0].length, 128);
  const { rate, channels } = player.instrumentExportStart(entry.id);
  assert.equal(rate, 16000);
  assert.equal(channels, 1);
  const pcm = player.instrumentExportChunk();
  assert.equal(pcm.length, 64);
  assert.deepEqual(Array.from(pcm.slice(14, 18)), [-0.5, -0.5, 0.5, 0.5]);
  assert.equal(player.instrumentExportChunk(), null);
  const stereo = new Float32Array(32);
  assert.equal(player.instrumentAudition(entry.id, rate), true);
  assert.equal(player.instrumentRender(stereo, 16, rate).playing, true);
  assert.ok(stereo.some(sample => sample !== 0));
  player.instrumentClose();
});

function near(actual, expected) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < actual.length; i++) assert.ok(Math.abs(actual[i] - expected[i]) < 1e-6, `sample ${i}`);
}

test('triggered channel and voice scopes isolate notes without changing stereo playback', () => {
  function render(keys, mode) {
    const { player, pcm } = waveformPlayer(keys, 64, true, { ...settings, fps: 240 });
    for (let i = 0; i < 30; i++) player.renderInto(pcm, true, true, mode);
    return { player, pcm, traces: mode ? readTraces(player, mode) : [] };
  }
  const baseline = render([60, 72], 0);
  const channel = render([60, 72], 1);
  const voices = render([60, 72], 2);
  near(channel.pcm, baseline.pcm);
  near(voices.pcm, baseline.pcm);
  assert.deepEqual(channel.traces.map(({ channel, voice }) => [channel, voice]), [[0, 0]]);
  assert.deepEqual(voices.traces.map(({ channel, voice }) => [channel, voice]), [[0, 0], [0, 1]]);
  for (const [i, key] of [60, 72].entries()) {
    const trace = voices.traces[i].samples;
    assert.equal(trace.length, 400, 'the trigger window spans several 240 FPS render blocks');
    assert.ok(trace[0] > 0 && trace.some(sample => sample < 0), 'starts on the rising edge');
    near(trace, render([key], 2).traces[0].samples);
  }
  for (const [mode, { player, pcm }, expectedVoices] of [[1, channel, [0]], [2, voices, [0, 1]]]) {
    player.setChannel('mute', 0);
    for (let i = 0; i < 30; i++) player.renderInto(pcm, true, true, mode);
    const muted = readTraces(player, mode);
    assert.deepEqual(muted.map(({ voice }) => voice), expectedVoices);
    assert.ok(muted.every(({ samples }) => samples.some(sample => sample !== 0)));
    assert.ok(pcm.every(sample => sample === 0));
  }
});

test('channel and voice scopes align waveforms that never cross zero', () => {
  for (const mode of [1, 2]) {
    for (const [levels, sign] of [[[48, 64], 1], [[192, 208], -1]]) {
      const cycle = levels.flatMap(level => Array(16).fill(level));
      const { player, pcm } = waveformPlayer([60], 64, true, { ...settings, fps: 240 }, cycle);
      for (let i = 0; i < 24; i++) player.renderInto(pcm, true, true, mode);
      for (let i = 0; i < 8; i++) {
        player.renderInto(pcm, true, true, mode);
        const [{ samples }] = readTraces(player, mode);
        assert.ok(samples.every(sample => sample * sign > 0));
        const low = Math.min(...samples), high = Math.max(...samples);
        assert.ok(samples[0] > (low + high) / 2, 'starts on the high side of the rising edge');
      }
    }
  }
});

test('channel and voice scopes lock onto the same lobe of a multi-edge cycle', () => {
  // Identical rising steps, but with unequal pulse widths and spacing.
  const cycle = [[192, 11], [64, 12], [192, 6], [64, 3]]
    .flatMap(([level, count]) => Array(count).fill(level));
  for (const mode of [1, 2]) {
    const { player, pcm } = waveformPlayer([60], 64, true, { ...settings, fps: 240 }, cycle);
    for (let i = 0; i < 24; i++) player.renderInto(pcm, true, true, mode);
    const [{ samples: reference }] = readTraces(player, mode);
    assert.ok(reference[0] > 0 && reference.some(sample => sample < 0));
    for (let i = 0; i < 32; i++) {
      player.renderInto(pcm, true, true, mode);
      near(readTraces(player, mode)[0].samples, reference);
    }
  }
});

test('source and intrinsic start at zero, return only available samples, and leave playback unchanged', () => {
  const { player, pcm } = waveformPlayer([60], 300, false);
  const baseline = waveformPlayer([60], 300, false);
  player.renderInto(pcm, true, true);
  baseline.player.renderInto(baseline.pcm, true, true);
  const [source] = readTraces(player, 3, 1200);
  const [intrinsic] = readTraces(player, 4, 1200);
  assert.equal(intrinsic.samples.length, 300);
  assert.ok(source.samples.length > 300 && source.samples.length < 1200);
  assert.deepEqual(Array.from(intrinsic.samples.slice(14, 18)), [-0.5, -0.5, 0.5, 0.5]);
  assert.deepEqual(readTraces(player, 3, 1199)[0].samples, source.samples);
  assert.deepEqual(readTraces(player, 4, 17)[0].samples, intrinsic.samples.slice(0, 17));
  player.renderInto(pcm, true, true);
  baseline.player.renderInto(baseline.pcm, true, true);
  near(pcm, baseline.pcm);
  assert.deepEqual(readTraces(player, 3), []);
});

for (const [env, name, song] of [
  ['SDAT', 'swan_sound_data.sdat', 'BGM_VS_NORAPOKE'],
  ['BCSAR', 'mset.bcsar', 'BGM_CTR_MSET'],
]) {
  test(`${name}: ${song} at 32000 Hz / nearest`, { skip: !process.env[env] }, async t => {
    const file = await readFile(process.env[env]);
    const player = engine();
    const library = addLibrary(player, { name, bytes: file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) });
    const selected = library.songs.find(entry => entry.name === song || entry.name === `SEQ_${song}`);
    assert.ok(selected);
    const { frameSize } = player.selectSong(library.id, selected.id, settings);
    assert.equal(frameSize, 533);
    const initial = player.snapshot(-1);
    const pcm = new Float32Array(2 * frameSize);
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
    const budget = blocks * frameSize / settings.sampleRate * 1000;
    t.diagnostic(`${budget.toFixed(0)} ms audio in ${elapsed.toFixed(1)} ms (${(budget / elapsed).toFixed(2)}× realtime)`);
  });
}

test('playback advances past failed note-ons and retains messages until dismissed or a different song opens', () => {
  const player = engine();
  const library = addLibrary(player, { name: 'dpcm.gba', bytes: compressedSampleRom() });
  const { frameSize } = player.selectSong(library.id, -1, settings);
  const pcm = new Float32Array(frameSize * 2);
  const count = () => player.eventErrorCount();
  assert.equal(count(), 0);
  assert.equal(player.renderInto(pcm, false), false);
  const snapshot = player.snapshot(-1);
  assert.equal(snapshot.channels[0].fields[snapshot.channelFields.indexOf('program')], 1);
  assert.equal(count(), 2);
  const messages = player.eventErrorMessages(0);
  assert.equal(messages.length, 2);
  for (const message of messages) assert.match(message, /unsupported sample compression/i);
  assert.deepEqual(player.eventErrorMessages(1), [messages[1]]);

  player.resetSong();
  player.jumpTrack(0, 0, true);
  player.jumpTrack(0, 1, true);
  assert.equal(count(), 3);
  player.clearEventErrors();
  assert.equal(count(), 0);
  assert.deepEqual(player.eventErrorMessages(0), []);
  player.jumpTrack(0, 2, true);
  assert.equal(count(), 1);
  player.selectSong(library.id, library.songs[1].id, settings);
  assert.equal(count(), 0);
});

test('real ROM, transport state, channel overrides and output rate changes', async () => {
  const player = engine();
  const library = addLibrary(player, { name: 'pokeemerald.gba', bytes: await romBytes() });
  assert.equal(library.songs[0].name, '0');
  const song = library.songs.find(entry => entry.name === '390');
  assert.ok(song);
  assert.ok(player.resamplers().includes('nearest'));
  const { frameSize } = player.selectSong(library.id, song.id, settings);
  assert.equal(frameSize, 533);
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
  player.closeTrack(waiting.index);
  const closed = player.snapshot(-1).tracks.find(row => row.index === waiting.index);
  assert.equal(closed.position, waiting.total);
  assert.equal(closed.remaining, 0);
  player.closeTrack(waiting.index);
  assert.equal(player.snapshot(-1).tracks.find(row => row.index === waiting.index).position, waiting.total);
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

test('manual piano notes use channel instruments, velocity and note-off', async () => {
  const player = engine();
  const library = addLibrary(player, { name: 'pokeemerald.gba', bytes: await romBytes() });
  const song = library.songs.find(entry => entry.name === '390');
  const { frameSize } = player.selectSong(library.id, song.id, settings);
  const pcm = new Float32Array(frameSize * 2);
  const key = 60;
  const channel = 1;
  const sounding = () => !!(player.snapshot(0).channels[channel].keys[key >>> 5] & (1 << (key & 31)));

  function audition(velocity) {
    player.selectSong(library.id, song.id, settings);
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

test('empty and unknown files do not open', () => {
  const player = engine();
  const result = player.addLibraries([{ name: 'empty.gba', bytes: new ArrayBuffer(0) }], settings);
  assert.deepEqual(result.libraries, []);
  assert.match(result.errors[0], /^empty\.gba:/);
  assert.throws(() => player.addLibraries([{ name: 'valid.unknown', bytes: compressedSampleRom() }], settings), /No recognized backend input/);
});
