import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialLead, pcmCapacity, PcmPool, refillTarget, refillTurn } from '../../src/audio-clock.ts';
import { PcmSink } from '../../src/audio-worklet.js';
import { VisualGrid, VisualTimeline } from '../../src/visual-clock.ts';

const configuration = { engineRate: 32000, deviceRate: 48000, frameSize: 533, lead: initialLead(533, 60) };

test('fixed device clock primes, repays stalls and suppresses entirely expired PCM', () => {
  const clock = { ...configuration, rendered: 0, deviceFrames: 0 };
  const sent = [], skipped = [];
  let previous = 0;
  const render = (start, end, expired) => {
    assert.equal(start, previous);
    previous = end;
    (expired ? skipped : sent).push([start, end]);
    return false;
  };
  assert.equal(refillTurn(clock, render), 'covered');
  assert.equal(clock.rendered, 1066);
  assert.equal(sent.length, 2);
  clock.deviceFrames = 960;
  assert.equal(refillTarget(960, 32000, 48000, clock.lead), 1706);
  assert.equal(refillTurn(clock, render), 'covered');
  assert.equal(clock.rendered, 2132);
  assert.equal(sent.length, 4);
  assert.equal(refillTurn(clock, render), 'covered');
  assert.equal(sent.length, 4);

  clock.deviceFrames = 48000;
  let turns = 1;
  while (refillTurn(clock, render) === 'owed') turns++;
  assert.ok(turns > 1);
  assert.ok(skipped.length > 8 && skipped.every(([, end]) => end <= 32000));
  assert.ok(sent.slice(4).every(([, end]) => end > 32000));
  const target = refillTarget(48000, 32000, 48000, clock.lead);
  assert.ok(clock.rendered >= target && clock.rendered - target < 533);
});

test('PCM transfers recycle only the current capacity up to the lead bound', () => {
  const pool = new PcmPool();
  pool.resize(533, 5330);
  const sizes = Array.from({ length: 40 }, () => pool.borrow().buffer);
  for (const buffer of sizes) pool.recycle(buffer);
  assert.equal(pool.retained, 14);
  assert.equal(pool.borrow().buffer.byteLength, pcmCapacity(533));
  const scratch = pool.discarded;
  assert.equal(pool.discarded, scratch);
  pool.resize(1000, 5330);
  assert.equal(pool.retained, 10);
  pool.resize(1250, 5330);
  assert.notEqual(pool.discarded, scratch);
  for (const buffer of sizes) pool.recycle(buffer);
  assert.equal(pool.retained, 0);
});

function sinkFixture(engineRate = 32000, deviceRate = 48000) {
  const messages = [];
  const port = { postMessage: message => messages.push(message) };
  const sink = new PcmSink(engineRate, deviceRate, port);
  function block(start, mono) {
    const buffer = Float32Array.from(mono.flatMap(value => [value, -value])).buffer;
    port.onmessage({ data: { type: 'pcm', start, frames: mono.length, buffer } });
  }
  function quantum(frames) {
    const left = new Float32Array(frames), right = new Float32Array(frames);
    sink.process(left, right);
    return [[...left], [...right]];
  }
  return { messages, sink, block, quantum, message: data => port.onmessage({ data }) };
}

test('interpolation crosses PCM blocks, old ports are isolated and EOS drains once', () => {
  const old = sinkFixture();
  old.block(0, [99, 99, 99]);
  old.message({ type: 'start' });
  const fresh = sinkFixture();
  fresh.block(0, [0, 3]);
  fresh.block(2, [6, 9]);
  assert.deepEqual(fresh.quantum(2), [[0, 0], [0, 0]]);
  assert.deepEqual(fresh.messages, []);
  fresh.message({ type: 'start' });
  fresh.message({ type: 'eos', end: 4 });
  assert.deepEqual(fresh.quantum(4), [[0, 2, 4, 6], [-0, -2, -4, -6]]);
  assert.deepEqual(fresh.quantum(4), [[8, 9, 0, 0], [-8, -9, 0, 0]]);
  assert.deepEqual(fresh.quantum(2), [[0, 0], [0, 0]]);
  assert.equal(fresh.messages.filter(message => message.type === 'drained').length, 1);
  assert.equal(fresh.messages.filter(message => message.type === 'recycle').length, 2);
  assert.equal(fresh.messages.filter(message => message.type === 'pull').at(-1).underrunFrames, 0);
});

test('switching between hold and linear preserves the fractional playback position', () => {
  const run = sinkFixture();
  run.block(0, [3, 6, 9]);
  run.message({ type: 'start' });
  run.sink.interpolate = false;
  assert.deepEqual(run.quantum(2), [[3, 3], [-3, -3]]);
  run.sink.interpolate = true;
  assert.deepEqual(run.quantum(2), [[7, 9], [-7, -9]]);
});

test('missing interpolation neighbor holds a sample; only a missing current frame is an underrun', () => {
  const run = sinkFixture();
  run.block(0, [2]);
  run.message({ type: 'start' });
  assert.deepEqual(run.quantum(3), [[2, 2, 0], [-2, -2, 0]]);
  assert.equal(run.messages.find(message => message.type === 'pull').underrunFrames, 1);
  run.block(1, [6, 8]);
  run.message({ type: 'eos', end: 3 });
  assert.deepEqual(run.quantum(3), [[8, 8, 0], [-8, -8, 0]]);
  assert.equal(run.messages.filter(message => message.type === 'pull').at(-1).underrunFrames, 1);

  const sameRate = sinkFixture(48000, 48000);
  sameRate.block(0, [2, 10]);
  sameRate.message({ type: 'start' });
  assert.deepEqual(sameRate.quantum(2), [[2, 10], [-2, -10]]);
});

test('visual ticks on equal slice edges are not lost and a resize preserves the playback clock', () => {
  const grid = new VisualGrid(48000, 60);
  assert.equal(Array.from({ length: 60 }, (_, i) => grid.coversTick(800 * (i + 1))).filter(Boolean).length, 60);
  grid.reanchor(48000, 240);
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => grid.coversTick(48000 + 200 * (i + 1))),
    [true, false, false, false, true, false, false, false]);
  const timeline = new VisualTimeline();
  for (let i = 0; i < 4; i++) timeline.add({ frame: i * 800, snapshot: { bpm: i } });
  assert.equal(timeline.consume(), undefined);
  timeline.advance(1600);
  assert.equal(timeline.consume().bpm, 2);
  assert.equal(timeline.consume(), undefined);
  timeline.advance(2399);
  assert.equal(timeline.consume(), undefined);
  timeline.advance(2400);
  assert.equal(timeline.consume().bpm, 3);
  timeline.add({ frame: 3200, snapshot: { bpm: 99 } });
  timeline.reset();
  timeline.advance(3200);
  assert.equal(timeline.consume(), undefined);
});
