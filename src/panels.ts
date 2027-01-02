import { element } from './dom.ts';
import { blackHalf, blackHeightRatio, fullPiano, pianoKey, pianoKeys, pianoVelocity, pianoWindow, pressedBlack, pressedWhite } from './piano-keys.ts';
import type { ChannelAction, ChannelState, KeyWords, PianoNote, SlotAction, SlotResult, Snapshot, TrackState, WaveformFrame, WaveformMode } from './protocol.ts';
import { secondaryAction } from './secondary-action.ts';
import { SlotEditor } from './slot-editor.ts';

type Actions = {
  channel(action: ChannelAction, index: number): void;
  inspect(index: number, objectId: number): boolean;
  slot(index: number, objectId: number, name: string, action: SlotAction): number | undefined;
  unwatchSlot(watchId: number): void;
  step(index: number, delta: -1 | 1, emit: boolean): void;
  jump(index: number, position: number, emit: boolean): void;
  close(index: number): void;
  piano(index: number, note: PianoNote): void;
  waveformWidth(width: number): void;
};

function button(label: string, className: string, click: () => void): HTMLButtonElement {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = className;
  node.textContent = label;
  node.addEventListener('click', click);
  return node;
}

function showText(node: Text, value: string): void {
  if (node.data !== value) node.data = value;
}

function textIn(node: HTMLElement): Text {
  const text = document.createTextNode('');
  node.append(text);
  return text;
}

function pressed(node: HTMLButtonElement, value: boolean): void {
  const state = value ? 'true' : 'false';
  if (node.getAttribute('aria-pressed') !== state) node.setAttribute('aria-pressed', state);
}

function disabled(node: HTMLButtonElement, value: boolean): void {
  if (node.disabled !== value) node.disabled = value;
}

function span(className: string, label = ''): HTMLSpanElement {
  const node = document.createElement('span');
  node.className = className;
  node.textContent = label;
  return node;
}

const voiceHues = [0, 32, 58, 122, 188, 223, 279];
const voiceColors = [0xbf, 0x7f, 0x3f, 0].flatMap(low => voiceHues.map(hue =>
  hue === 0 ? `rgb(255 ${low} ${low})` : `hsl(${hue} 100% ${(255 + low) / 5.1}%)`,
));
const float32Epsilon = 2 ** -23;

class PianoCanvas {
  readonly canvas = document.createElement('canvas');
  private readonly context = this.canvas.getContext('2d')!;
  private readonly background = new OffscreenCanvas(1, 1);
  private readonly backgroundContext = this.background.getContext('2d')!;
  private keys: KeyWords = [0, 0, 0, 0];
  private split = false;
  private window = fullPiano;
  busy = false;
  private pointer?: { id: number; key: number | null };

  constructor(private readonly index: number, private readonly note: (note: PianoNote) => void) {
    this.canvas.className = 'channel-visualizer piano';
    this.canvas.id = `piano-${index}`;
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', `Channel ${index} keyboard`);
    this.canvas.addEventListener('pointerdown', event => {
      if (event.button !== 0 || this.busy || this.pointer) return;
      event.preventDefault();
      this.canvas.setPointerCapture(event.pointerId);
      this.pointer = { id: event.pointerId, key: null };
      this.move(event);
    });
    this.canvas.addEventListener('pointermove', event => this.move(event));
    this.canvas.addEventListener('pointerup', event => {
      if (this.pointer?.id !== event.pointerId) return;
      this.release();
    });
    for (const type of ['pointercancel', 'lostpointercapture'] as const) {
      this.canvas.addEventListener(type, event => { if (this.pointer?.id === event.pointerId) this.release(); });
    }
  }

  release(): void {
    const pointer = this.pointer;
    if (!pointer) return;
    this.pointer = undefined;
    if (this.canvas.hasPointerCapture(pointer.id)) this.canvas.releasePointerCapture(pointer.id);
    if (pointer.key !== null) this.note(null);
  }

  private move(event: PointerEvent): void {
    const pointer = this.pointer;
    if (!pointer || pointer.id !== event.pointerId) return;
    const { left, top, width, height } = this.canvas.getBoundingClientRect();
    const y = (event.clientY - top) / height;
    const key = pianoKey((event.clientX - left) * this.window.whites / width, y, this.window);
    if (key === pointer.key) return;
    pointer.key = key;
    if (this.split && key !== null) {
      const previous = this.window;
      this.setWindow(pianoWindow(this.keys, key));
      if (this.window !== previous) this.drawPiano();
    }
    this.note(key === null ? null : { key, velocity: pianoVelocity(key, y) });
  }

  setSplit(split: boolean): void {
    if (split !== this.split) {
      this.release();
      this.split = split;
      this.setWindow(split ? pianoWindow(this.keys) : fullPiano);
    }
    this.drawPiano();
  }

