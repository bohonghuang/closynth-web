/// <reference lib="webworker" />
import { AudioEpoch } from './audio-clock.ts';
import { stagePianoNote, type PendingPianoNotes } from './piano-input.ts';
import { activeWaveform, defaults, reason, waveformModes,
  type Engine, type OpenResult, type Request, type State, type WorkerMessage } from './protocol.ts';
import { VisualGrid } from './visual-clock.ts';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let sessionId: number;
let engine: Engine;
const catalogs = new Map<number, string[]>();
let frameSize = 0;
let waveformWidth = 0;
let state: State = { phase: 'STOP', ended: false, draining: false, selected: 0, settings: { ...defaults } };
let audioEpoch: AudioEpoch | undefined;
let visualGrid: VisualGrid | undefined;
let awaitingAudio = false;
let lastEpoch = 0;
let reportedEventErrors = 0;
let eventErrorView: number | undefined;
const pianoNotes: PendingPianoNotes = new Map();
const heldKeys = new Map<number, number>();

function releasePiano() {
  pianoNotes.clear();
  for (const [channel, key] of heldKeys) engine.noteOff(channel, key);
  heldKeys.clear();
}

function post(message: WorkerMessage) { scope.postMessage(message); }
function live() { return state.phase === 'PLAY' || state.phase === 'SYNTH'; }

function publishEventErrors(reset = false) {
  const count = engine.eventErrorCount();
  if (!reset && count === reportedEventErrors) return;
  const view = eventErrorView;
  const list = view === undefined ? undefined : {
    view, reset, messages: engine.eventErrorMessages(reset ? 0 : reportedEventErrors),
  };
  post({ type: 'eventErrors', sessionId, count, list });
  reportedEventErrors = count;
}

function detach() {
  audioEpoch?.close();
  audioEpoch = undefined;
  visualGrid = undefined;
  awaitingAudio = false;
  state.draining = false;
}

function captureSnapshot() {
  const snapshot = engine.snapshot(-1);
  for (const track of snapshot.tracks) {
    if (track.rows === catalogs.get(track.index)) track.rows = [];
    else catalogs.set(track.index, track.rows);
  }
  return snapshot;
}

function publish(requestId: number | null, audio: 'keep' | 'replace' | 'detach', capture: boolean,
                 opened?: OpenResult, epoch?: number) {
  post({ type: 'state', sessionId, requestId, audio, ...state, epoch,
    ...(capture ? { snapshot: captureSnapshot() } : {}), ...(opened ? { opened } : {}) });
}

// The copied host comes from the deployment's runtime asset URL.
async function open(request: Extract<Request, { type: 'open' }>) {
  sessionId = request.sessionId;
  try {
    const { loadSync } = await import(/* @vite-ignore */ request.hostUrl) as {
      loadSync(module: WebAssembly.Module): { exports: Engine };
    };
    const [bytes, soundFont] = await Promise.all([request.file.arrayBuffer(), request.soundFont?.arrayBuffer()]);
    engine = loadSync(request.module).exports;
    const opened = soundFont ? engine.openFile(request.file.name, bytes, request.settings, soundFont)
      : engine.openFile(request.file.name, bytes, request.settings);
    state.settings = request.settings;
    frameSize = opened.frameSize;
    publish(request.requestId, 'detach', true, opened);
  } catch (error) {
    post({ type: 'error', sessionId, requestId: request.requestId, reason: reason(error) });
  }
}

