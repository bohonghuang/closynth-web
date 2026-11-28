import { AudioDevice } from './audio-device.ts';
import { element } from './dom.ts';
import { Panels } from './panels.ts';
import { desktop, Playlist } from './playlist.ts';
import { defaults, reason, type Command, type Request, type State, type WorkerMessage } from './protocol.ts';
import { SettingsControls } from './settings.ts';
import { VisualTimeline } from './visual-clock.ts';

const assetRoot = new URL(import.meta.env.BASE_URL + 'engine/', document.baseURI);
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
const filename = element('filename');
const alert = element('error');
const phase = element('phase');
const play = element<HTMLButtonElement>('play');
const stop = element<HTMLButtonElement>('stop');
const synth = element<HTMLButtonElement>('synth');
const resumeAudio = element<HTMLButtonElement>('resume-audio');
const peakDisplay = element('peak');
const underrunDisplay = element('underrun');
const fpsDisplay = element('draw-fps');
const trackScroll = element('track-scroll');

let worker: Worker | undefined;
let sessionId = 0;
let requestId = 0;
let name = '';
let loaded = false;
let previewRows = 4;
let pending: { id: number; type: Command['type'] } | undefined;
let state: State = { phase: 'STOP', ended: false, draining: false, selected: 0, settings: { ...defaults } };
let epochCounter = 0;
let activeEpoch = 0;
let audioStarted = false;
let peak = 0;
let underrunFrames = 0;
let uiWindow = performance.now();
let draws = 0;
const timeline = new VisualTimeline();
const audio = new AudioDevice(updateControls, audioFailed);

const panels = new Panels({ channel: (action, index) => send({ type: 'setChannel', action, index }),
  step: (index, delta, emit) => send({ type: 'stepTrack', index, delta, emit }) });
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
  play.disabled = synth.disabled = !idle || state.draining;
  stop.disabled = !idle;
  controls.setEnabled(idle && !state.draining);
  panels.setBusy(!idle);
  playlist.setBusy(!idle);
  play.textContent = state.phase === 'PLAY' ? 'Pause' : 'Play';
  synth.setAttribute('aria-pressed', String(state.phase === 'SYNTH'));
  const live = state.phase === 'PLAY' || state.phase === 'SYNTH';
  const label = state.ended ? 'STOP / ENDED' : live && !audioStarted ? 'STARTING' : state.phase;
  if (phase.textContent !== label) phase.textContent = label;
  resumeAudio.hidden = !activeEpoch || !audio.suspended;
}

function send(message: Command, id = ++requestId, transfer: Transferable[] = []) {
  worker?.postMessage({ ...message, sessionId, requestId: id } satisfies Request, transfer);
}

function structural(message: Command) {
  if (!loaded || pending) return;
  showError('');
  const id = ++requestId;
  pending = { id, type: message.type };
  updateControls();
  send(message, id);
}

async function transport(type: 'play' | 'pause' | 'stop' | 'synth') {
  if (!loaded || pending) return;
  if (type === 'pause' || type === 'stop') {
    detachAudio();
    structural({ type });
    return;
  }
  if (state.draining) return;
  showError('');
  const id = ++requestId;
  const session = sessionId;
  pending = { id, type };
  updateControls();
  try {
    await audio.unlock();
    if (session === sessionId && pending?.id === id) send({ type }, id);
  } catch (error) {
    if (session !== sessionId || pending?.id !== id) return;
    pending = undefined;
    showError(`Cannot start audio: ${reason(error)}`);
    updateControls();
  }
}

function detachAudio() {
  audio.detach();
  activeEpoch = 0;
  timeline.reset();
  audioStarted = false;
  peak = underrunFrames = 0;
  delete phase.dataset.audioEpoch;
  peakDisplay.textContent = '0.000';
  underrunDisplay.textContent = '0';
}

function audioFailed(epoch: number, message: string) {
  if (epoch !== activeEpoch) return;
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
  filename.textContent = name;
  showError(`Cannot open ${name}: ${error}`);
  updateControls();
}