  private setWindow(window: typeof fullPiano): void {
    if (window === this.window) return;
    this.window = window;
    this.canvas.setAttribute('aria-label', `Channel ${this.index} keyboard${this.split ? `, MIDI ${window.first}–${window.end - 1}` : ''}`);
    this.sizePiano(this.canvas.width, this.canvas.height);
  }


  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0 || (width === this.canvas.width && height === this.canvas.height)) return;
    this.canvas.width = width;
    this.canvas.height = height;
    this.drawPiano();
  }

  private drawPiano(): void {
    const { width, height } = this.canvas;
    if (this.background.width !== width || this.background.height !== height) this.sizePiano(width, height);
    const ctx = this.context;
    const unit = width / this.window.whites;
    const blackHeight = height * blackHeightRatio;
    ctx.drawImage(this.background, 0, 0);
    for (let word = 0; word < 4; word++) {
      for (let bits = this.keys[word]; bits !== 0; bits &= bits - 1) {
        const i = word * 32 + 31 - Math.clz32(bits & -bits);
        if (i < this.window.first || i >= this.window.end) continue;
        const key = pianoKeys[i];
        const x = key.x - this.window.left;
        if (key.black) {
          ctx.fillStyle = pressedBlack;
          ctx.fillRect((x - blackHalf) * unit, 0, 2 * blackHalf * unit, blackHeight);
        } else {
          const left = pianoKeys[i - 1]?.black ? blackHalf : 0;
          const right = pianoKeys[i + 1]?.black ? 1 - blackHalf : 0.88;
          ctx.fillStyle = pressedWhite;
          ctx.fillRect((x + left) * unit, 0, (right - left) * unit, blackHeight);
          ctx.fillRect(x * unit, blackHeight, 0.88 * unit, height - blackHeight);
        }
      }
    }
  }

  private sizePiano(width: number, height: number): void {
    this.background.width = width;
    this.background.height = height;
    const ctx = this.backgroundContext;
    const unit = width / this.window.whites;
    const blackHeight = height * blackHeightRatio;
    ctx.fillStyle = '#686277';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#eeeaf4';
    for (let i = this.window.first; i < this.window.end; i++) {
      const key = pianoKeys[i];
      const x = key.x - this.window.left;
      if (!key.black) ctx.fillRect(x * unit, 0, unit * 0.88, height);
    }
    ctx.fillStyle = '#191526';
    for (let i = this.window.first; i < this.window.end; i++) {
      const key = pianoKeys[i];
      const x = key.x - this.window.left;
      if (key.black) ctx.fillRect((x - blackHalf) * unit, 0, 2 * blackHalf * unit, blackHeight);
    }
  }

  apply(keys: KeyWords): void {
    const old = this.keys;
    if (keys[0] === old[0] && keys[1] === old[1] && keys[2] === old[2] && keys[3] === old[3]) return;
    this.keys = keys;
    if (this.split && keys.some((bits, word) => bits & ~old[word])) {
      this.setWindow(pianoWindow(keys, this.pointer?.key ?? undefined));
    }
    if (this.canvas.isConnected) this.drawPiano();
  }
}

class WaveformCanvas {
  readonly canvas = document.createElement('canvas');
  private readonly context = this.canvas.getContext('2d')!;
  private hasTrace = false;

  constructor(index: number) {
    this.canvas.className = 'channel-visualizer waveform';
    this.canvas.id = `waveform-${index}`;
    this.canvas.setAttribute('role', 'img');
  }

  clearWaveform(): void {
    if (!this.hasTrace) return;
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.hasTrace = false;
  }

  drawTrace(data: Float32Array, offset: number, count: number, span: number, voice: number, normalize: boolean): void {
    if (!count) return;
    const { width, height } = this.canvas;
    const dx = (width - 1) / Math.max(1, span - 1);
    const mid = height * 0.5;
    const extent = Math.max(0, mid - devicePixelRatio);
    let peak = 0;
    if (normalize) {
      for (let i = offset, end = offset + count; i < end; ++i) peak = Math.max(peak, Math.abs(data[i]));
    }
    // Ignore tiny residuals rather than amplifying them to full scale.
    const scale = peak > height * float32Epsilon ? extent / peak : extent;
    const ctx = this.context;
    const startY = mid - Math.max(-extent, Math.min(extent, data[offset] * scale));
    ctx.strokeStyle = voice === 0 ? '#fff' : voiceColors[(voice - 1) % voiceColors.length];
    ctx.lineWidth = devicePixelRatio;
    ctx.beginPath();
    ctx.moveTo(0, startY);
    if (count === 1) ctx.lineTo(devicePixelRatio, startY);
    for (let i = 1; i < count; ++i) {
      const sample = data[offset + i];
      ctx.lineTo(i * dx, mid - Math.max(-extent, Math.min(extent, sample * scale)));
    }
    ctx.stroke();
    this.hasTrace = true;
  }

  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0 || (width === this.canvas.width && height === this.canvas.height)) return;
    this.canvas.width = width;
    this.canvas.height = height;
    this.hasTrace = false;
  }
}

