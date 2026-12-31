import './instrument-inspector.css';
import { blackHalf, blackHeightRatio, fullPiano, pianoKey, pianoKeys, pianoVelocity, pressedBlack, pressedWhite } from './piano-keys.ts';
import type { InstrumentActivity, InstrumentEntry, InstrumentWave, KeyWords, PianoNote } from './protocol.ts';

type Actions = {
  open(view: number, index: number, objectId: number): void;
  close(view: number): void;
  note(view: number, token: string, note: PianoNote, instrument: number | null): void;
  wave(view: number, instrument: number, width: number): void;
  audition(view: number, ticket: number, instrument: number | null): void;
  download(view: number, instrument: number, name: string): void;
};

type Row = {
  entry: InstrumentEntry;
  item: HTMLLIElement;
  button: HTMLButtonElement;
  name: HTMLSpanElement;
  level: number;
  update: number;
};
type HeldNote = { key: number; instrument: number | null };

// Q, R and I sit above gaps in the piano's black keys.
const bindings: ReadonlyMap<string, number> = new Map([
  ['KeyA', 0], ['KeyS', 2], ['KeyD', 4], ['KeyF', 5], ['KeyG', 7],
  ['KeyH', 9], ['KeyJ', 11], ['KeyK', 12], ['KeyL', 14],
  ['KeyW', 1], ['KeyE', 3], ['KeyT', 6], ['KeyY', 8], ['KeyU', 10],
  ['KeyO', 13], ['KeyP', 15],
]);
const noKeys: KeyWords = [0, 0, 0, 0];
const waveCacheSize = 16;
const icons = {
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  play: '<path d="m9 5 11 7-11 7Z" fill="currentColor"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1" fill="currentColor"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
  speaker: '<path d="M3 9h4l5-4v14l-5-4H3Z" fill="currentColor"/><path d="M16 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14"/>',
};

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function icon(name: keyof typeof icons): SVGSVGElement {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  node.setAttribute('viewBox', '0 0 24 24');
  node.setAttribute('aria-hidden', 'true');
  node.innerHTML = icons[name];
  return node;
}

function iconButton(label: string, image: keyof typeof icons, click: () => void) {
  const button = element('button', 'icon-button');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(icon(image));
  button.addEventListener('click', click);
  return button;
}

function resizeCanvas(canvas: HTMLCanvasElement) {
  const width = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio));
  const height = Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio));
  if (canvas.width === width && canvas.height === height) return false;
  canvas.width = width;
  canvas.height = height;
  return true;
}

export class InstrumentInspector {
  private readonly dialog = element('dialog', 'instrument-inspector');
  private readonly list = element('ul', 'instrument-inspector-list');
  private readonly listStatus = element('p', 'instrument-inspector-list-status');
  private readonly waveCanvas = element('canvas', 'instrument-inspector-wave');
  private readonly waveCtx = this.waveCanvas.getContext('2d')!;
  private readonly waveStatus = element('p', 'instrument-inspector-wave-status');
  private readonly waveName = element('span', 'instrument-inspector-wave-name');
  private readonly playhead = element('div', 'instrument-inspector-playhead');
  private readonly piano = element('canvas', 'instrument-inspector-piano');
  private readonly pianoCtx = this.piano.getContext('2d')!;
  private readonly octaveLabel = element('strong', 'instrument-inspector-octave');
  private readonly alert = element('p', 'instrument-inspector-error');
  private readonly playButton = iconButton('Play raw source', 'play', () => this.toggleAudition());
  private readonly downloadButton = iconButton('Download raw source as WAV', 'download', () => this.downloadWave());
  private readonly resize = new ResizeObserver(entries => {
    if (this.view === null) return;
    for (const { target } of entries) {
      if (target === this.piano && resizeCanvas(this.piano)) this.drawPiano();
      if (target === this.waveCanvas) {
        if (resizeCanvas(this.waveCanvas)) this.drawWave();
        this.requestWave();
      }
    }
  });
  private readonly rows = new Map<number, Row>();
  private readonly flashing = new Set<Row>();
  private readonly waveCache = new Map<number, InstrumentWave>();
  private readonly keyInstruments: (number | null)[] = Array(128).fill(null);
  private readonly held = new Map<string, HeldNote>();
  private readonly pointers = new Set<number>();
  private readonly keyColors = new Uint8Array(128);
  private keys = noKeys;
  private update = 0;
  private nextView = 0;
  private view: number | null = null;
  private selected: number | null = null;
  private displayed: number | null = null;
  private preview: number | null = null;
  private previewTicket = 0;
  private previewPosition: number | null = null;
  private sourceWave: InstrumentWave | null = null;
  private waveCacheWidth = 0;
  private requestedWidth = 0;
  private octave = 5;

