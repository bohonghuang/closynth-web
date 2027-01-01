import { setAppLayout } from './app-layout.ts';
import { AudioDevice } from './audio-device.ts';
import { element } from './dom.ts';
import { InstrumentInspector } from './instrument-inspector.ts';
import { stagePianoNote, type PendingPianoNotes } from './piano-input.ts';
import { Panels } from './panels.ts';
import { Playlist } from './playlist.ts';
import { activeWaveform, defaults, instrumentRate, reason, type BackendFormat, type Command, type PlaylistCommand,
  type Request, type Snapshot, type State, type TrackState, type WorkerMessage } from './protocol.ts';
import { SettingsControls } from './settings.ts';
import { VisualTimeline } from './visual-clock.ts';
import { secondaryAction } from './secondary-action.ts';
import { recordingOptions, recordViewport, type RecordingFrame } from './recording.ts';
import { setupRecordingSteppers } from './recording-controls.ts';
import { supportsVideoExport, viewportCapture } from './viewport-capture.ts';

const assetRoot = new URL(import.meta.env.BASE_URL + 'engine/', document.baseURI);
const hostUrl = new URL('clysm/web/lib.mjs', assetRoot).href;
let modulePromise: Promise<WebAssembly.Module> | undefined;
function compileEngine() {
  return modulePromise ??= (async () => {
    const url = new URL('closynth.wasm', assetRoot);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Engine request failed: HTTP ${response.status}`);
    return response.headers.get('Content-Type')?.split(';', 1)[0].trim() === 'application/wasm'
      ? WebAssembly.compileStreaming(response) : WebAssembly.compile(await response.arrayBuffer());
  })().catch(error => { modulePromise = undefined; throw error; });
}

const fileInput = element<HTMLInputElement>('file');
const fileDialog = element<HTMLDialogElement>('file-dialog');
const fileUrl = element<HTMLInputElement>('file-url');
const urlForm = element<HTMLFormElement>('file-url-form');
const urlOpen = element<HTMLButtonElement>('file-url-open');
const urlError = element('file-url-error');
let download: AbortController | undefined;
const alert = element('error');
const phase = element('phase');
const play = element<HTMLButtonElement>('play');
const app = element('app');
setAppLayout(app);
window.addEventListener('resize', () => {
  if (!app.hasAttribute('drawable')) setAppLayout(app);
});
const record = element<HTMLButtonElement>('record');
const recordDialog = element<HTMLDialogElement>('record-dialog');
const recordForm = element<HTMLFormElement>('record-form');
const recordOptions = element<HTMLFieldSetElement>('record-options');
const recordVideo = element<HTMLInputElement>('record-video');
const recordVideoOptions = element<HTMLFieldSetElement>('record-video-options');
const recordFade = element<HTMLInputElement>('record-fade');
const recordFadeOptions = element<HTMLFieldSetElement>('record-fade-options');
const recordClose = element<HTMLButtonElement>('record-close');
const recordActions = element('record-actions');
const recordProgress = element<HTMLProgressElement>('record-progress');
const recordStatus = element('record-status');
const recordError = element('record-error');
const recordPreview = element<HTMLButtonElement>('record-preview');
const previewDialog = element<HTMLDialogElement>('record-preview-dialog');
const previewFrame = element<HTMLCanvasElement>('record-preview-frame');
const setRecordingLayout = setupRecordingSteppers(recordForm);
const eventErrorBadge = element<HTMLButtonElement>('event-error-badge');
const eventErrors = element('event-errors');
const eventErrorList = element('event-error-list');
let eventErrorView: number | undefined;
const settingsToggle = element<HTMLButtonElement>('settings-toggle');
const settings = element<HTMLFieldSetElement>('settings');

let worker: Worker | undefined;
let sessionId = 0;
let requestId = 0;
let engineReady = false;
let pending: { id: number; type: Command['type']; playlist?: true } | undefined;
interface RecordingJob {
  controller: AbortController;
  startId: number;
  frame?: { id: number } & PromiseWithResolvers<RecordingFrame>;
}
let recording: RecordingJob | undefined;
let state: State = { phase: 'STOP', ended: false, draining: false, selection: null, settings: { ...defaults } };
let epochCounter = 0;
let activeEpoch = 0;
let audioStarted = false;
const catalogs = new Map<number, TrackState['rows']>();
const timeline = new VisualTimeline();
const audio = new AudioDevice(updateControls, audioFailed);
const interpolation = element<HTMLInputElement>('output-interp');
interpolation.addEventListener('change', () => audio.setInterpolation(interpolation.checked));

type PianoCommand = Extract<Command, { type: 'pianoNote' }>;
let pianoStartup: PendingPianoNotes | undefined;

function playPiano(channel: number, note: PianoCommand['note']) {
  if (!state.selection || state.draining || recording) return;
  if (pianoStartup) { stagePianoNote(pianoStartup, channel, note); return; }
  if (state.phase === 'PLAY' || state.phase === 'SYNTH' || pending?.type === 'synth') {
    if (activeEpoch && audio.suspended && note) {
      const epoch = activeEpoch;
      void audio.unlock().catch(error => audioFailed(epoch, `Cannot resume audio: ${reason(error)}`));
    }
    send({ type: 'pianoNote', channel, note });
  } else if (!pending && note) {
    pianoStartup = new Map([[channel, note]]);
    void transport('synth');
  }
}

let inspectorView: number | undefined;
let inspectorAttach: Promise<void> | undefined;
const inspectorAudio = new AudioDevice(() => {}, (view, message) => {
  if (view !== inspectorView) return;
  inspectorAudio.detach();
  inspectorAttach = undefined;
  inspector.error(view, message);
});

function unlockInspector(view: number) {
  if (inspectorView !== view) return;
  const ready = inspectorAudio.unlock();
  if (inspectorAttach) {
    void ready.catch(error => inspector.error(view, reason(error)));
    return;
  }
  inspectorAttach = ready.then(() => {
    if (inspectorView !== view) return;
    const { port, deviceRate } = inspectorAudio.attach(instrumentRate, view);
    send({ type: 'instrumentAttach', view, port, deviceRate }, undefined, [port]);
  }).catch(error => {
    if (inspectorView !== view) return;
    inspectorAttach = undefined;
    inspector.error(view, `Cannot connect inspector audio: ${reason(error)}`);
  });
}

function detachInspector(view: number) {
  if (inspectorView !== view) return;
  inspectorView = undefined;
  inspectorAttach = undefined;
  inspectorAudio.detach();
}

const inspector = new InstrumentInspector({
  open: (view, index, objectId) => {
    inspectorView = view;
    send({ type: 'instrumentOpen', view, index, objectId });
  },
  close: view => {
    detachInspector(view);
    send({ type: 'instrumentClose', view });
  },
  note: (view, token, note, instrument) => {
    if (note) {
      unlockInspector(view);
      if (instrument === null && activeEpoch && audio.suspended) {
        const epoch = activeEpoch;
        void audio.unlock().catch(error => audioFailed(epoch, reason(error)));
      }
    }
    send({ type: 'instrumentNote', view, token, note, instrument });
  },
  wave: (view, instrument, width) => send({ type: 'instrumentWave', view, instrument, width }),
  audition: (view, ticket, instrument) => {
    if (instrument !== null) unlockInspector(view);
    send({ type: 'instrumentAudition', view, ticket, instrument });
  },
  download: (view, instrument, name) => send({ type: 'instrumentDownload', view, instrument, name }),
});

const panels = new Panels({ channel: (action, index) => send({ type: 'setChannel', action, index }),
  inspect: (index, objectId) => {
    if (app.dataset.layout !== 'desktop' || pending || recording) return false;
    inspector.open(index, objectId);
    return true;
  },
  slot: (index, objectId, name, action) => {
    if (pending || recording || !worker) return;
    const id = ++requestId;
    send({ type: 'channelSlot', index, objectId, name, ...action }, id);
    return id;
  },
  unwatchSlot: watchId => send({ type: 'unwatchChannelSlot', watchId }),
  step: (index, delta, emit) => send({ type: 'stepTrack', index, delta, emit }),
  jump: (index, position, emit) => send({ type: 'jumpTrack', index, position, emit }),
  close: index => send({ type: 'closeTrack', index }),
  piano: playPiano,
  waveformWidth: width => send({ type: 'waveformWidth', width }) });
const playlist = new Playlist(command => { void editPlaylist(command); }, updateRecordButton);
const controls = new SettingsControls(settings => structural({ type: 'configure', settings }));

function showError(text: string) {
  alert.textContent = text;
  alert.hidden = !text;
}

function updateRecordButton() {
  record.disabled = !!pending || !!recording || (!state.selection && !playlist.hasSelection);
}

function updateControls() {
  // The modal blocks interaction during export. Keep the captured player at its normal opacity.
  const busy = !!pending;
  const idle = !!state.selection && !busy;
  const live = state.phase === 'PLAY' || state.phase === 'SYNTH';
  const suspended = live && activeEpoch !== 0 && audio.suspended;
  play.disabled = !idle || (state.draining && !suspended);
  controls.setEnabled(idle && !state.draining);
  panels.setBusy(!idle);
  playlist.setBusy(busy);
  updateRecordButton();
  const action = state.phase === 'SYNTH' ? 'Exit Synth' : suspended ? 'Resume audio' : live ? 'Pause' : 'Play';
  play.dataset.mode = suspended && state.phase !== 'SYNTH' ? 'PAUSE' : state.phase;
  play.setAttribute('aria-label', action);
  play.title = state.phase === 'SYNTH' ? 'Click, right-click, or hold to exit Synth'
    : `${action} · right-click, hold, or Shift+Enter: Enter Synth`;
  const label = state.ended ? 'STOP / ENDED' : live && activeEpoch && !audioStarted ? 'STARTING' : state.phase;
  if (phase.textContent !== label) phase.textContent = label;
}

function send(message: Command, id = ++requestId, transfer: Transferable[] = []) {
  if (recording && message.type !== 'recordStart' && message.type !== 'recordFrame' &&
      message.type !== 'waveformWidth' && message.type !== 'unwatchChannelSlot') return;
  worker?.postMessage({ ...message, sessionId, requestId: id } satisfies Request, transfer);
}

function showEventErrorCount(count: number) {
  eventErrorBadge.hidden = count === 0;
  eventErrorBadge.textContent = String(count);
  eventErrorBadge.setAttribute('aria-label', `Ignored playback errors: ${count}`);
}

eventErrors.addEventListener('beforetoggle', event => {
  if ((event as ToggleEvent).newState === 'open') {
    eventErrorView = ++requestId;
    send({ type: 'watchEventErrors' }, eventErrorView);
  } else {
    eventErrorView = undefined;
    eventErrorList.replaceChildren();
    send({ type: 'clearEventErrors' });
  }
});

function structural(message: Command) {
  if (!state.selection || pending || recording) return;
  showError('');
  const id = ++requestId;
  pending = { id, type: message.type };
  updateControls();
  send(message, id);
}

async function transport(type: 'play' | 'pause' | 'synth') {
  if (!state.selection || pending || recording) return;
  if (type === 'pause') {
    panels.releasePianos();
    detachAudio(true);
    structural({ type });
    return;
  }
  if (state.draining) return;
  if (type === 'synth' && !pianoStartup) panels.releasePianos();
  showError('');
  const id = ++requestId;
  const session = sessionId;
  pending = { id, type };
  updateControls();
  try {
    await audio.unlock();
    if (session !== sessionId || pending?.id !== id) return;
    send({ type }, id);
    if (type === 'synth' && pianoStartup) {
      for (const [channel, note] of pianoStartup) {
        if (note) send({ type: 'pianoNote', channel, note: { key: note.key, velocity: note.velocity } });
        if (!note || note.release) send({ type: 'pianoNote', channel, note: null });
      }
      pianoStartup = undefined;
    }
  } catch (error) {
    if (session !== sessionId || pending?.id !== id) return;
    panels.releasePianos();
    pianoStartup = undefined;
    pending = undefined;
    showError(`Cannot start audio: ${reason(error)}`);
    updateControls();
  }
}

function detachAudio(keepWaveform = false) {
  audio.detach();
  activeEpoch = 0;
  timeline.reset();
  audioStarted = false;
  controls.setActualFps(0);
  if (!keepWaveform) panels.clearWaveforms();
  delete phase.dataset.audioEpoch;
}

function audioFailed(epoch: number, message: string) {
  if (epoch !== activeEpoch) return;
  panels.releasePianos();
  detachAudio();
  showError(message);
  if (state.selection) {
    const id = ++requestId;
    if (!pending?.playlist) pending = { id, type: 'pause' };
    send({ type: 'pause' }, id);
  }
  updateControls();
}

function attachAudio() {
  detachAudio();
  const epoch = ++epochCounter;
  activeEpoch = epoch;
  phase.dataset.audioEpoch = String(epoch);
  try {
    const { port, deviceRate } = audio.attach(state.settings.sampleRate, epoch);
    const id = ++requestId;
    pending = { id, type: 'attachAudio' };
    send({ type: 'attachAudio', epoch, port, deviceRate }, id, [port]);
  } catch (error) { audioFailed(epoch, `Cannot connect audio: ${reason(error)}`); }
}

function restoreCatalogs(snapshot: Snapshot) {
  // Hydrate in message order, even if the audio epoch no longer consumes this frame.
  for (const track of snapshot.tracks) {
    if (track.rows.length || track.total === 0) catalogs.set(track.index, track.rows);
    else track.rows = catalogs.get(track.index)!;
  }
}

function applySnapshot(snapshot: Snapshot) {
  panels.apply(snapshot, state.settings.speedMilli);
}

function workerMessage(message: WorkerMessage) {
  if (message.sessionId !== sessionId) return;
  switch (message.type) {
    case 'instrumentClosed': detachInspector(message.view); inspector.invalidated(message.view); return;
    case 'instrumentCatalog': inspector.catalog(message.view, message.entries); return;
    case 'instrumentActivity': inspector.activity(message.view, message.activity); return;
    case 'instrumentWave': inspector.waveform(message.view, message.instrument, message.wave); return;
    case 'instrumentPosition': inspector.position(message.view, message.ticket, message.position); return;
    case 'instrumentError': inspector.error(message.view, message.reason); return;
    case 'instrumentDownloaded': inspector.downloaded(message.view, message.name, message.wav); return;
  }
  if (message.type === 'recordFrame') {
    const frame = recording?.frame;
    if (frame?.id !== message.requestId) return;
    if (message.snapshot) {
      restoreCatalogs(message.snapshot);
      applySnapshot(message.snapshot);
    }
    frame.resolve(message);
    return;
  }
  if (message.type === 'error' && recording &&
      (message.requestId === recording.startId || message.requestId === recording.frame?.id)) {
    failRecording(new Error(message.reason));
    return;
  }
  if (message.type === 'channelSlot') {
    panels.resolveSlot(message.requestId, message.result);
    return;
  }
  if (message.type === 'eventErrors') {
    showEventErrorCount(message.count);
    const list = message.list;
    if (list && list.view === eventErrorView) {
      if (list.reset) eventErrorList.replaceChildren();
      for (const text of list.messages) {
        const item = document.createElement('li');
        item.textContent = text;
        eventErrorList.append(item);
      }
    }
    return;
  }
  if ((message.type === 'snapshot' || message.type === 'state') && message.snapshot) restoreCatalogs(message.snapshot);
  if (message.type === 'health') {
    if (message.epoch !== activeEpoch) return;
    timeline.advance(message.sourceFrame);
    controls.setActualFps(message.actualFps);
    if (!audioStarted) { audioStarted = true; updateControls(); }
    return;
  }
  if (message.type === 'snapshot') {
    if (message.epoch === activeEpoch) timeline.add(message);
    return;
  }
  if (message.epoch !== undefined && message.epoch !== activeEpoch) return;
  const completed = pending?.id === message.requestId ? pending : undefined;
  const command = completed?.type;
  if (completed) pending = undefined;
  if (message.type === 'error') {
    if (message.epoch !== undefined) {
      detachAudio();
      state = { ...state, phase: 'PAUSE', draining: false };
    }
    if (command === 'attachAudio') audioFailed(activeEpoch, message.reason);
    if (command === 'appendSongExpression') playlist.finishExpression(message.reason);
    else if (completed?.playlist) playlist.setError(message.reason);
    else showError(message.reason);
    updateControls();
    return;
  }
  const mode = activeWaveform(message.settings);
  const waveformChanged = mode !== activeWaveform(state.settings);
  if (waveformChanged) timeline.reset();
  if (waveformChanged || message.settings.piano !== state.settings.piano) {
    panels.setVisualizer(message.settings.piano, mode);
  }
  if (state.selection && !message.selection) {
    catalogs.clear();
    panels.clear();
  }
  if (state.ended && !message.ended && message.snapshot) panels.resetScroll();
  state = message;
  if (message.audio === 'detach') {
    panels.releasePianos();
    detachAudio(state.phase === 'PAUSE');
  }
  if (message.audio === 'replace' && pending?.type !== 'pause') attachAudio();
  if (message.playlist) {
    playlist.apply(message.playlist);
    if (message.playlist.resamplers && !engineReady) {
      engineReady = true;
      controls.setOptions(message.playlist.resamplers);
    }
  }
  if (command === 'appendSongExpression') playlist.finishExpression();
  if (command === 'selectSong') {
    panels.resetScroll();
    playlist.close();
  }
  playlist.setPlaying(state.selection);
  controls.apply(state.settings);
  if (message.snapshot) applySnapshot(message.snapshot);
  updateControls();
}

function workerFailed(event: ErrorEvent) {
  failRecording(new Error(event.message || 'The synthesis worker crashed'));
  inspector.close();
  detachAudio();
  pending = undefined;
  engineReady = false;
  pianoStartup = undefined;
  panels.releasePianos();
  worker?.terminate();
  worker = undefined;
  eventErrors.hidePopover();
  showEventErrorCount(0);
  catalogs.clear();
  panels.clear();
  playlist.clear();
  state = { phase: 'STOP', ended: false, draining: false, selection: null, settings: { ...defaults } };
  panels.setVisualizer(defaults.piano, undefined);
  controls.apply(state.settings, true);
  controls.setOptions([defaults.resampler]);
  const message = `${event.message || 'The synthesis worker crashed'}. Add the libraries again to continue.`;
  playlist.setError(message);
  showError(message);
  updateControls();
}

async function editPlaylist(command: PlaylistCommand) {
  if (pending || recording) { playlist.setError('Wait for the current action to finish.'); return; }
  playlist.setError('');
  showError('');
  const id = ++requestId;
  pending = { id, type: command.type, playlist: true };
  updateControls();
  try {
    if (command.type === 'addLibraries') {
      if (!engineReady) command.bootstrap = { module: await compileEngine(), hostUrl };
      if (!worker) {
        const next = new Worker(new URL('./engine-worker.ts', import.meta.url), { type: 'module' });
        worker = next;
        sessionId++;
        next.addEventListener('message', ({ data }: MessageEvent<WorkerMessage>) => {
          if (worker === next) workerMessage(data);
        });
        next.addEventListener('error', event => { if (worker === next) workerFailed(event); });
      }
    } else if (command.type === 'selectSong') {
      panels.releasePianos();
    }
    if (pending?.id === id) send(command, id);
  } catch (error) {
    if (pending?.id !== id) return;
    pending = undefined;
    playlist.setError(reason(error));
    updateControls();
  }
}

function openFiles(files: File[]) {
  if (recordDialog.open) return;
  if (files.length) void editPlaylist({ type: 'addLibraries', files });
}

function showSettings(open: boolean) {
  settings.classList.toggle('is-open', open);
  settingsToggle.setAttribute('aria-expanded', String(open));
}

settingsToggle.addEventListener('click', () => showSettings(!settings.classList.contains('is-open')));
settings.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    showSettings(false);
    settingsToggle.focus();
  }
});
const logo = element<HTMLAnchorElement>('logo');
const backendPanel = element('backend-panel');
const backendFormats = element('backend-formats');
let backendLoad: Promise<void> | undefined;

function loadBackendFormats() {
  if (backendLoad) return;
  backendFormats.textContent = 'Loading supported formats…';
  backendLoad = (async () => {
    const module = await compileEngine();
    const catalog = new Worker(new URL('./backend-catalog-worker.ts', import.meta.url), { type: 'module' });
    const formats = await new Promise<BackendFormat[]>((resolve, reject) => {
      catalog.onmessage = ({ data }: MessageEvent<{ formats: BackendFormat[] } | { error: string }>) => {
        if ('error' in data) reject(new Error(data.error));
        else resolve(data.formats);
      };
      catalog.onerror = event => reject(new Error(event.message));
      catalog.postMessage({ module, hostUrl });
    }).finally(() => catalog.terminate());
    backendFormats.replaceChildren(...formats.map(({ name, extensions }) => {
      const group = document.createElement('section');
      group.className = 'backend-group';
      const heading = document.createElement('h2');
      heading.textContent = name;
      const list = document.createElement('div');
      list.className = 'backend-extensions';
      for (const extension of extensions) {
        const badge = document.createElement('code');
        badge.textContent = `.${extension}`;
        list.append(badge);
      }
      group.append(heading, list);
      return group;
    }));
  })().catch(error => {
    backendFormats.textContent = `Could not load supported formats: ${reason(error)}`;
    backendLoad = undefined;
  });
}

logo.addEventListener('pointerenter', event => {
  if (event.pointerType === 'mouse' && document.activeElement?.id !== 'playlist-pin' &&
      !backendPanel.matches(':popover-open')) backendPanel.showPopover();
});
for (const node of [logo, backendPanel]) {
  node.addEventListener('pointerleave', event => {
    const next = event.relatedTarget;
    if (event.pointerType === 'mouse' && !backendPanel.contains(next as Node) && !logo.contains(next as Node)
        && !backendPanel.contains(document.activeElement)) backendPanel.hidePopover();
  });
}
backendPanel.addEventListener('toggle', () => {
  if (backendPanel.matches(':popover-open')) loadBackendFormats();
});

const inlineSettings = element('settings-inline');
const topline = inlineSettings.parentElement!;
const settingsGroups = Array.from(settings.children) as HTMLElement[];
const fixedControls = [element('playlist-toggle'), topline.querySelector('h1')!, topline.querySelector('.transport')!];

function layoutSettings() {
  const wide = app.dataset.layout === 'desktop';

  let inlineCount = 0;
  let fits = false;
  if (wide) {
    const gap = parseFloat(getComputedStyle(topline).columnGap);
    const base = fixedControls.reduce((width, node) => {
      const controlWidth = node.getBoundingClientRect().width;
      return controlWidth ? width + controlWidth + gap : width;
    }, -gap);
    const available = topline.getBoundingClientRect().width - base;
    const widths = settingsGroups.map(group => group.hidden ? 0 : group.getBoundingClientRect().width + gap);
    fits = widths.reduce((sum, width) => sum + width, 0) <= available;
    let remaining = available - settingsToggle.getBoundingClientRect().width - gap;
    for (const width of widths) {
      if (!fits && width > remaining) break;
      remaining -= width;
      inlineCount++;
    }
  }
  topline.classList.toggle('settings-fit', fits);
  if (fits) showSettings(false);
  settingsGroups.forEach((group, index) => {
    const host = index < inlineCount ? inlineSettings : settings;
    if (group.parentElement !== host) {
      const next = settingsGroups.slice(index + 1).find(item => item.parentElement === host);
      host.insertBefore(group, next ?? null);
    }
  });
}

const settingsResize = new ResizeObserver(layoutSettings);
for (const node of [topline, ...fixedControls, ...settingsGroups]) settingsResize.observe(node);
app.addEventListener('layoutchange', () => { showSettings(false); layoutSettings(); });
layoutSettings();

function showUrlError(message: string) {
  urlError.textContent = message;
  urlError.hidden = !message;
}

function setDownload(job?: AbortController) {
  download = job;
  fileUrl.disabled = urlOpen.disabled = !!job;
  urlOpen.textContent = job ? 'Downloading…' : 'Open URL';
}

function closeFileDialog() {
  download?.abort();
  setDownload();
  fileDialog.close();
}

function showFileDialog() {
  showUrlError('');
  fileDialog.showModal();
}

async function downloadFile(address: string, signal: AbortSignal) {
  const url = new URL(address);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Use an HTTP or HTTPS URL');
  let response: Response;
  try {
    response = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
  } catch {
    throw new Error('Cannot download the file. Check the URL and that the server allows cross-origin requests (CORS).');
  }
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
  const override = decodeURIComponent(url.hash.slice(1));
  const path = new URL(response.url).pathname;
  const disposition = response.headers.get('Content-Disposition');
  const attachment = disposition?.match(/(?:^|;)\s*filename=(?:"([^"]+)"|([^;]+))/i);
  const name = (/^[^/\\]+\.[a-z0-9]+$/i.test(override) ? override : '')
    || (attachment?.[1] ?? attachment?.[2])?.trim()
    || decodeURIComponent(path.slice(path.lastIndexOf('/') + 1));
  if (!/\.[a-z0-9]+$/i.test(name)) throw new Error('Add a filename with its extension to the URL, e.g. #music.xm');
  return new File([await response.blob()], name);
}

const fileSources = element('file-sources');
element('file-local').addEventListener('click', () => { fileSources.hidePopover(); fileInput.click(); });
element('file-remote').addEventListener('click', () => { fileSources.hidePopover(); showFileDialog(); });
element('file-cancel').addEventListener('click', closeFileDialog);
fileDialog.addEventListener('cancel', event => { event.preventDefault(); closeFileDialog(); });
urlForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (download) return;
  showUrlError('');
  const job = new AbortController();
  setDownload(job);
  try {
    const file = await downloadFile(fileUrl.value.trim(), job.signal);
    if (download === job) {
      openFiles([file]);
      closeFileDialog();
    }
  } catch (error) {
    if (download === job) showUrlError(reason(error));
  } finally {
    job.abort();
    if (download === job) setDownload();
  }
});
fileInput.addEventListener('change', () => {
  const files = Array.from(fileInput.files ?? []);
  fileInput.value = '';
  openFiles(files);
});
window.addEventListener('dragover', event => {
  if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }
});
window.addEventListener('drop', event => {
  const data = event.dataTransfer;
  if (!data?.types.includes('Files')) return;
  event.preventDefault();
  if (recordDialog.open) return;
  const items = Array.from(data.items).filter(item => item.kind === 'file');
  if (items.some(item => item.webkitGetAsEntry()?.isDirectory)) {
    playlist.setError('Open music files, not directories');
    return;
  }
  const files = Array.from(data.files);
  if (!files.length) return;
  openFiles(files);
  if (fileDialog.open) closeFileDialog();
});

function failRecording(error: Error) {
  recording?.controller.abort(error);
  recording?.frame?.reject(error);
}

async function startRecording() {
  if (!worker || pending || recording) return;
  const targets = playlist.exportTargets(state.selection);
  if (!targets.length) return;
  recordError.hidden = true;
  try {
    const options = recordingOptions(recordForm, state.settings);
    const job: RecordingJob = { controller: new AbortController(), startId: 0 };
    recording = job;
    const { signal } = job.controller;
    panels.releasePianos();
    detachAudio();
    controls.setRecordingFps(options.fps);
    showError('');
    recordOptions.hidden = recordActions.hidden = true;
    recordProgress.hidden = recordStatus.hidden = false;
    recordDialog.classList.add('is-exporting');
    recordClose.setAttribute('aria-label', 'Cancel export');
    recordClose.focus();
    updateControls();
    for (const [index, { selection, name }] of targets.entries()) {
      signal.throwIfAborted();
      panels.resetScroll();
      recordProgress.value = 0;
      record.style.removeProperty('--record-frame-offset');
      recordStatus.textContent = targets.length === 1 ? name : `${index + 1}/${targets.length} · ${name}`;
      job.startId = ++requestId;
      send({ type: 'recordStart', ...selection, video: !!options.video, duration: options.duration,
        fillDuration: options.fadeOutSeconds > 0 }, job.startId);
      const { blob, extension } = await recordViewport(app, options, signal, async () => {
        const frame = job.frame = { id: ++requestId, ...Promise.withResolvers<RecordingFrame>() };
        send({ type: 'recordFrame' }, frame.id);
        try {
          const rendered = await frame.promise;
          if (rendered.pcm.length) record.style.setProperty('--record-frame-offset', `${-rendered.start / options.sampleRate}s`);
          return rendered;
        } finally { job.frame = undefined; }
      }, percent => { recordProgress.value = percent; });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `${name}${extension}`;
      if (index === targets.length - 1) recordDialog.close();
      link.click();
      setTimeout(URL.revokeObjectURL, 60_000, link.href);
    }
  } catch (error) {
    const failure = recording?.controller.signal.reason ?? error;
    if (failure instanceof DOMException && failure.name === 'AbortError') recordDialog.close();
    else {
      recordError.textContent = `Cannot export: ${reason(failure)}`;
      recordError.hidden = false;
    }
  } finally {
    if (recording) {
      recording = undefined;
      controls.setRecordingFps(undefined);
      if (worker) {
        const id = ++requestId;
        pending = { id, type: 'recordStop' };
        send({ type: 'recordStop' }, id);
      }
      recordOptions.hidden = recordActions.hidden = false;
      recordProgress.hidden = recordStatus.hidden = true;
      recordDialog.classList.remove('is-exporting');
      record.style.removeProperty('--record-frame-offset');
      recordClose.setAttribute('aria-label', 'Close export');
      updateControls();
    }
  }
}

function showVideoOptions() {
  recordVideoOptions.hidden = recordVideoOptions.disabled = !recordVideo.checked;
}

record.addEventListener('click', () => {
  setRecordingLayout(app.dataset.layout === 'desktop');
  recordVideo.disabled = !supportsVideoExport();
  recordVideo.checked = !recordVideo.disabled;
  element('record-video-help').hidden = !recordVideo.disabled;
  showVideoOptions();
  showFadeOptions();
  recordError.hidden = true;
  recordDialog.showModal();
});
recordVideo.addEventListener('change', showVideoOptions);
function showFadeOptions() {
  recordFadeOptions.hidden = recordFadeOptions.disabled = !recordFade.checked;
}
recordFade.addEventListener('change', showFadeOptions);
let preview: AbortController | undefined;
previewDialog.addEventListener('close', () => {
  preview?.abort();
  previewFrame.hidden = true;
  previewFrame.width = previewFrame.height = 0;
});
recordPreview.addEventListener('click', async () => {
  if (preview) return;
  const fields = ['width', 'height', 'dpi'].map(name => recordForm.elements.namedItem(name) as HTMLInputElement);
  if (!fields.every(field => field.reportValidity())) return;
  const [width, height, dpi] = fields.map(field => field.valueAsNumber);
  const job = preview = new AbortController();
  recordError.hidden = true;
  try {
    previewDialog.showModal();
    const capture = viewportCapture(app, width, height, dpi);
    try {
      await capture.paint(AbortSignal.any([job.signal, AbortSignal.timeout(5000)]));
      if (!previewDialog.open) return;
      previewFrame.width = width;
      previewFrame.height = height;
      const context = previewFrame.getContext('2d');
      if (!context) throw new Error('Cannot initialize the preview canvas.');
      context.drawImage(capture.canvas, 0, 0);
      previewFrame.hidden = false;
    } finally {
      capture.close();
    }
  } catch (error) {
    if (previewDialog.open) {
      previewDialog.close();
      recordError.textContent = `Cannot preview: ${reason(error)}`;
      recordError.hidden = false;
    }
  } finally {
    preview = undefined;
  }
});
function closeRecordDialog() {
  if (recording) failRecording(new DOMException('Export cancelled', 'AbortError'));
  else recordDialog.close();
}
recordClose.addEventListener('click', closeRecordDialog);
recordDialog.addEventListener('cancel', event => { event.preventDefault(); closeRecordDialog(); });
recordForm.addEventListener('submit', event => {
  event.preventDefault();
  void startRecording();
});

const playbackModals = document.querySelectorAll<HTMLDialogElement>('dialog[data-freeze-playback-view]');

function draw() {
  requestAnimationFrame(draw);
  // Keep audio and the timeline advancing; only defer painting live playback.
  for (const dialog of playbackModals) if (dialog.open) return;
  const next = timeline.consume();
  if (next) applySnapshot(next);
}
requestAnimationFrame(draw);

play.addEventListener('click', () => {
  if (state.phase === 'SYNTH') { void transport('play'); return; }
  if (activeEpoch && audio.suspended) {
    const epoch = activeEpoch;
    void audio.unlock().catch(error => audioFailed(epoch, `Cannot resume audio: ${reason(error)}`));
    return;
  }
  void transport(state.phase === 'PLAY' ? 'pause' : 'play');
});
secondaryAction(play, () => { void transport(state.phase === 'SYNTH' ? 'play' : 'synth'); });
window.addEventListener('blur', () => panels.releasePianos());
window.addEventListener('pagehide', () => {
  failRecording(new Error('The page was closed'));
  worker?.terminate();
  inspectorAudio.close();
  audio.close();
});