class ChannelRow {
  readonly node = document.createElement('li');
  readonly piano: PianoCanvas;
  readonly waveform: WaveformCanvas;
  hasVoices = false;
  slot = -1;
  idleBatch = 0;
  idlePosition = 0;
  private layout?: VisualizerLayout;
  private readonly pick: HTMLButtonElement;
  private readonly voices = span('channel-extra');
  private readonly voiceText = textIn(this.voices);
  private readonly fields: { name: string; node: HTMLElement; text: Text }[] = [];
  private objectId = 0;
  private busy = false;
  private enabled = true;

  constructor(readonly index: number, private readonly actions: Actions, private readonly editor: SlotEditor) {
    const label = String(index).padStart(2, '0');
    this.node.id = `channel-${index}`;
    this.node.className = 'channel-line';
    this.piano = new PianoCanvas(index, note => actions.piano(index, note));
    this.waveform = new WaveformCanvas(index);
    this.pick = button(label, 'channel-pick channel-number', () => actions.channel('mute', index));
    secondaryAction(this.pick, () => actions.channel('solo', index));
    this.pick.setAttribute('aria-label', `Mute channel ${index}`);
    this.pick.title = `Channel ${index} · click to mute · right-click, hold, or Shift+Enter to solo`;
    pressed(this.pick, false);
    this.piano.canvas.addEventListener('contextmenu', event => {
      if (!this.busy && event.pointerType !== 'touch' && actions.inspect(index, this.objectId)) {
        event.preventDefault();
      }
    });
    this.node.append(this.pick, this.voices);
  }

  setVisualizer(layout: VisualizerLayout, mode: WaveformMode | undefined): void {
    if (mode) this.waveform.canvas.setAttribute('aria-label', `Channel ${this.index} ${mode} waveform`);
    if (layout === this.layout) return;
    this.layout = layout;
    const split = layout === 'split';
    if (split || layout === 'piano') this.voices.before(this.piano.canvas);
    else {
      this.piano.release();
      this.piano.canvas.remove();
    }
    this.piano.setSplit(split);
    if (mode) this.voices.before(this.waveform.canvas);
    else this.waveform.canvas.remove();
  }

  setFields(names: readonly string[]): void {
    let first = 0;
    while (first < names.length && this.fields[first]?.name === names[first]) first++;
    while (this.fields.length > first) {
      const { node } = this.fields.pop()!;
      this.editor.dismiss(node);
      node.remove();
    }
    for (let i = first; i < names.length; i++) {
      const name = names[i];
      const node = span('channel-extra slot-label');
      const hit = span('slot-value');
      const text = textIn(hit);
      node.append(hit);
      this.editor.bind(node, text, `Channel ${this.index} ${name}`, action =>
        this.actions.slot(this.index, this.objectId, name, action));
      this.node.append(node);
      this.fields.push({ name, node, text });
    }
  }

  apply(state: ChannelState, sole: boolean): void {
    if (this.objectId !== state.objectId) {
      this.editor.dismiss(this.node);
      this.objectId = state.objectId;
    }
    if (this.enabled !== state.enabled) {
      this.enabled = state.enabled;
      this.node.classList.toggle('is-muted', !state.enabled);
    }
    pressed(this.pick, !state.enabled);
    this.node.classList.toggle('is-solo', state.enabled && sole);
    this.piano.apply(state.keys);
    this.hasVoices = state.voiceCount > 0;
    showText(this.voiceText, String(state.voiceCount));
    for (let i = 0; i < this.fields.length; i++) {
      const { node, text } = this.fields[i];
      const value = state.fields[i];
      if (value == null) this.editor.dismiss(node);
      showText(text, value == null ? '' : String(value));
      const tabIndex = value == null || this.busy ? -1 : 0;
      if (node.tabIndex !== tabIndex) node.tabIndex = tabIndex;
    }
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    disabled(this.pick, busy);
    this.piano.busy = busy;
    for (const { node, text } of this.fields) node.tabIndex = !busy && text.data ? 0 : -1;
  }
}

const eventHeight = 22;

function eventColumns(rows: TrackState['rows']) {
  const widths = new Map<number, number>();
  for (const row of rows) {
    if (typeof row === 'string') continue;
    const line = new Map<number, number>();
    for (const [column, text] of row) {
      line.set(column, (line.get(column) ?? -2) + text.trimEnd().length + 2);
    }
    for (const [column, width] of line) widths.set(column, Math.max(width, widths.get(column) ?? 0));
  }
  const keys = [...widths.keys()].sort((a, b) => a - b);
  return {
    indices: new Map(keys.map((key, index) => [key, index + 1])),
    template: keys.map(key => `${widths.get(key)! + 1}ch`).join(' '),
    width: keys.reduce((sum, key) => sum + widths.get(key)! + 1, 0),
  };
}

