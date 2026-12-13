import { AudioDevice } from './audio-device.ts';
import { element } from './dom.ts';
import { stagePianoNote, type PendingPianoNotes } from './piano-input.ts';
import { Panels } from './panels.ts';
import { desktop, Playlist } from './playlist.ts';
import { activeWaveform, defaults, reason, type BackendFormat, type Command, type Request, type Snapshot, type State, type WorkerMessage } from './protocol.ts';
import { SettingsControls } from './settings.ts';
import { VisualTimeline } from './visual-clock.ts';
import { secondaryAction } from './secondary-action.ts';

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
const filename = element<HTMLButtonElement>('filename');
const alert = element('error');
const phase = element('phase');
const play = element<HTMLButtonElement>('play');
const eventErrorBadge = element<HTMLButtonElement>('event-error-badge');
const eventErrors = element('event-errors');
const eventErrorList = element('event-error-list');
let eventErrorView: number | undefined;
const settingsToggle = element<HTMLButtonElement>('settings-toggle');
const settings = element<HTMLFieldSetElement>('settings');
const tempo = element('tempo');

let worker: Worker | undefined;
let sessionId = 0;
let requestId = 0;
let name = '';
let loaded = false;
let pending: { id: number; type: Command['type'] } | undefined;
let state: State = { phase: 'STOP', ended: false, draining: false, selected: 0, settings: { ...defaults } };
let epochCounter = 0;
let activeEpoch = 0;
let audioStarted = false;
const catalogs = new Map<number, string[]>();
const timeline = new VisualTimeline();
const audio = new AudioDevice(updateControls, audioFailed);
const interpolation = element<HTMLInputElement>('output-interp');
interpolation.addEventListener('change', () => audio.setInterpolation(interpolation.checked));

type PianoCommand = Extract<Command, { type: 'pianoNote' }>;
let pianoStartup: PendingPianoNotes | undefined;