  constructor(private readonly actions: Actions) {
    const titlebar = element('header', 'instrument-inspector-titlebar');
    const title = document.createElement('h2');
    title.id = 'instrument-inspector-title';
    title.textContent = 'Instrument Inspector';
    const close = iconButton('Close Instrument Inspector', 'close', () => this.close());
    close.autofocus = true;
    titlebar.append(title, close);

    const catalog = element('section', 'instrument-inspector-catalog');
    catalog.setAttribute('aria-label', 'Instruments');
    this.listStatus.setAttribute('role', 'status');
    catalog.append(this.listStatus, this.list);

    const waveform = element('section', 'instrument-inspector-display');
    waveform.setAttribute('aria-label', 'Source waveform');
    this.waveCanvas.setAttribute('role', 'img');
    this.playhead.setAttribute('aria-hidden', 'true');
    this.waveStatus.setAttribute('role', 'status');
    const controls = element('div', 'instrument-inspector-controls');
    const buttons = element('div', 'instrument-inspector-buttons');
    buttons.append(this.playButton, this.downloadButton);
    controls.append(this.waveName, buttons);
    waveform.append(this.waveCanvas, this.playhead, this.waveStatus, controls);
    const body = element('div', 'instrument-inspector-body');
    body.append(catalog, waveform);

    const pianoPanel = element('div', 'instrument-inspector-keyboard');
    const hint = element('p', 'instrument-inspector-hint');
    hint.id = 'instrument-inspector-keys-help';
    this.octaveLabel.setAttribute('aria-live', 'polite');
    const mappings = element('span', 'sr-only');
    mappings.textContent = '. Play white keys with A S D F G H J K L and black keys with W E T Y U O P.';
    hint.append('Left Shift / ← lowers · Right Shift / → raises · ', this.octaveLabel, mappings);
    this.piano.setAttribute('role', 'img');
    this.piano.setAttribute('aria-label', '128-key MIDI piano with computer key bindings');
    this.piano.setAttribute('aria-describedby', hint.id);
    pianoPanel.append(this.piano, hint);

    this.alert.setAttribute('role', 'alert');
    this.dialog.setAttribute('aria-labelledby', title.id);
    this.dialog.append(titlebar, this.alert, body, pianoPanel);
    this.dialog.setAttribute('data-freeze-playback-view', '');
    this.dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    this.dialog.addEventListener('close', () => { if (!this.dialog.open) this.close(); });
    this.dialog.addEventListener('keydown', this.keydown);
    this.piano.addEventListener('pointerdown', event => {
      if (event.button !== 0 || this.view === null) return;
      event.preventDefault();
      this.pointers.add(event.pointerId);
      this.piano.setPointerCapture(event.pointerId);
      this.movePointer(event);
    });
    this.piano.addEventListener('pointermove', this.movePointer);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      this.piano.addEventListener(type, ({ pointerId }) => {
        if (this.pointers.delete(pointerId)) this.release(`pointer:${pointerId}`);
      });
    }
    document.body.append(this.dialog);
  }

  open(index: number, objectId: number): void {
    this.close();
    const view = ++this.nextView;
    this.view = view;
    this.octave = 5;
    this.updateOctaveLabel();
    this.listStatus.hidden = false;
    this.listStatus.textContent = 'Finding instruments…';
    this.dialog.setAttribute('aria-busy', 'true');
    this.clearError();
    this.updateWavePanel();
    this.updatePreviewButton();
    this.updatePlayhead();
    this.dialog.showModal();
    window.addEventListener('keyup', this.keyup, true);
    window.addEventListener('blur', this.releaseAll);
    this.resize.observe(this.piano);
    this.resize.observe(this.waveCanvas);
    resizeCanvas(this.piano);
    resizeCanvas(this.waveCanvas);
    this.drawPiano();
    this.drawWave();
    this.actions.open(view, index, objectId);
  }

  close(): void {
    this.dismiss(true);
  }

  invalidated(view: number): void {
    if (view === this.view) this.dismiss(false);
  }

  private dismiss(notify: boolean): void {
    const view = this.view;
    if (view === null) return;
    if (!notify) this.held.clear();
    this.releaseAll();
    this.view = null;
    window.removeEventListener('keyup', this.keyup, true);
    window.removeEventListener('blur', this.releaseAll);
    this.resize.disconnect();
    this.dialog.close();
    this.rows.clear();
    this.flashing.clear();
    this.waveCache.clear();
    this.waveCacheWidth = 0;
    this.list.replaceChildren();
    this.keyInstruments.fill(null);
    this.keys = noKeys;
    this.selected = this.displayed = this.preview = this.previewPosition = null;
    this.sourceWave = null;
    this.requestedWidth = 0;
    this.dialog.removeAttribute('aria-busy');
    if (notify) this.actions.close(view);
  }

  catalog(view: number, entries: InstrumentEntry[]): void {
    if (view !== this.view) return;
    this.keyInstruments.fill(null);
    const seen = new Set<number>();
    let next = this.list.firstElementChild;
    for (const entry of entries) {
      seen.add(entry.id);
      // Later discoveries can use a key already represented by the main catalog.
      for (const key of entry.keys) this.keyInstruments[key] ??= entry.id;
      let row = this.rows.get(entry.id);
      if (!row) {
        const item = document.createElement('li');
        const button = element('button', 'instrument-inspector-entry');
        button.type = 'button';
        button.addEventListener('click', () => this.select(entry.id));
        const name = document.createElement('span');
        button.append(icon('speaker'), name);
        item.append(button);
        row = { entry, item, button, name, level: 0, update: 0 };
        this.rows.set(entry.id, row);
      }
      row.entry = entry;
      if (row.name.textContent !== entry.name) row.name.textContent = row.button.title = entry.name;
      if (row.item !== next) this.list.insertBefore(row.item, next);
      next = row.item.nextElementSibling;
    }
    for (const [id, row] of this.rows) {
      if (seen.has(id)) continue;
      row.item.remove();
      this.rows.delete(id);
      this.flashing.delete(row);
    }
    if (this.selected !== null && !seen.has(this.selected)) this.selected = null;
    if (this.displayed === null || !seen.has(this.displayed)) this.showInstrument(entries[0]?.id ?? null);
    this.updateEntries();
    this.listStatus.hidden = entries.length !== 0;
    this.listStatus.textContent = entries.length ? '' : 'No instruments found';
    this.dialog.removeAttribute('aria-busy');
    this.updateWavePanel();
    this.drawPiano();
  }

  activity(view: number, activity: InstrumentActivity): void {
    if (view !== this.view) return;
    const update = ++this.update;
    for (const [id, age] of activity.ages) {
      const row = this.rows.get(id);
      if (!row) continue;
      row.update = update;
      this.setFlash(row, Math.max(0, Math.min(1, 1 - age * 2)));
    }
    for (const row of this.flashing) {
      if (row.update !== update) this.setFlash(row, 0);
    }
    if (activity.youngest !== null) this.showInstrument(activity.youngest);
    if (activity.keys.some((bits, i) => bits !== this.keys[i])) {
      this.keys = activity.keys;
      this.drawPiano();
    }
  }

  waveform(view: number, instrument: number, wave: InstrumentWave): void {
    if (view !== this.view || instrument !== this.displayed) return;
    this.sourceWave = wave;
    this.waveCache.delete(instrument);
    this.waveCache.set(instrument, wave);
    if (this.waveCache.size > waveCacheSize) this.waveCache.delete(this.waveCache.keys().next().value!);
    this.updateWavePanel();
    this.drawWave();
    this.updatePlayhead();
  }

  position(view: number, ticket: number, position: number | null): void {
    if (view !== this.view || ticket !== this.previewTicket) return;
    this.previewPosition = position;
    if (position === null) {
      this.preview = null;
      this.updatePreviewButton();
    }
    this.updatePlayhead();
  }

  error(view: number, message: string): void {
    if (view !== this.view) return;
    if (this.dialog.hasAttribute('aria-busy')) {
      this.dialog.removeAttribute('aria-busy');
      this.listStatus.textContent = 'Could not load instruments';
      this.updateWavePanel();
    } else if (this.displayed !== null && this.sourceWave === null) {
      this.waveStatus.textContent = 'Waveform unavailable';
    }
    this.alert.hidden = false;
    this.alert.textContent = message;
  }

  downloaded(view: number, name: string, wav: ArrayBuffer): void {
    if (view !== this.view) return;
    const link = document.createElement('a');
    const href = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
    link.href = href;
    link.download = /\.wav$/i.test(name) ? name : `${name}.wav`;
    link.click();
    setTimeout(URL.revokeObjectURL, 60_000, href);
  }

  private select(instrument: number): void {
    this.clearError();
    this.selected = this.selected === instrument ? null : instrument;
    this.showInstrument(instrument);
    this.updateEntries();
    this.drawPiano();
  }

  private updateEntries(): void {
    for (const [id, { button }] of this.rows) {
      const pressed = String(id === this.selected);
      if (button.getAttribute('aria-pressed') !== pressed) button.setAttribute('aria-pressed', pressed);
      if (id === this.displayed) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
    }
  }

  private setFlash(row: Row, level: number): void {
    if (row.level === level) return;
    row.level = level;
    if (level) {
      row.button.style.setProperty('--instrument-flash', String(level));
      this.flashing.add(row);
    } else {
      row.button.style.removeProperty('--instrument-flash');
      this.flashing.delete(row);
    }
  }

  private showInstrument(instrument: number | null): void {
    if (this.displayed === instrument) return;
    if (this.displayed !== null) this.rows.get(this.displayed)?.button.removeAttribute('aria-current');
    this.displayed = instrument;
    if (instrument !== null) this.rows.get(instrument)?.button.setAttribute('aria-current', 'true');
    this.sourceWave = instrument === null ? null : (this.waveCache.get(instrument) ?? null);
    this.requestedWidth = 0;
    this.updateWavePanel();
    this.updatePlayhead();
    this.drawWave();
    this.requestWave();
  }

  private requestWave(): void {
    if (this.view === null || this.displayed === null || !this.waveCanvas.clientWidth) return;
    const width = Math.min(4096, this.waveCanvas.width);
    if (width !== this.waveCacheWidth) {
      this.waveCacheWidth = width;
      this.waveCache.clear();
    }
    if (width === this.requestedWidth || this.waveCache.has(this.displayed)) return;
    this.requestedWidth = width;
    this.actions.wave(this.view, this.displayed, width);
  }

  private updateWavePanel(): void {
    const name = this.displayed === null ? '' : (this.rows.get(this.displayed)?.entry.name ?? String(this.displayed));
    const channels = this.sourceWave?.traces.length ?? 0;
    this.waveCanvas.setAttribute('aria-label', name ? `Instrument ${name}${channels === 2 ? ', stereo' : ''} waveform` : 'No waveform');
    this.waveName.hidden = !name;
    this.waveName.textContent = name;
    this.waveName.title = name;
    this.waveStatus.textContent = this.displayed === null
      ? (this.dialog.hasAttribute('aria-busy') ? 'Waiting for instruments…' : 'No instrument waveform')
      : (this.sourceWave === null ? 'Loading waveform…' : channels ? '' : 'No waveform available');
    this.waveStatus.hidden = !this.waveStatus.textContent;
    this.downloadButton.disabled = this.displayed === null;
    this.playButton.disabled = this.displayed === null && this.preview === null;
  }

  private toggleAudition(): void {
    if (this.view === null) return;
    const instrument = this.preview === null ? this.displayed : null;
    this.clearError();
    this.preview = instrument;
    this.previewPosition = null;
    this.updatePreviewButton();
    this.updatePlayhead();
    this.actions.audition(this.view, ++this.previewTicket, instrument);
  }

  private updatePreviewButton(): void {
    const playing = this.preview !== null;
    const label = playing ? 'Stop raw source' : 'Play raw source';
    if (this.playButton.title !== label) {
      this.playButton.title = label;
      this.playButton.setAttribute('aria-label', label);
      this.playButton.replaceChildren(icon(playing ? 'stop' : 'play'));
    }
    this.playButton.disabled = !playing && this.displayed === null;
  }

  private updatePlayhead(): void {
    const position = this.previewPosition;
    const frames = this.sourceWave?.frames ?? 0;
    const visible = this.preview === this.displayed && position !== null && position >= 0 && position < frames;
    this.playhead.hidden = !visible;
    if (visible) this.playhead.style.insetInlineStart = `${position * 100 / frames}%`;
  }

  private downloadWave(): void {
    if (this.view === null || this.displayed === null) return;
    this.clearError();
    this.actions.download(this.view, this.displayed, this.rows.get(this.displayed)?.entry.name ?? String(this.displayed));
  }

  private clearError(): void {
    this.alert.hidden = true;
    this.alert.textContent = '';
  }

  private drawWave(): void {
    const { width, height } = this.waveCanvas;
    const ctx = this.waveCtx;
    ctx.clearRect(0, 0, width, height);
    const traces = this.sourceWave?.traces;
    if (!traces?.length) return;
    const track = height / traces.length;
    ctx.lineWidth = Math.max(1, devicePixelRatio * .8);
    for (let ear = 0; ear < traces.length; ear++) {
      const trace = traces[ear];
      const bins = trace.length / 2;
      const center = (ear + .5) * track;
      const amplitude = track * .46;
      ctx.fillStyle = '#423357';
      ctx.fillRect(0, center, width, ctx.lineWidth);
      if (ear) ctx.fillRect(0, ear * track, width, ctx.lineWidth);
      if (!bins) continue;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, ear * track, width, track);
      ctx.clip();
      const step = width / bins;
      // Include both canvas edges even when the source contains only one bin.
      ctx.beginPath();
      ctx.moveTo(0, center - trace[1] * amplitude);
      for (let i = 0; i < bins; i++) ctx.lineTo((i + .5) * step, center - trace[i * 2 + 1] * amplitude);
      ctx.lineTo(width, center - trace[trace.length - 1] * amplitude);
      ctx.lineTo(width, center - trace[trace.length - 2] * amplitude);
      for (let i = bins - 1; i >= 0; i--) ctx.lineTo((i + .5) * step, center - trace[i * 2] * amplitude);
      ctx.lineTo(0, center - trace[0] * amplitude);
      ctx.closePath();
      ctx.fillStyle = ctx.strokeStyle = '#a77af1';
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  private readonly keydown = (event: KeyboardEvent): void => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return;
    const { code } = event;
    const delta = code === 'ShiftLeft' || code === 'ArrowLeft' ? -1
      : code === 'ShiftRight' || code === 'ArrowRight' ? 1 : 0;
    if (delta) {
      event.preventDefault();
      if (event.repeat) return;
      const octave = Math.min(10, Math.max(0, this.octave + delta));
      if (octave !== this.octave) {
        this.octave = octave;
        this.updateOctaveLabel();
        this.drawPiano();
      }
      return;
    }
    const offset = bindings.get(code);
    if (offset === undefined) return;
    event.preventDefault();
    const key = this.octave * 12 + offset;
    if (!event.repeat && key < pianoKeys.length) this.press(code, key, .8);
  };

  private readonly keyup = (event: KeyboardEvent): void => {
    if (!this.held.has(event.code)) return;
    event.preventDefault();
    this.release(event.code);
  };

  private readonly movePointer = (event: PointerEvent): void => {
    if (!this.pointers.has(event.pointerId)) return;
    const bounds = this.piano.getBoundingClientRect();
    const y = (event.clientY - bounds.top) / bounds.height;
    const key = pianoKey((event.clientX - bounds.left) * fullPiano.whites / bounds.width, y);
    const token = `pointer:${event.pointerId}`;
    if (key === null) this.release(token);
    else this.press(token, key, pianoVelocity(key, y));
  };

  private press(token: string, key: number, velocity: number): void {
    const view = this.view;
    if (view === null || this.held.get(token)?.key === key) return;
    const instrument = this.selected;
    this.held.set(token, { key, instrument });
    this.actions.note(view, token, { key, velocity }, instrument);
    this.drawPiano();
  }

  private release(token: string): void {
    const note = this.held.get(token);
    if (!note || this.view === null) return;
    this.held.delete(token);
    this.actions.note(this.view, token, null, note.instrument);
    this.drawPiano();
  }

  private readonly releaseAll = (): void => {
    const view = this.view;
    if (view !== null && this.held.size) {
      for (const [token, note] of this.held) this.actions.note(view, token, null, note.instrument);
      this.held.clear();
      this.drawPiano();
    }
    for (const id of this.pointers) {
      this.pointers.delete(id);
      if (this.piano.hasPointerCapture(id)) this.piano.releasePointerCapture(id);
    }
  };

  private updateOctaveLabel(): void {
    this.octaveLabel.textContent = `Octave ${this.octave - 1} · C = MIDI ${this.octave * 12}`;
  }

  private markRegion(id: number | null): void {
    if (id === null) return;
    const keys = this.rows.get(id)?.entry.keys;
    if (keys) for (const key of keys) this.keyColors[key] |= 1;
  }

  private drawPiano(): void {
    const { width, height } = this.piano;
    const ctx = this.pianoCtx;
    if (!this.piano.clientWidth) return;
    this.keyColors.fill(0);
    this.markRegion(this.selected);
    for (const { key, instrument } of this.held.values()) {
      this.keyColors[key] |= 2;
      const region = instrument ?? this.keyInstruments[key];
      if (region !== this.selected) this.markRegion(region);
    }
    ctx.clearRect(0, 0, width, height);
    const unit = width / fullPiano.whites;
    const blackHeight = height * blackHeightRatio;
    // Whites cover the full deck; black keys sit on top and use the same geometry as hit testing.
    for (let pass = 0; pass < 2; pass++) {
      const black = pass === 1;
      for (let key = 0; key < pianoKeys.length; key++) {
        const geometry = pianoKeys[key];
        if (geometry.black !== black) continue;
        const color = this.keyColors[key] | ((this.keys[key >>> 5] & (1 << (key & 31))) ? 2 : 0);
        ctx.fillStyle = color & 2 ? (black ? pressedBlack : pressedWhite) : color & 1
          ? (black ? '#393149' : '#bfb7cd') : (black ? '#151020' : '#f6f2fa');
        const left = (geometry.x - (black ? blackHalf : 0)) * unit;
        const keyWidth = black ? 2 * blackHalf * unit : unit * .94;
        const keyHeight = black ? blackHeight : height;
        ctx.beginPath();
        ctx.roundRect(left, 0, keyWidth, keyHeight, Math.min(keyWidth / 5, devicePixelRatio * 2));
        ctx.fill();
      }
    }
    this.drawBindings(unit, blackHeight);
  }

  private drawBindings(unit: number, blackHeight: number): void {
    const ctx = this.pianoCtx;
    const height = this.piano.height;
    const scale = devicePixelRatio;
    const font = Math.round(Math.min(12 * scale, Math.max(8 * scale, unit * .75)));
    const badgeWidth = font + scale * 2;
    const badgeHeight = font + scale * 3;
    const rows = Math.ceil(badgeWidth / unit);
    ctx.font = `600 ${font}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const [code, offset] of bindings) {
      const geometry = pianoKeys[this.octave * 12 + offset];
      if (!geometry) continue;
      const { x, black } = geometry;
      const row = x % rows;
      const base = black ? blackHeight : height;
      const y = base - (row + 1) * (badgeHeight + scale) - scale;
      const center = Math.min(this.piano.width - badgeWidth / 2,
        Math.max(badgeWidth / 2, (x + (black ? 0 : .47)) * unit));
      ctx.fillStyle = '#292533df';
      ctx.beginPath();
      ctx.roundRect(center - badgeWidth / 2, y, badgeWidth, badgeHeight, 2 * scale);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(code[3], center, y + badgeHeight / 2);
    }
  }
}