class TrackRow {
  readonly node = document.createElement('article');
  private readonly count = document.createElement('p');
  private readonly countText = textIn(this.count);
  private readonly events = document.createElement('div');
  private readonly extent = document.createElement('div');
  private readonly window = document.createElement('div');
  private readonly dividers = span('event-dividers');
  private readonly fill = span('event-fill');
  private readonly visible: { node: HTMLButtonElement; content: HTMLSpanElement; row?: TrackState['rows'][number] }[] = [];
  private readonly closeButton: HTMLButtonElement;
  private readonly stepButtons: HTMLButtonElement[];
  private readonly resize: ResizeObserver;
  private catalog: TrackState['rows'] = [];
  private columns = new Map<number, number>();
  private gridCapacity?: number;
  private position = -1;
  private serial = -1;
  private readonly jump: Actions['jump'];
  private busy = false;

  constructor(readonly index: number, actions: Actions) {
    this.jump = actions.jump;
    this.node.id = `track-${index}`;
    this.node.className = 'track-card';
    const header = document.createElement('header');
    header.className = 'track-heading';
    this.closeButton = button('×', 'track-close', () => actions.close(index));
    this.closeButton.setAttribute('aria-label', `Close Track ${index}`);
    this.closeButton.title = 'Close track';
    const title = document.createElement('h3');
    title.textContent = `Track ${index}`;
    this.stepButtons = ([-1, 1] as const).map(delta => {
      const label = delta < 0 ? 'Previous event' : 'Next event';
      const arrow = button(delta < 0 ? '‹' : '›', 'track-arrow', () => actions.step(index, delta, true));
      arrow.setAttribute('aria-label', `${label}, Track ${index}`);
      arrow.title = `${label} · right-click, hold, or Shift+Enter to step without emitting`;
      secondaryAction(arrow, () => actions.step(index, delta, false));
      return arrow;
    });
    header.append(this.closeButton, title, ...this.stepButtons);
    this.count.className = 'track-count';
    this.events.className = 'events';
    this.events.style.setProperty('--event-height', `${eventHeight}px`);
    this.events.tabIndex = 0;
    this.events.setAttribute('role', 'region');
    this.events.setAttribute('aria-label', `Track ${index} events`);
    this.extent.className = 'event-extent';
    this.window.className = 'event-window';
    this.dividers.setAttribute('aria-hidden', 'true');
    this.window.append(this.dividers);
    this.fill.setAttribute('aria-hidden', 'true');
    this.extent.append(this.window);
    this.events.append(this.extent);
    this.node.append(header, this.count, this.events);
    this.events.addEventListener('scroll', () => this.renderWindow(), { passive: true });
    this.resize = new ResizeObserver(() => this.layout());
    this.resize.observe(this.events);
    this.setBusy(false);
  }

  apply(state: TrackState): void {
    const catalogChanged = this.catalog !== state.rows;
    const moved = catalogChanged || this.position !== state.position || this.serial !== state.eventSerial;
    this.position = state.position;
    this.serial = state.eventSerial;
    if (catalogChanged) {
      this.catalog = state.rows;
      const { indices, template, width } = eventColumns(this.catalog);
      this.columns = indices;
      this.dividers.replaceChildren(...Array.from({ length: Math.max(0, indices.size - 1) },
        () => document.createElement('span')));
      this.extent.style.setProperty('--event-columns', template);
      this.extent.style.setProperty('--event-width', `${width}ch`);
      for (const item of this.visible) item.row = undefined;
      this.node.classList.toggle('is-wide', state.arrayEvents);
      this.events.classList.toggle('has-event-columns', indices.size > 0);
      this.layout(true);
      this.setBusy(this.busy);
    } else if (moved) {
      this.renderWindow(true);
    }
    showText(this.countText, `${state.position}/${state.total}`);
    const scale = `scaleX(${state.remaining})`;
    if (this.fill.style.transform !== scale) this.fill.style.transform = scale;
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    disabled(this.closeButton, busy);
    for (const arrow of this.stepButtons) disabled(arrow, busy || !this.catalog.length);
    for (const { node } of this.visible) disabled(node, busy);
  }

  dispose(): void {
    this.resize.disconnect();
  }

  layout(followPosition = false): void {
    const wasGrid = this.gridCapacity !== undefined;
    const style = getComputedStyle(this.events);
    this.gridCapacity = style.overflowY === 'clip' ? Math.floor(parseFloat(style.blockSize) / eventHeight) : undefined;
    // In list mode, leave enough tail space to scroll the last event to the top.
    this.extent.style.height = this.gridCapacity === undefined && this.catalog.length
      ? `${(this.catalog.length - 1) * eventHeight + Math.max(eventHeight, this.events.clientHeight)}px` : '';
    this.renderWindow(followPosition || wasGrid);
  }

