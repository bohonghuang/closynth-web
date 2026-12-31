/// <reference lib="webworker" />
import { AudioEpoch } from './audio-clock.ts';
import { InstrumentWorker } from './instrument-worker.ts';
import { loadEngine } from './load-engine.ts';
import { stagePianoNote, type PendingPianoNotes } from './piano-input.ts';
import { activeWaveform, defaults, reason, waveformModes,
  type Engine, type LibraryInfo, type PlaylistUpdate, type Request, type State, type TrackState, type WorkerMessage } from './protocol.ts';
import { VisualGrid } from './visual-clock.ts';
import { RecordingSource } from './recording-source.ts';

const scope = self as unknown as DedicatedWorkerGlobalScope;
let sessionId: number;
let engine: Engine;
let inspector: InstrumentWorker;
const catalogs = new Map<number, TrackState['rows']>();
let frameSize = 0;
let waveformWidth = 0;
const state: State = { phase: 'STOP', ended: false, draining: false, selection: null, settings: { ...defaults } };
let audioEpoch: AudioEpoch | undefined;
let recording: { source: RecordingSource; batch: number; limit: number; fillDuration: boolean } | undefined;
let visualGrid: VisualGrid | undefined;
let recordingMix: { selection: State['selection']; muted: number[] } | undefined;
let awaitingAudio = false;
let lastEpoch = 0;
let reportedEventErrors = 0;
let eventErrorView: number | undefined;
let watchedSlot: { id: number; index: number; objectId: number; name: string } | undefined;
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
  const count = state.selection ? engine.eventErrorCount() : 0;
  if (!reset && count === reportedEventErrors) return;
  const view = eventErrorView;
  const list = view === undefined ? undefined : {
    view, reset, messages: state.selection ? engine.eventErrorMessages(reset ? 0 : reportedEventErrors) : [],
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

function captureSnapshot(withWaveform = false) {
  const snapshot = engine.snapshot(-1);
  if (watchedSlot) {
    const { id, index, objectId, name } = watchedSlot;
    const field = snapshot.channelFields.indexOf(name);
    const channel = snapshot.channels.find(channel => channel.index === index);
    if (channel?.objectId !== objectId || channel.fields[field] == null) watchedSlot = undefined;
    else {
      const value = engine.channelSlot(index, objectId, name, 'read', '', 0);
      if (value) snapshot.watchedSlot = { requestId: id, source: value.source };
    }
  }
  for (const track of snapshot.tracks) {
    if (track.rows === catalogs.get(track.index)) track.rows = [];
    else catalogs.set(track.index, track.rows);
  }
  const mode = withWaveform ? activeWaveform(state.settings) : undefined;
  if (mode && waveformWidth) snapshot.waveform = {
    mode, width: waveformWidth, traces: engine.waveforms(waveformModes[mode], waveformWidth),
  };
  return snapshot;
}

function publish(requestId: number | null, audio: 'keep' | 'replace' | 'detach', capture: boolean,
                 playlist?: PlaylistUpdate, epoch?: number) {
  post({ type: 'state', sessionId, requestId, audio, ...state, epoch, playlist,
    ...(capture ? { snapshot: captureSnapshot() } : {}) });
}

function readFiles(files: File[]) {
  return Promise.all(files.map(async file => ({ name: file.name, bytes: await file.arrayBuffer() })));
}

async function addLibraries(request: Extract<Request, { type: 'addLibraries' }>) {
  sessionId = request.sessionId;
  if (!engine && request.bootstrap) {
    engine = await loadEngine(request.bootstrap.module, request.bootstrap.hostUrl);
    inspector = new InstrumentWorker(engine, (message, transfer = []) =>
      scope.postMessage({ ...message, sessionId } satisfies WorkerMessage, transfer));
  }
  const { libraries, errors } = engine.addLibraries(await readFiles(request.files), state.settings);
  publish(request.requestId, 'keep', false, { libraries, error: errors.join('\n'), resamplers: engine.resamplers() });
}

function clearPlayer() {
  detach();
  inspector.close(true);
  pianoNotes.clear();
  heldKeys.clear();
  catalogs.clear();
  engine.clearPlayer();
  state.selection = null;
  state.phase = 'STOP';
  state.ended = false;
  publishEventErrors(true);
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
  let renderedFrames = 0;
  let actualFps = 0;
  const { fps, subtick, sampleRate } = state.settings;
  audioEpoch = new AudioEpoch(port, frameSize, Math.min(fps * subtick, sampleRate), sampleRate, deviceRate, {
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
      const inspectorHeld = inspector.beforeMainFrame();
      return engine.renderInto(pcm, state.phase === 'SYNTH', inspectorHeld || heldKeys.size !== 0 || pianoNotes.size !== 0, capture);
    },
    slice: (start, end, expired) => {
      renderedFrames += 1 / state.settings.subtick;
      if (grid.coversTick(end) && !expired) {
        publishEventErrors();
        inspector.afterMainFrame();
        const snapshot = captureSnapshot(true);
        const message = { type: 'snapshot', sessionId, epoch, frame: start, snapshot } as const;
        if (snapshot.waveform) scope.postMessage(message, [snapshot.waveform.traces.buffer]);
        else post(message);
      }
    },
    health: (sourceFrame, underrunFrames, peak) => {
      const now = performance.now();
      if (now - measuredSince >= 1000) {
        actualFps = Math.round(1000 * renderedFrames / (now - measuredSince));
        renderedFrames = 0;
        measuredSince = now;
      }
      post({ type: 'health', sessionId, epoch, sourceFrame, underrunFrames, peak, actualFps });
    },
    ending: () => {
      publishEventErrors();
      state.draining = true;
      inspector.setNatural(false);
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
      inspector.setNatural(false);
      publishEventErrors();
    },
  });
}