function playPiano(channel: number, note: PianoCommand['note']) {
  if (!loaded || state.draining) return;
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

const panels = new Panels({ channel: (action, index) => send({ type: 'setChannel', action, index }),
  step: (index, delta, emit) => send({ type: 'stepTrack', index, delta, emit }),
  jump: (index, position, emit) => send({ type: 'jumpTrack', index, position, emit }),
  close: index => send({ type: 'closeTrack', index }),
  piano: playPiano,
  waveformWidth: width => send({ type: 'waveformWidth', width }) });
const playlist = new Playlist(index => {
  playlist.setError('');
  structural({ type: 'selectSong', index });
});
const controls = new SettingsControls(settings => structural({ type: 'configure', settings }));

function showError(text: string) {
  alert.textContent = text;
  alert.hidden = !text;
}

function updateControls() {
  const idle = loaded && !pending;
  const live = state.phase === 'PLAY' || state.phase === 'SYNTH';
  const suspended = live && activeEpoch !== 0 && audio.suspended;
  play.disabled = !idle || (state.draining && !suspended);
  controls.setEnabled(idle && !state.draining);
  panels.setBusy(!idle);
  playlist.setBusy(!idle);
  const action = state.phase === 'SYNTH' ? 'Exit Synth' : suspended ? 'Resume audio' : live ? 'Pause' : 'Play';
  play.dataset.mode = suspended && state.phase !== 'SYNTH' ? 'PAUSE' : state.phase;
  play.setAttribute('aria-label', action);
  play.title = state.phase === 'SYNTH' ? 'Click, right-click, or hold to exit Synth'
    : `${action} · right-click, hold, or Shift+Enter: Enter Synth`;
  const label = state.ended ? 'STOP / ENDED' : live && !audioStarted ? 'STARTING' : state.phase;
  if (phase.textContent !== label) phase.textContent = label;
}

function send(message: Command, id = ++requestId, transfer: Transferable[] = []) {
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
  if (!loaded || pending) return;
  if (message.type === 'selectSong') panels.releasePianos();
  showError('');
  const id = ++requestId;
  pending = { id, type: message.type };
  updateControls();
  send(message, id);
}

async function transport(type: 'play' | 'pause' | 'synth') {
  if (!loaded || pending) return;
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
  if (loaded) {
    const id = ++requestId;
    pending = { id, type: 'pause' };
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

function failOpen(error: string) {
  pending = undefined;
  worker?.terminate();
  worker = undefined;
  filename.textContent = 'No file...';
  filename.title = 'Open file';
  showError(`Cannot open ${name}: ${error}`);
  updateControls();
}

function restoreCatalogs(snapshot: Snapshot) {
  // Hydrate in message order, even if the audio epoch no longer consumes this frame.
  for (const track of snapshot.tracks) {
    if (track.rows.length || track.total === 0) catalogs.set(track.index, track.rows);
    else track.rows = catalogs.get(track.index)!;
  }
}

function workerMessage(message: WorkerMessage) {
  if (message.sessionId !== sessionId) return;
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
  const command = pending?.id === message.requestId ? pending.type : undefined;
  if (command) pending = undefined;
  if (message.type === 'error') {
    if (command === 'open') failOpen(message.reason);
    else {
      if (message.epoch !== undefined) {
        detachAudio();
        state = { ...state, phase: 'PAUSE', draining: false };
      }
      if (command === 'attachAudio') audioFailed(activeEpoch, message.reason);
      if (command === 'selectSong') playlist.setError(message.reason);
      showError(message.reason);
      updateControls();
    }
    return;
  }
  const mode = activeWaveform(message.settings);
  const waveformChanged = mode !== activeWaveform(state.settings);
  if (waveformChanged) timeline.reset();
  if (waveformChanged || message.settings.piano !== state.settings.piano) {
    panels.setVisualizer(message.settings.piano, mode);
  }
  state = message;
  if (message.audio === 'detach') {
    panels.releasePianos();
    detachAudio(state.phase === 'PAUSE');
  }
  if (message.audio === 'replace' && pending?.type !== 'pause') attachAudio();
  if (message.opened) {
    loaded = true;
    playlist.setSongs(message.opened.songs);
    controls.setOptions(message.opened.resamplers);
  }
  if (command === 'selectSong') {
    panels.resetScroll();
    playlist.close();
  }
  playlist.setSelected(state.selected);
  controls.apply(state.settings);
  if (message.snapshot) panels.apply(message.snapshot);
  updateControls();
}

function workerFailed(event: ErrorEvent) {
  const message = event.message || 'The synthesis worker crashed';
  if (!loaded) { failOpen(message); return; }
  detachAudio();
  pending = undefined;
  loaded = false;
  pianoStartup = undefined;
  panels.releasePianos();
  worker?.terminate();
  worker = undefined;
  eventErrors.hidePopover();
  showEventErrorCount(0);
  state = { ...state, phase: 'STOP', ended: false, draining: false };
  showError(`${message}. Reopen the file to continue.`);
  updateControls();
}

async function openFile(file: File, soundFont?: File) {
  const session = ++sessionId;
  pianoStartup = undefined;
  detachAudio();
  worker?.terminate();
  worker = undefined;
  eventErrors.hidePopover();
  showEventErrorCount(0);
  loaded = false;
  catalogs.clear();
  name = file.name;
  const path = file.webkitRelativePath || name;
  filename.textContent = path;
  filename.title = path;
  showError('');
  panels.clear();
  playlist.setSongs([]);
  state = { phase: 'STOP', ended: false, draining: false, selected: 0, settings: { ...defaults } };
  panels.setVisualizer(defaults.piano, undefined);
  controls.apply(state.settings, true);
  controls.setOptions([defaults.resampler]);
  const id = ++requestId;
  pending = { id, type: 'open' };
  updateControls();
  try {
    const module = await compileEngine();
    if (session !== sessionId) return;
    const next = new Worker(new URL('./engine-worker.ts', import.meta.url), { type: 'module' });
    worker = next;
    next.addEventListener('message', ({ data }: MessageEvent<WorkerMessage>) => {
      if (worker === next) workerMessage(data);
    });
    next.addEventListener('error', event => { if (worker === next) workerFailed(event); });
    send({ type: 'open', module, hostUrl, file,
      soundFont, settings: state.settings }, id);
  } catch (error) {
    if (session === sessionId) failOpen(reason(error));
  }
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
const logo = element<HTMLButtonElement>('logo');
const backendPanel = element('backend-panel');
const backendFormats = element('backend-formats');
let backendLoad: Promise<void> | undefined;
let pinned = false;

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

logo.addEventListener('click', () => { pinned = !backendPanel.matches(':popover-open'); });
logo.addEventListener('pointerenter', event => {
  if (event.pointerType === 'mouse' && !backendPanel.matches(':popover-open')) backendPanel.showPopover();
});
for (const node of [logo, backendPanel]) {
  node.addEventListener('pointerleave', event => {
    const next = event.relatedTarget;
    if (event.pointerType === 'mouse' && !pinned && !backendPanel.contains(next as Node) && !logo.contains(next as Node)
        && !backendPanel.contains(document.activeElement)) backendPanel.hidePopover();
  });
}
backendPanel.addEventListener('toggle', () => {
  const open = backendPanel.matches(':popover-open');
  logo.setAttribute('aria-expanded', String(open));
  if (open) loadBackendFormats();
  else pinned = false;
});

const inlineSettings = element('settings-inline');
const topline = inlineSettings.parentElement!;
const settingsGroups = Array.from(settings.children) as HTMLElement[];
const fixedControls = [topline.querySelector('h1')!, topline.querySelector('.transport')!, tempo];

function layoutSettings() {
  const wide = desktop.matches;
  if (wide && tempo.parentElement !== topline) settingsToggle.before(tempo);
  if (!wide && tempo.parentElement !== settings) settings.prepend(tempo);

  let inlineCount = 0;
  let fits = false;
  if (wide) {
    const gap = parseFloat(getComputedStyle(topline).columnGap);
    const base = fixedControls.reduce((width, node) => width + node.getBoundingClientRect().width, 0)
      + (fixedControls.length - 1) * gap;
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
desktop.addEventListener('change', () => { showSettings(false); layoutSettings(); });
layoutSettings();

function openFiles(files: File[], reportError = showError) {
  if (!files.length) return;
  const midi = files.find(file => /\.midi?$/i.test(file.name));
  const soundFont = files.find(file => /\.sf2$/i.test(file.name));
  if (files.length === 2 && midi && soundFont) {
    void openFile(midi, soundFont);
    return true;
  } else if (files.length === 1 && !midi && !soundFont) {
    void openFile(files[0]);
    return true;
  } else {
    reportError('Open one music file, or select a MIDI file and a SoundFont together');
  }
}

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
    const files = [await downloadFile(fileUrl.value.trim(), job.signal)];
    if (download === job && openFiles(files, showUrlError)) closeFileDialog();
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
  const items = Array.from(data.items).filter(item => item.kind === 'file');
  if (items.some(item => item.webkitGetAsEntry()?.isDirectory)) {
    showError('Open music files, not directories');
    return;
  }
  if (openFiles(Array.from(data.files)) && fileDialog.open) closeFileDialog();
});

function draw() {
  requestAnimationFrame(draw);
  const next = timeline.consume();
  if (next) panels.apply(next);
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
window.addEventListener('pagehide', () => { worker?.terminate(); audio.close(); });