  private renderWindow(followPosition = false): void {
    const isGrid = this.gridCapacity !== undefined;
    let first: number;
    if (isGrid || followPosition) {
      first = Math.min(Math.max(this.position, 0), Math.max(0, this.catalog.length - 1));
      if (!isGrid) this.events.scrollTop = first * eventHeight;
    } else {
      first = Math.floor(this.events.scrollTop / eventHeight);
    }
    const capacity = this.gridCapacity ?? Math.ceil(this.events.clientHeight / eventHeight) + 1;
    const count = Math.max(0, Math.min(this.catalog.length - first, capacity));
    this.window.style.transform = isGrid ? '' : `translateY(${first * eventHeight}px)`;
    while (this.visible.length > count) this.visible.pop()!.node.remove();
    while (this.visible.length < count) {
      const node = button('', 'event', () => this.jump(this.index, Number(node.dataset.position), true));
      node.title = 'Jump and emit · right-click, hold, or Shift+Enter to jump without emitting';
      secondaryAction(node, () => this.jump(this.index, Number(node.dataset.position), false));
      disabled(node, this.busy);
      const content = span('event-content');
      node.replaceChildren(content);
      this.visible.push({ node, content });
      this.window.append(node);
    }
    this.fill.remove();
    for (let i = 0; i < count; i++) {
      const item = this.visible[i];
      const { node, content } = item;
      const index = first + i;
      node.dataset.position = String(index);
      const current = index === this.position;
      node.classList.toggle('current', current);
      if (current) node.prepend(this.fill);
      const row = this.catalog[index];
      if (item.row === row) continue;
      item.row = row;
      content.classList.toggle('event-columns', typeof row !== 'string');
      if (typeof row === 'string') {
        content.textContent = row;
      } else {
        content.replaceChildren();
        const cells = new Map<number, HTMLSpanElement>();
        for (const [column, text] of row) {
          const cell = cells.get(column);
          const label = text.trimEnd();
          if (cell) {
            cell.append('  ', label);
          } else {
            const next = span('event-cell', label);
            next.style.gridColumn = String(this.columns.get(column));
            next.style.gridRow = '1';
            cells.set(column, next);
            content.append(next);
          }
        }
      }
    }
  };
}

type Row = { index: number; node: HTMLElement };

function sameOrder(rows: readonly Row[], states: readonly { index: number }[]): boolean {
  if (rows.length !== states.length) return false;
  for (let i = 0; i < rows.length; i++) if (rows[i].index !== states[i].index) return false;
  return true;
}

function reconcile<T extends Row>(root: HTMLElement, rows: readonly T[], states: readonly { index: number }[],
                                  create: (index: number) => T, remove?: (row: T) => void): T[] {
  const old = new Map(rows.map((row) => [row.index, row]));
  let cursor = root.firstElementChild;
  const result = states.map(({ index }) => {
    const row = old.get(index) ?? create(index);
    old.delete(index);
    if (row.node === cursor) cursor = cursor.nextElementSibling;
    else root.insertBefore(row.node, cursor);
    return row;
  });
  for (const row of old.values()) {
    remove?.(row);
    row.node.remove();
  }
  return result;
}

type VisualizerLayout = 'piano' | 'waveform' | 'split' | 'off';

export class Panels {
  private readonly channelList = element('channels');
  private readonly channelFields = element('channel-fields');
  private readonly pianoHeader = span('channel-extra visualizer-header', 'Piano');
  private readonly waveformHeader = span('channel-extra visualizer-header', 'Oscilloscope');
  private readonly channelsEmpty = element('channels-empty');
  private readonly channelFilter = element<HTMLButtonElement>('channel-filter');
  private readonly channelSort = element<HTMLButtonElement>('channel-sort');
  private readonly channelGrid = element<HTMLButtonElement>('channel-grid');
  private readonly channelPanel = this.channelGrid.closest('.panel')!;
  private readonly channelGridResize = new ResizeObserver(() => this.updateChannelGrid());
  private readonly trackList = element('tracks');
  private readonly tracksEmpty = element('tracks-empty');
  private readonly trackScroll = element('track-scroll');
  private readonly channelScroll = this.channelList.parentElement!;
  private readonly bpm = element('bpm').firstChild as Text;
  private readonly liveVoices = element('live-voices').firstChild as Text;
  private readonly maxPolyphony = element('max-polyphony').firstChild as Text;
  private readonly visualizers = new WeakMap<Element, PianoCanvas | WaveformCanvas>();
  private readonly slotEditor: SlotEditor;
  private readonly resize: ResizeObserver;
  private channels: ChannelRow[] = [];
  private readonly channelSlots: ChannelRow[] = [];
  private tracks: TrackRow[] = [];
  private fields: readonly string[] = [];
  private waveformWidth = 0;
  private layout: VisualizerLayout = 'piano';
  private waveform?: WaveformMode;
  private waveformFrame?: WaveformFrame;
  private readonly traceOffsets: number[] = [];
  private busy = false;
  private filterLive = false;
  private sortLive = false;
  private idleBatch = 0;
  private channelLayoutDirty = true;
  private visibleChannels = 0;
  private manualChannelGrid = false;
  private autoChannelGrid = false;