async function control(request: Exclude<Request, { type: 'addLibraries' }>) {
  const id = request.requestId;
  let audio: 'keep' | 'replace' | 'detach' = 'keep';
  let capture = false;
  let playlist: PlaylistUpdate | undefined;
  switch (request.type) {
    case 'instrumentOpen': case 'instrumentClose': case 'instrumentAttach': case 'instrumentNote':
    case 'instrumentWave': case 'instrumentAudition': case 'instrumentDownload':
      return inspector.control(request);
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
    case 'recordStart': {
      releasePiano();
      inspector.close(true);
      detach();
      recording = undefined;
      // Later targets in a batch must still compare against the pre-export player.
      const mix = recordingMix ??= { selection: state.selection, muted: state.selection ? engine.channelMutes() : [] };
      state.phase = state.selection ? 'PAUSE' : 'STOP';
      audio = 'detach';
      if (state.selection?.library === request.library && state.selection.song === request.song) {
        engine.resetSong();
      } else {
        const { song, frameSize: size } = engine.selectSong(request.library, request.song, state.settings);
        state.selection = { library: request.library, song };
        frameSize = size;
        publishEventErrors(true);
      }
      if (mix.muted.length && mix.selection?.library === state.selection.library && mix.selection.song === state.selection.song) {
        engine.setChannelMutes(mix.muted);
      }
      state.phase = 'PLAY';
      state.ended = false;
      catalogs.clear();
      const { sampleRate, fps } = state.settings;
      const mode = request.video ? activeWaveform(state.settings) : undefined;
      const scopeMode = mode === 'channel' || mode === 'voice' ? waveformModes[mode] : 0;
      const source = new RecordingSource(sampleRate, fps, frameSize,
        pcm => engine.renderInto(pcm, false, false, scopeMode), request.video ? () => captureSnapshot(true) : undefined);
      recording = { source, batch: request.video ? 1 : fps, limit: request.duration * sampleRate,
        fillDuration: request.fillDuration };
      capture = true;
      break;
    }
    case 'recordFrame': {
      if (!recording) throw new Error('The recording has not started');
      const frame = recording.source.next(recording.batch, recording.limit, recording.fillDuration);
      const transfer: Transferable[] = [frame.pcm.buffer];
      if (frame.snapshot?.waveform) transfer.push(frame.snapshot.waveform.traces.buffer);
      scope.postMessage({ type: 'recordFrame', sessionId, requestId: id, ...frame } satisfies WorkerMessage, transfer);
      return;
    }
    case 'recordStop':
      recordingMix = undefined;
      if (recording) {
        state.ended = recording.source.done;
        state.phase = state.ended ? 'STOP' : 'PAUSE';
        recording = undefined;
      }
      audio = 'detach';
      capture = !!state.selection;
      if (state.selection) publishEventErrors();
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
      const { song, frameSize: size } = engine.selectSong(request.library, request.song, state.settings);
      inspector.close(true);
      pianoNotes.clear();
      heldKeys.clear();
      catalogs.clear();
      frameSize = size;
      state.selection = { library: request.library, song };
      const wasPlaying = state.phase === 'PLAY';
      state.phase = wasPlaying ? 'PLAY' : 'STOP';
      state.ended = false;
      publishEventErrors(true);
      audio = wasPlaying ? 'replace' : 'detach';
      capture = true;
      break;
    }
    case 'appendSongFiles':
      playlist = { libraries: [engine.appendSongFiles(request.library, await readFiles(request.files))] };
      break;
    case 'appendSongExpression':
      playlist = { libraries: [engine.appendSongExpression(request.library, request.source)] };
      break;
    case 'removeLibrary':
      engine.removeLibrary(request.library);
      playlist = { removed: request.library };
      if (state.selection?.library === request.library) { clearPlayer(); audio = 'detach'; }
      break;
    case 'removeSongs': {
      const libraries = new Map<number, LibraryInfo>();
      for (const { library, song } of request.songs) {
        libraries.set(library, engine.removeSong(library, song));
        if (state.selection?.library === library && state.selection.song === song) {
          clearPlayer();
          audio = 'detach';
        }
      }
      playlist = { libraries: [...libraries.values()] };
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
    case 'unwatchChannelSlot':
      if (watchedSlot?.id === request.watchId) watchedSlot = undefined;
      return;
    case 'channelSlot': {
      const { index, objectId, name, action } = request;
      try {
        const value = engine.channelSlot(index, objectId, name, action,
          'source' in request ? request.source : '', 'delta' in request ? request.delta : 0);
        if (action === 'read' && value) watchedSlot = { id, index, objectId, name };
        post({ type: 'channelSlot', sessionId, requestId: id, result: { value } });
      } catch (error) {
        post({ type: 'channelSlot', sessionId, requestId: id, result: { error: reason(error) } });
        return;
      }
      if (action !== 'read' && !live()) publish(null, 'keep', true);
      return;
    }
    case 'pianoNote':
      if (live() && !state.draining) stagePianoNote(pianoNotes, request.channel, request.note);
      return;
    case 'watchEventErrors':
      eventErrorView = id;
      publishEventErrors(true);
      return;
    case 'clearEventErrors':
      eventErrorView = undefined;
      if (state.selection) engine.clearEventErrors();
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
  inspector.checkChannel();
  inspector.setNatural(live() && !recording && !state.draining);
  publish(id, audio, capture, playlist);
}

scope.addEventListener('message', ({ data }: MessageEvent<Request>) => {
  if (data.type !== 'addLibraries' && (data.sessionId !== sessionId || !engine)) return;
  const job = data.type === 'addLibraries' ? addLibraries(data) : control(data);
  void job.catch(error => {
    post({ type: 'error', sessionId, requestId: data.requestId, reason: reason(error) });
  });
});