function workerMessage(message: WorkerMessage) {
  if (message.sessionId !== sessionId) return;
  if (message.type === 'health') {
    if (message.epoch !== activeEpoch) return;
    peak = Math.max(peak, message.peak);
    underrunFrames = message.underrunFrames;
    timeline.advance(message.sourceFrame);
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
  state = message;
  if (message.audio === 'detach') detachAudio();
  if (message.audio === 'replace' && pending?.type !== 'pause') attachAudio();
  if (message.opened) {
    loaded = true;
    filename.textContent = name;
    playlist.setSongs(message.opened.songs);
    controls.setOptions(message.opened.resamplers);
  }
  if (command === 'selectSong') {
    panels.resetSelection();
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
  worker?.terminate();
  worker = undefined;
  state = { ...state, phase: 'STOP', ended: false, draining: false };
  showError(`${message}. Reopen the file to continue.`);
  updateControls();
}

async function openFile(file: File) {
  const session = ++sessionId;
  detachAudio();
  worker?.terminate();
  worker = undefined;
  loaded = false;
  name = file.name;
  filename.textContent = `Loading ${name}…`;
  filename.title = name;
  showError('');
  panels.clear();
  playlist.setSongs([]);
  state = { phase: 'STOP', ended: false, draining: false, selected: 0, settings: { ...defaults } };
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
    send({ type: 'open', module, hostUrl: new URL('clysm/web/lib.mjs', assetRoot).href, file,
      settings: state.settings, previewRows }, id);
  } catch (error) {
    if (session === sessionId) failOpen(reason(error));
  }
}

function updatePreviewRows() {
  const rows = desktop.matches ? Math.max(1, Math.min(36, Math.floor((trackScroll.clientHeight - 105) / 20.4))) : 4;
  if (rows === previewRows) return;
  previewRows = rows;
  if (loaded) send({ type: 'previewRows', rows });
}

new ResizeObserver(updatePreviewRows).observe(trackScroll);
desktop.addEventListener('change', updatePreviewRows);

element('open').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (file) void openFile(file);
});
window.addEventListener('dragover', event => {
  if (event.dataTransfer?.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; }
});
window.addEventListener('drop', event => {
  const data = event.dataTransfer;
  if (!data?.types.includes('Files')) return;
  event.preventDefault();
  const items = Array.from(data.items).filter(item => item.kind === 'file');
  if (items.length > 1 || data.files.length !== 1 || items[0]?.webkitGetAsEntry()?.isDirectory) {
    showError('Drop one file at a time');
    return;
  }
  const file = items[0]?.getAsFile() ?? data.files[0];
  if (file) void openFile(file);
});

function draw(now: DOMHighResTimeStamp) {
  requestAnimationFrame(draw);
  const next = timeline.consume();
  if (next) panels.apply(next);
  draws++;
  if (now - uiWindow >= 500) {
    fpsDisplay.textContent = String(Math.round(draws * 1000 / (now - uiWindow)));
    peakDisplay.textContent = peak.toFixed(3);
    underrunDisplay.textContent = String(underrunFrames);
    peak = 0;
    draws = 0;
    uiWindow = now;
  }
}

document.addEventListener('visibilitychange', () => {
  draws = 0;
  peak = 0;
  uiWindow = performance.now();
});
requestAnimationFrame(draw);

play.addEventListener('click', () => { void transport(state.phase === 'PLAY' ? 'pause' : 'play'); });
stop.addEventListener('click', () => { void transport('stop'); });
synth.addEventListener('click', () => { void transport('synth'); });
resumeAudio.addEventListener('click', () => {
  const epoch = activeEpoch;
  void audio.unlock().catch(error => audioFailed(epoch, `Cannot resume audio: ${reason(error)}`));
});
window.addEventListener('pagehide', () => { worker?.terminate(); audio.close(); });