  constructor(private readonly actions: Actions) {
    this.slotEditor = new SlotEditor(actions.unwatchSlot);
    this.slotEditor.bind(this.maxPolyphony.parentElement!, this.maxPolyphony, 'Maximum polyphony',
      action => actions.slot(-1, 0, 'max-polyphony', action));
    this.channelGrid.addEventListener('click', () => {
      this.manualChannelGrid = !this.channelPanel.classList.contains('is-grid');
      this.setAutoChannelGrid(false);
    });
    secondaryAction(this.channelGrid, () => this.setAutoChannelGrid(!this.autoChannelGrid));
    const trackGrid = element<HTMLButtonElement>('track-grid');
    const trackPanel = trackGrid.closest('.panel')!;
    trackGrid.addEventListener('click', () => {
      pressed(trackGrid, trackPanel.classList.toggle('is-grid'));
      for (const track of this.tracks) track.layout();
    });
    this.channelFilter.addEventListener('click', () => {
      this.filterLive = !this.filterLive;
      pressed(this.channelFilter, this.filterLive);
      this.updateChannelVisibility();
    });
    this.channelSort.addEventListener('click', () => {
      this.sortLive = !this.sortLive;
      pressed(this.channelSort, this.sortLive);
      this.updateChannelVisibility();
    });
    this.resize = new ResizeObserver((entries) => {
      let waveformResized = false;
      let waveformWidth = 0;
      for (const entry of entries) {
        const canvas = this.visualizers.get(entry.target);
        if (!canvas) continue;
        const device = entry.devicePixelContentBoxSize?.[0];
        const width = Math.max(device?.inlineSize ?? 0, Math.round(entry.contentRect.width * devicePixelRatio));
        const height = Math.max(device?.blockSize ?? 0, Math.round(entry.contentRect.height * devicePixelRatio));
        canvas.resize(width, height);
        if (canvas instanceof WaveformCanvas && width > 0 && height > 0) {
          waveformResized = true;
          waveformWidth = Math.max(waveformWidth, width);
        }
      }
      if (waveformWidth && waveformWidth !== this.waveformWidth) this.actions.waveformWidth(this.waveformWidth = waveformWidth);
      if (waveformResized && this.waveformFrame) this.drawWaveforms(this.waveformFrame);
    });
  }

  private setAutoChannelGrid(auto: boolean): void {
    if (auto !== this.autoChannelGrid) {
      this.autoChannelGrid = auto;
      this.channelGrid.toggleAttribute('data-auto', auto);
      this.channelGrid.setAttribute('aria-label', auto ? 'Channel grid (automatic)' : 'Channel grid');
      // The scrollport's outer size is independent of its scrollbars and of the chosen layout.
      if (auto) this.channelGridResize.observe(this.channelScroll, { box: 'border-box' });
      else this.channelGridResize.disconnect();
    }
    this.updateChannelGrid();
  }

  private updateChannelGrid(): void {
    const { channelScroll: scroll, channelPanel: panel, channelGrid: button } = this;
    let grid = !this.autoChannelGrid && this.manualChannelGrid;
    if (this.autoChannelGrid && this.visibleChannels && button.offsetWidth) {
      // Measure the list, not the grid: a grid that fits must not switch itself back to a list that overflows.
      const wasGrid = panel.classList.contains('is-grid');
      const top = wasGrid ? scroll.scrollTop : 0;
      panel.classList.remove('is-grid');
      grid = scroll.scrollHeight > scroll.clientHeight || scroll.scrollWidth > scroll.clientWidth;
      panel.classList.toggle('is-grid', grid);
      if (grid && wasGrid && scroll.scrollTop !== top) scroll.scrollTop = top;
    } else panel.classList.toggle('is-grid', grid);
    pressed(button, grid);
  }

  setVisualizer(piano: boolean, mode: WaveformMode | undefined): void {
    this.slotEditor.dismiss();
    if (mode !== this.waveform) this.clearWaveforms();
    const layout = piano ? (mode ? 'split' : 'piano') : (mode ? 'waveform' : 'off');
    const layoutChanged = this.layout !== layout;
    this.layout = layout;
    this.channelScroll.classList.toggle('show-slots', layout === 'off');
    this.channelScroll.classList.toggle('split-visualizers', layout === 'split');
    this.waveform = mode;
    this.pianoHeader.hidden = !piano;
    this.waveformHeader.hidden = !mode;
    for (const row of this.channels) row.setVisualizer(layout, mode);
    if (layoutChanged && this.autoChannelGrid) this.updateChannelGrid();
  }

  clearWaveforms(): void {
    this.waveformFrame = undefined;
    if (this.waveform) for (const row of this.channels) row.waveform.clearWaveform();
  }