function attach(request: Extract<Request, { type: 'attachAudio' }>) {
  const { epoch, port, deviceRate } = request;
  if (!live() || !awaitingAudio || epoch <= lastEpoch) {
    port.close();
    throw new Error('Audio request no longer belongs to the current transport');
  }
  awaitingAudio = false;
  lastEpoch = epoch;
  const grid = visualGrid = new VisualGrid(state.settings.sampleRate, state.settings.fps);
  let measuredSince = performance.now();
  let renderedSlices = 0;
  let actualFps = 0;
  audioEpoch = new AudioEpoch(port, frameSize, state.settings.fps, state.settings.sampleRate, deviceRate, {
    render: (pcm, expired) => {
      for (const [channel, note] of pianoNotes) {
        if (note?.release) pianoNotes.set(channel, null);
        else pianoNotes.delete(channel);
        const key = heldKeys.get(channel);
        if (key !== undefined) { engine.noteOff(channel, key); heldKeys.delete(channel); }
        if (note && engine.noteOn(channel, note.key, note.velocity)) heldKeys.set(channel, note.key);
      }
      const mode = activeWaveform(state.settings);
      const capture = !expired && (mode === 'channel' || mode === 'voice') ? waveformModes[mode] : 0;
      return engine.renderInto(pcm, state.phase === 'SYNTH', heldKeys.size !== 0 || pianoNotes.size !== 0, capture);
    },
    slice: (start, end, expired) => {
      renderedSlices++;
      if (grid.coversTick(end) && !expired) {
        publishEventErrors();
        const snapshot = captureSnapshot();
        const mode = activeWaveform(state.settings);
        const message = { type: 'snapshot', sessionId, epoch, frame: start, snapshot } as const;
        if (mode && waveformWidth) {
          const traces = engine.waveforms(waveformModes[mode], waveformWidth);
          snapshot.waveform = { mode, width: waveformWidth, traces };
          scope.postMessage(message, [traces.buffer]);
        } else post(message);
      }
    },
    health: (sourceFrame, underrunFrames, peak) => {
      const now = performance.now();
      if (now - measuredSince >= 1000) {
        actualFps = Math.round(1000 * renderedSlices / (now - measuredSince));
        renderedSlices = 0;
        measuredSince = now;
      }
      post({ type: 'health', sessionId, epoch, sourceFrame, underrunFrames, peak, actualFps });
    },
    ending: () => {
      publishEventErrors();
      state.draining = true;
      publish(null, 'keep', false, undefined, epoch);
    },
    drained: () => {
      detach();
      state.phase = 'STOP';
      state.ended = true;
      publish(null, 'detach', true, undefined, epoch);
    },
    error: error => {
      post({ type: 'error', sessionId, requestId: null, epoch, reason: reason(error) });
      detach();
      releasePiano();
      state.phase = 'PAUSE';
      publishEventErrors();
    },
  });
}

function control(request: Exclude<Request, { type: 'open' }>) {
  const id = request.requestId;
  let audio: 'keep' | 'replace' | 'detach' = 'keep';
  let capture = false;
  switch (request.type) {
    case 'play': {
      if (state.draining) break;
      if (!live()) {
        if (state.ended) { engine.resetSong(); capture = true; }
        audio = 'replace';
      }
      state.phase = 'PLAY';
      state.ended = false;
      break;
    }
    case 'pause':
      releasePiano();
      detach();
      state.phase = 'PAUSE';
      publishEventErrors();
      audio = 'detach';
      capture = true;
      break;
    case 'synth':
      if (state.draining) break;
      releasePiano();
      if (state.ended) { engine.resetSong(); capture = true; }
      engine.enterSynth();
      if (!live()) audio = 'replace';
      state.phase = 'SYNTH';
      state.ended = false;
      break;
    case 'selectSong': {
      if (request.index === state.selected) break;
      const wasPlaying = state.phase === 'PLAY';
      releasePiano();
      engine.selectSong(request.index);
      detach();
      state.selected = request.index;
      state.phase = wasPlaying ? 'PLAY' : 'STOP';
      state.ended = false;
      publishEventErrors(true);
      audio = wasPlaying ? 'replace' : 'detach';
      capture = true;
      break;
    }
    case 'configure': {
      const rateChanged = request.settings.sampleRate !== state.settings.sampleRate;
      const fpsChanged = request.settings.fps !== state.settings.fps;
      frameSize = engine.configure(request.settings);
      state.settings = request.settings;
      if (rateChanged && live()) { detach(); audio = 'replace'; }
      else if (audioEpoch) {
        if (fpsChanged) visualGrid?.reanchor(audioEpoch.rendered, state.settings.fps);
        audioEpoch.resize(frameSize);
      }
      capture = !live();
      break;
    }
    case 'waveformWidth':
      waveformWidth = request.width;
      return;
    case 'setChannel':
      engine.setChannel(request.action, request.index);
      capture = !live();
      break;
    case 'pianoNote':
      if (live() && !state.draining) stagePianoNote(pianoNotes, request.channel, request.note);
      return;
    case 'watchEventErrors':
      eventErrorView = id;
      publishEventErrors(true);
      return;
    case 'clearEventErrors':
      eventErrorView = undefined;
      engine.clearEventErrors();
      publishEventErrors();
      return;
    case 'closeTrack':
      engine.closeTrack(request.index);
      capture = !live();
      break;
    case 'jumpTrack':
      engine.jumpTrack(request.index, request.position, request.emit);
      capture = !live();
      publishEventErrors();
      break;
    case 'stepTrack':
      engine.stepTrack(request.index, request.delta, request.emit);
      capture = !live();
      publishEventErrors();
      break;
    case 'attachAudio':
      attach(request);
      break;
  }
  if (audio === 'replace') { detach(); awaitingAudio = true; }
  publish(id, audio, capture);
}

scope.addEventListener('message', ({ data }: MessageEvent<Request>) => {
  if (data.type === 'open') { void open(data); return; }
  if (data.sessionId !== sessionId || !engine) return;
  try { control(data); }
  catch (error) {
    post({ type: 'error', sessionId, requestId: data.requestId, reason: reason(error) });
  }
});
