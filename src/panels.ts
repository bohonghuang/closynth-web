import { element } from './dom.ts';
import { blackHalf, blackHeightRatio, pianoKey, pianoKeys, pianoVelocity, tracePiano, whites, type PianoPoint } from './piano-keys.ts';
import type { ChannelAction, ChannelState, KeyWords, PianoNote, Snapshot, TrackState } from './protocol.ts';
import { secondaryAction } from './secondary-action.ts';

type Actions = {
  channel(action: ChannelAction, index: number): void;
  step(index: number, delta: -1 | 1, emit: boolean): void;
  jump(index: number, position: number, emit: boolean): void;
  piano(index: number, notes: PianoNote[]): void;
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

class Piano {
  readonly canvas = document.createElement('canvas');
  private readonly context = this.canvas.getContext('2d')!;
  private readonly background = new OffscreenCanvas(1, 1);
  private readonly backgroundContext = this.background.getContext('2d')!;
  private keys: KeyWords = [0, 0, 0, 0];
  busy = false;
  private pointer?: { id: number; point: PianoPoint; key: number | null };

  constructor(index: number, private readonly notes: (notes: PianoNote[]) => void) {
    this.canvas.className = 'piano';
    this.canvas.id = `piano-${index}`;
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', `Channel ${index} keyboard`);
    this.canvas.addEventListener('pointerdown', event => {
      if (event.button !== 0 || this.busy || this.pointer) return;
      const rect = this.canvas.getBoundingClientRect();
      const point = { x: (event.clientX - rect.left) * whites / rect.width, y: (event.clientY - rect.top) / rect.height };
      const key = pianoKey(point.x, point.y);
      if (key === null) return;
      event.preventDefault();
      this.canvas.setPointerCapture(event.pointerId);
      this.pointer = { id: event.pointerId, point, key };
      this.notes([{ key, velocity: pianoVelocity(key, point.y) }]);
    });
    this.canvas.addEventListener('pointermove', event => this.move(event));
    this.canvas.addEventListener('pointerup', event => {
      if (this.pointer?.id !== event.pointerId) return;
      this.move(event, true);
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
    if (pointer.key !== null) this.notes([null]);
  }

  private move(event: PointerEvent, end = false): void {
    const pointer = this.pointer;
    if (!pointer || pointer.id !== event.pointerId) return;
    const { left, top, width, height } = this.canvas.getBoundingClientRect();
    const notes: PianoNote[] = [];
    const visit = (key: number | null, y: number) => {
      if (pointer.key === key) return;
      pointer.key = key;
      notes.push(key === null ? null : { key, velocity: pianoVelocity(key, y) });
    };
    for (const sample of event.getCoalescedEvents?.() ?? []) this.traceSample(pointer, sample, left, top, width, height, visit);
    this.traceSample(pointer, event, left, top, width, height, visit);
    if (end) visit(null, 0);
    if (notes.length) this.notes(notes);
  }

  private traceSample(pointer: NonNullable<Piano['pointer']>, event: PointerEvent, left: number, top: number,
                      width: number, height: number, visit: (key: number | null, y: number) => void): void {
    const point = { x: (event.clientX - left) * whites / width, y: (event.clientY - top) / height };
    tracePiano(pointer.point, point, visit);
    pointer.point = point;
  }

  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0 || (width === this.background.width && height === this.background.height)) return;
    this.canvas.width = this.background.width = width;
    this.canvas.height = this.background.height = height;
    const ctx = this.backgroundContext;
    const unit = width / whites;
    const blackHeight = height * blackHeightRatio;
    ctx.fillStyle = '#686277';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#eeeaf4';
    for (const key of pianoKeys) {
      if (!key.black) ctx.fillRect(key.x * unit, 0, unit * 0.88, height);
    }
    ctx.fillStyle = '#191526';
    for (const key of pianoKeys) {
      if (key.black) ctx.fillRect((key.x - blackHalf) * unit, 0, 2 * blackHalf * unit, blackHeight);
    }
    this.draw();
  }

  apply(keys: KeyWords): void {
    const old = this.keys;
    if (keys[0] === old[0] && keys[1] === old[1] && keys[2] === old[2] && keys[3] === old[3]) return;
    this.keys = keys;
    this.draw();
  }

  private draw(): void {
    const { width, height } = this.background;
    if (width === 1 && height === 1) return; // Not yet measured.
    const ctx = this.context;
    const unit = width / whites;
    const blackHeight = height * blackHeightRatio;
    ctx.drawImage(this.background, 0, 0);
    for (let word = 0; word < 4; word++) {
      for (let bits = this.keys[word]; bits !== 0; bits &= bits - 1) {
        const i = word * 32 + 31 - Math.clz32(bits & -bits);
        const key = pianoKeys[i];
        if (key.black) {
          ctx.fillStyle = '#ef45df';
          ctx.fillRect((key.x - blackHalf) * unit, 0, 2 * blackHalf * unit, blackHeight);
        } else {
          const left = pianoKeys[i - 1]?.black ? blackHalf : 0;
          const right = pianoKeys[i + 1]?.black ? 1 - blackHalf : 0.88;
          ctx.fillStyle = '#50dd8a';
          ctx.fillRect((key.x + left) * unit, 0, (right - left) * unit, blackHeight);
          ctx.fillRect(key.x * unit, blackHeight, 0.88 * unit, height - blackHeight);
        }
      }
    }
  }
}

class ChannelRow {
  readonly node = document.createElement('li');
  readonly piano: Piano;
  private readonly pick: HTMLButtonElement;
  private readonly voices = span('channel-extra');
  private readonly voiceText = textIn(this.voices);
  private readonly fields: Text[] = [];
  private enabled = true;

  constructor(readonly index: number, actions: Actions) {
    const label = String(index).padStart(2, '0');
    this.node.id = `channel-${index}`;
    this.node.className = 'channel-line';
    this.piano = new Piano(index, notes => actions.piano(index, notes));
    this.pick = button(label, 'channel-pick channel-number', () => actions.channel('mute', index));
    secondaryAction(this.pick, () => actions.channel('solo', index));
    this.pick.setAttribute('aria-label', `Mute channel ${index}`);
    this.pick.title = `Channel ${index} · click to mute · right-click, hold, or Shift+Enter to solo`;
    pressed(this.pick, false);
    this.node.append(this.pick, this.piano.canvas, this.voices);
  }

  setFields(count: number): void {
    while (this.fields.length > count) this.fields.pop()!.parentElement!.remove();
    while (this.fields.length < count) {
      const field = span('channel-extra');
      this.node.append(field);
      this.fields.push(textIn(field));
    }
  }

  apply(state: ChannelState, sole: boolean): void {
    if (this.enabled !== state.enabled) {
      this.enabled = state.enabled;
      this.node.classList.toggle('is-muted', !state.enabled);
    }
    pressed(this.pick, !state.enabled);
    this.node.classList.toggle('is-solo', state.enabled && sole);
    this.piano.apply(state.keys);
    showText(this.voiceText, String(state.voiceCount));
    for (let i = 0; i < this.fields.length; i++) {
      const value = state.fields[i];
      showText(this.fields[i], value == null ? '' : String(typeof value === 'number' ? Math.round(value * 1000) / 1000 : value));
    }
  }

  setBusy(busy: boolean): void {
    disabled(this.pick, busy);
    this.piano.busy = busy;
  }
}

const eventHeight = 22;

class TrackRow {
  readonly node = document.createElement('article');
  private readonly count = document.createElement('p');
  private readonly countText = textIn(this.count);
  private readonly events = document.createElement('div');
  private readonly extent = document.createElement('div');
  private readonly window = document.createElement('div');
  private readonly fill = span('event-fill');
  private readonly visible: { node: HTMLButtonElement; label: Text }[] = [];
  private readonly stepButtons: HTMLButtonElement[];
  private readonly resize: ResizeObserver;
  private catalog: string[] = [];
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
    header.append(title, ...this.stepButtons);
    this.count.className = 'track-count';
    this.events.className = 'events';
    this.events.style.setProperty('--event-height', `${eventHeight}px`);
    this.events.tabIndex = 0;
    this.events.setAttribute('role', 'region');
    this.events.setAttribute('aria-label', `Track ${index} events`);
    this.extent.className = 'event-extent';
    this.window.className = 'event-window';
    this.fill.setAttribute('aria-hidden', 'true');
    this.extent.append(this.window);
    this.events.append(this.extent);
    this.node.append(header, this.count, this.events);
    this.events.addEventListener('scroll', this.renderWindow, { passive: true });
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
      this.layout();
      this.setBusy(this.busy);
    }
    if (moved) {
      this.events.scrollTop = Math.min(Math.max(this.position, 0), Math.max(0, state.total - 1)) * eventHeight;
      this.renderWindow();
    }
    showText(this.countText, `${state.position}/${state.total}`);
    const scale = `scaleX(${state.remaining})`;
    if (this.fill.style.transform !== scale) this.fill.style.transform = scale;
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    for (const arrow of this.stepButtons) disabled(arrow, busy || !this.catalog.length);
    for (const { node } of this.visible) disabled(node, busy);
  }

  dispose(): void {
    this.resize.disconnect();
  }

  private layout(): void {
    // Leave enough tail space for even the last event to align with the top.
    this.extent.style.height = this.catalog.length
      ? `${(this.catalog.length - 1) * eventHeight + Math.max(eventHeight, this.events.clientHeight)}px` : '';
    this.renderWindow();
  }

  private readonly renderWindow = () => {
    const first = Math.floor(this.events.scrollTop / eventHeight);
    const count = Math.max(0, Math.min(this.catalog.length - first, Math.ceil(this.events.clientHeight / eventHeight) + 1));
    this.window.style.transform = `translateY(${first * eventHeight}px)`;
    while (this.visible.length > count) this.visible.pop()!.node.remove();
    while (this.visible.length < count) {
      const node = button('', 'event', () => this.jump(this.index, Number(node.dataset.position), true));
      node.title = 'Jump and emit · right-click, hold, or Shift+Enter to jump without emitting';
      secondaryAction(node, () => this.jump(this.index, Number(node.dataset.position), false));
      disabled(node, this.busy);
      this.visible.push({ node, label: textIn(node) });
      this.window.append(node);
    }
    this.fill.remove();
    for (let i = 0; i < count; i++) {
      const { node, label } = this.visible[i];
      const index = first + i;
      node.dataset.position = String(index);
      const current = index === this.position;
      node.classList.toggle('current', current);
      if (current) node.prepend(this.fill);
      showText(label, this.catalog[index]);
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

export class Panels {
  private readonly channelList = element('channels');
  private readonly channelFields = element('channel-fields');
  private readonly channelsEmpty = element('channels-empty');
  private readonly trackList = element('tracks');
  private readonly tracksEmpty = element('tracks-empty');
  private readonly trackScroll = element('track-scroll');
  private readonly channelScroll = this.channelList.parentElement!;
  private readonly bpm = element('bpm').firstChild as Text;
  private readonly liveVoices = element('live-voices').firstChild as Text;
  private readonly pianos = new WeakMap<Element, Piano>();
  private readonly resize: ResizeObserver;
  private channels: ChannelRow[] = [];
  private tracks: TrackRow[] = [];
  private fields: readonly string[] = [];
  private width = 0;
  private busy = false;

  constructor(private readonly actions: Actions) {
    this.resize = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const device = entry.devicePixelContentBoxSize?.[0];
        this.pianos.get(entry.target)?.resize(
          Math.max(device?.inlineSize ?? 0, Math.round(entry.contentRect.width * devicePixelRatio)),
          Math.max(device?.blockSize ?? 0, Math.round(entry.contentRect.height * devicePixelRatio)),
        );
      }
    });
  }

  apply(snapshot: Snapshot): void {
    showText(this.bpm, String(snapshot.bpm));
    showText(this.liveVoices, String(snapshot.liveVoices));

    if (this.fields.length !== snapshot.channelFields.length ||
        this.fields.some((field, i) => field !== snapshot.channelFields[i])) {
      this.fields = snapshot.channelFields;
      this.channelScroll.style.setProperty('--field-columns', this.fields.map(field => `max(4rem, ${field.length + 1}ch)`).join(' '));
      this.channelFields.replaceChildren(span('channel-extra', 'Chn.'), span('channel-extra', 'Keyboard'),
        span('channel-extra', 'Voices'), ...this.fields.map((field) => span('channel-extra', field)));
      for (const row of this.channels) row.setFields(this.fields.length);
    }
    if (!sameOrder(this.channels, snapshot.channels)) {
      this.channels = reconcile(this.channelList, this.channels, snapshot.channels, (index) => {
        const row = new ChannelRow(index, this.actions);
        row.setFields(this.fields.length);
        row.setBusy(this.busy);
        this.pianos.set(row.piano.canvas, row.piano);
        this.resize.observe(row.piano.canvas, { box: 'device-pixel-content-box' });
        return row;
      }, (row) => {
        row.piano.release();
        this.resize.unobserve(row.piano.canvas);
      });
      this.channelsEmpty.hidden = this.channels.length !== 0;
      this.channelFields.hidden = this.channels.length === 0;
    }
    let enabled = 0;
    for (const channel of snapshot.channels) if (channel.enabled && ++enabled === 2) break;
    for (let i = 0; i < this.channels.length; i++) this.channels[i].apply(snapshot.channels[i], enabled === 1);

    const width = Math.max(16, snapshot.columnChars);
    if (this.width !== width) {
      this.width = width;
      this.trackList.style.setProperty('--track-width', `calc(${width}ch + 1.5rem)`);
    }
    if (!sameOrder(this.tracks, snapshot.tracks)) {
      this.tracks = reconcile(this.trackList, this.tracks, snapshot.tracks, (index) => {
        const row = new TrackRow(index, this.actions);
        row.setBusy(this.busy);
        return row;
      }, (row) => row.dispose());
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
    this.width = 0;
    this.channelList.replaceChildren();
    this.trackList.replaceChildren();
    this.channelFields.replaceChildren();
    this.channelScroll.style.removeProperty('--field-columns');
    this.trackList.style.removeProperty('--track-width');
    this.channelFields.hidden = true;
    this.channelsEmpty.hidden = false;
    this.tracksEmpty.hidden = false;
    showText(this.bpm, '–');
    showText(this.liveVoices, '0');
  }

  releasePianos(): void {
    for (const row of this.channels) row.piano.release();
  }

  resetScroll(): void {
    this.channelScroll.scrollTo(0, 0);
    this.trackScroll.scrollTo(0, 0);
  }

  setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    for (const row of this.channels) row.setBusy(busy);
    for (const row of this.tracks) row.setBusy(busy);
  }
}