  private drawWaveforms(frame: WaveformFrame): void {
    if (frame.mode !== this.waveform) return;
    this.clearWaveforms();
    this.waveformFrame = frame;
    const data = frame.traces;
    const source = frame.mode === 'source' || frame.mode === 'intrinsic';
    const offsets = this.traceOffsets;
    let traces = 0;
    for (let offset = 0; offset < data.length; offset += 3 + data[offset + 2]) offsets[traces++] = offset;
    // Records arrive in ascending channel and voice order. Paint voice 0 last.
    let row = this.channels.length - 1;
    while (traces > 0) {
      const offset = offsets[--traces];
      const channel = data[offset];
      const voice = data[offset + 1];
      const count = data[offset + 2];
      while (row >= 0 && this.channels[row].index > channel) row--;
      if (this.channels[row]?.index === channel && (!this.filterLive || this.channels[row].hasVoices)) {
        this.channels[row].waveform.drawTrace(data, offset + 3, count, source ? frame.width : count, voice, !source);
      }
    }
  }

  private clearChannelSlots(): void {
    for (const row of this.channelSlots) {
      row.slot = -1;
      row.node.remove();
    }
    this.channelSlots.length = 0;
  }

  private updateChannelSlots(): void {
    const slots = this.channelSlots;
    while (slots.length && !slots[slots.length - 1].hasVoices) {
      const idle = slots.pop()!;
      idle.slot = -1;
      if (!this.visualizers.has(idle.piano.canvas)) idle.node.remove();
    }
    for (const row of this.channels) {
      if (!row.hasVoices || row.slot >= 0) continue;
      let free = slots.length;
      for (let i = 0; i < slots.length; i++) {
        if (!slots[i].hasVoices && (free === slots.length || slots[i].idleBatch < slots[free].idleBatch)) free = i;
      }
      if (free < slots.length) {
        const idle = slots[free];
        idle.slot = -1;
        if (!this.visualizers.has(idle.piano.canvas)) idle.node.remove();
      }
      row.slot = free;
      slots[free] = row;
    }
  }

  private updateChannelVisibility(fieldsChanged = false): void {
    const slots = this.channelSlots;
    for (const row of slots) if (!this.visualizers.has(row.piano.canvas)) row.node.hidden = !this.sortLive;
    for (const row of this.channels) {
      row.node.hidden = this.filterLive && (this.sortLive ? row.slot < 0 : !row.hasVoices);
      if (row.node.hidden) this.slotEditor.dismiss(row.node);
    }
    let visible: readonly ChannelRow[] = this.channels;
    if (this.sortLive) {
      if (this.filterLive) visible = slots;
      else {
        // Keep the live prefix anchored; only the inactive suffix changes order.
        const suffix = this.channels.filter(row => row.slot < 0);
        suffix.sort((a, b) => b.idleBatch - a.idleBatch || a.idlePosition - b.idlePosition);
        visible = slots.concat(suffix);
      }
    }
    let cursor = this.channelList.firstElementChild;
    let count = 0;
    for (const { node } of visible) {
      if (!node.hidden) count++;
      while (cursor && cursor !== node && cursor.hasAttribute('hidden')) cursor = cursor.nextElementSibling;
      if (node === cursor) cursor = cursor.nextElementSibling;
      else {
        this.slotEditor.dismiss(node);
        this.channelList.insertBefore(node, cursor);
      }
    }
    const hasVisible = count > 0;
    if (this.channelsEmpty.hidden !== hasVisible) this.channelsEmpty.hidden = hasVisible;
    if (this.channelFields.hidden === hasVisible) this.channelFields.hidden = !hasVisible;
    if (!hasVisible) {
      const message = this.channels.length ? 'No channels with live voices' : 'No channels';
      if (this.channelsEmpty.textContent !== message) this.channelsEmpty.textContent = message;
    }
    const countChanged = count !== this.visibleChannels;
    this.visibleChannels = count;
    if (this.autoChannelGrid && (countChanged || fieldsChanged)) this.updateChannelGrid();
  }

  apply(snapshot: Snapshot, speedMilli: number): void {
    showText(this.bpm, String(Math.round(snapshot.bpm * speedMilli / 1000)));
    showText(this.liveVoices, String(snapshot.liveVoices));
    showText(this.maxPolyphony, snapshot.maxPolyphony ? String(snapshot.maxPolyphony) : '∞');

    const fieldsChanged = !this.channelFields.firstChild || this.fields.length !== snapshot.channelFields.length ||
      this.fields.some((field, i) => field !== snapshot.channelFields[i]);
    if (fieldsChanged) {
      this.fields = snapshot.channelFields;
      this.channelScroll.style.setProperty('--field-columns', this.fields.map(field => `max(4rem, ${field.length + 1}ch)`).join(' '));
      this.waveformHeader.hidden = !this.waveform;
      this.channelFields.replaceChildren(span('channel-extra', 'Chn.'), this.pianoHeader, this.waveformHeader,
        span('channel-extra', 'Voices'), ...this.fields.map(field => span('channel-extra', field.charAt(0).toUpperCase() + field.slice(1))));
      for (const row of this.channels) row.setFields(this.fields);
    }
    let changed = this.channelLayoutDirty;
    const batch = this.idleBatch + 1;
    if (!sameOrder(this.channels, snapshot.channels)) {
      changed = true;
      const old = new Map(this.channelSlots.map(row => [row.index, row]));
      for (const row of this.channels) old.set(row.index, row);
      this.channels = snapshot.channels.map(({ index }) => {
        const existing = old.get(index);
        old.delete(index);
        if (existing && this.visualizers.has(existing.piano.canvas)) return existing;
        const row = existing ?? new ChannelRow(index, this.actions, this.slotEditor);
        row.setFields(this.fields);
        row.setBusy(this.busy);
        row.setVisualizer(this.layout, this.waveform);
        for (const canvas of [row.piano, row.waveform]) {
          this.visualizers.set(canvas.canvas, canvas);
          this.resize.observe(canvas.canvas, { box: 'device-pixel-content-box' });
        }
        return row;
      });
      for (const row of old.values()) {
        if (!this.visualizers.delete(row.piano.canvas)) continue;
        this.visualizers.delete(row.waveform.canvas);
        row.piano.release();
        if (row.hasVoices) {
          row.idleBatch = batch;
          row.idlePosition = row.slot;
        }
        row.apply({ index: row.index, objectId: 0, enabled: false, voiceCount: 0, keys: [0, 0, 0, 0], fields: [] }, false);
        row.waveform.clearWaveform();
        row.setBusy(true);
        for (const canvas of [row.piano.canvas, row.waveform.canvas]) this.resize.unobserve(canvas);
        if (row.slot < 0) row.node.remove();
      }
    }
    let enabled = 0;
    for (const channel of snapshot.channels) if (channel.enabled && ++enabled === 2) break;
    for (let i = 0; i < this.channels.length; i++) {
      const row = this.channels[i];
      const channel = snapshot.channels[i];
      const live = channel.voiceCount > 0;
      if (live !== row.hasVoices) {
        changed = true;
        row.idleBatch = live ? 0 : batch;
        row.idlePosition = live ? 0 : row.slot;
      }
      row.apply(channel, enabled === 1);
    }
    if (changed) {
      this.idleBatch = batch;
      this.channelLayoutDirty = false;
      this.updateChannelSlots();
      this.updateChannelVisibility(fieldsChanged);
    } else if (fieldsChanged && this.autoChannelGrid) this.updateChannelGrid();
    if (snapshot.watchedSlot) this.slotEditor.refresh(snapshot.watchedSlot);
    if (snapshot.waveform) this.drawWaveforms(snapshot.waveform);

    if (!sameOrder(this.tracks, snapshot.tracks)) {
      this.tracks = reconcile(this.trackList, this.tracks, snapshot.tracks, (index) => {
        const row = new TrackRow(index, this.actions);
        row.setBusy(this.busy);
        return row;
      }, (row) => row.dispose());
      this.trackList.style.setProperty('--track-count', String(this.tracks.length));
      this.tracksEmpty.hidden = this.tracks.length !== 0;
    }
    for (let i = 0; i < this.tracks.length; i++) this.tracks[i].apply(snapshot.tracks[i]);
  }

  clear(): void {
    this.resetScroll();
    this.releasePianos();
    this.resize.disconnect();
    for (const row of this.tracks) row.dispose();
    this.channels = [];
    this.tracks = [];
    this.fields = [];
    this.waveformWidth = 0;
    this.waveformFrame = undefined;
    this.channelList.replaceChildren();
    this.trackList.replaceChildren();
    this.channelFields.replaceChildren();
    this.channelScroll.style.removeProperty('--field-columns');
    this.updateChannelVisibility();
    this.tracksEmpty.hidden = false;
    showText(this.bpm, '–');
    showText(this.liveVoices, '0');
  }

  releasePianos(): void {
    for (const row of this.channels) row.piano.release();
  }

  resetScroll(): void {
    this.slotEditor.dismiss();
    this.clearChannelSlots();
    this.idleBatch = 0;
    this.channelLayoutDirty = true;
    for (const row of this.channels) {
      row.hasVoices = false;
      row.idleBatch = row.idlePosition = 0;
    }
    this.channelScroll.scrollTo(0, 0);
    this.trackScroll.scrollTo(0, 0);
  }

  resolveSlot(requestId: number, result: SlotResult): void {
    this.slotEditor.resolve(requestId, result);
  }

  setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    if (busy) this.slotEditor.dismiss();
    for (const row of this.channels) row.setBusy(busy);
    for (const row of this.tracks) row.setBusy(busy);
  }
}
