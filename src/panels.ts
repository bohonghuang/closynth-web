import { element } from './dom.ts';
import type { ChannelAction, ChannelState, KeyWords, Snapshot, TrackState } from './protocol.ts';

type Actions = {
  channel(action: ChannelAction, index: number): void;
  step(index: number, delta: -1 | 1, emit: boolean): void;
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

// Positions are measured in white-key units. Draw white highlights around
// the adjacent black keys, leaving their cached silhouettes intact.
const blackHalf = 0.3;
let whites = 0;
const pianoKeys = Array.from({ length: 128 }, (_, key) => {
  const black = [1, 3, 6, 8, 10].includes(key % 12);
  const x = whites;
  if (!black) whites++;
  return { x, black };
});

class Piano {
  readonly canvas = document.createElement('canvas');
  private readonly context = this.canvas.getContext('2d')!;
  private readonly background = new OffscreenCanvas(1, 1);
  private readonly backgroundContext = this.background.getContext('2d')!;
  private keys: KeyWords = [0, 0, 0, 0];

  constructor(index: number) {
    this.canvas.className = 'piano';
    this.canvas.id = `piano-${index}`;
    this.canvas.setAttribute('role', 'img');
    this.canvas.setAttribute('aria-label', `Channel ${index} keyboard`);
  }

  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0 || (width === this.background.width && height === this.background.height)) return;
    this.canvas.width = this.background.width = width;
    this.canvas.height = this.background.height = height;
    const ctx = this.backgroundContext;
    const unit = width / whites;
    const blackHeight = Math.round(height * 0.62);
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
    const blackHeight = Math.round(height * 0.62);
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
  private readonly mute: HTMLButtonElement;
  private readonly solo: HTMLButtonElement;
  private readonly voices = span('channel-extra');
  private readonly voiceText = textIn(this.voices);
  private readonly fields: Text[] = [];
  private enabled = true;

  constructor(readonly index: number, actions: Actions, select: (index: number) => void) {
    const label = `[${String(index).padStart(2, '0')}]`;
    this.node.id = `channel-${index}`;
    this.node.className = 'channel-line';
    this.piano = new Piano(index);
    this.pick = button(label, 'channel-pick channel-number', () => select(index));
    this.mute = button('Mute', 'channel-action channel-extra', () => actions.channel('mute', index));
    this.solo = button('Solo', 'channel-action channel-extra', () => actions.channel('solo', index));
    this.pick.setAttribute('aria-label', `Select channel ${index}`);
    this.mute.setAttribute('aria-label', `Mute channel ${index}`);
    this.solo.setAttribute('aria-label', `Solo channel ${index}`);
    this.node.append(span('channel-static-number channel-number', label), this.pick, this.piano.canvas,
      this.voices, this.mute, this.solo);
    this.select(false);
  }

  setFields(count: number): void {
    while (this.fields.length > count) this.fields.pop()!.parentElement!.remove();
    while (this.fields.length < count) {
      const field = span('channel-extra');
      this.node.insertBefore(field, this.mute);
      this.fields.push(textIn(field));
    }
  }

  apply(state: ChannelState, sole: boolean): void {
    if (this.enabled !== state.enabled) {
      this.enabled = state.enabled;
      this.node.classList.toggle('is-muted', !state.enabled);
    }
    pressed(this.mute, !state.enabled);
    pressed(this.solo, state.enabled && sole);
    this.piano.apply(state.keys);
    showText(this.voiceText, String(state.voiceCount));
    for (let i = 0; i < this.fields.length; i++) {
      const value = state.fields[i];
      showText(this.fields[i], value == null ? '' : String(typeof value === 'number' ? Math.round(value * 1000) / 1000 : value));
    }
  }

  select(selected: boolean): void {
    pressed(this.pick, selected);
  }

  setBusy(busy: boolean): void {
    disabled(this.pick, busy);
    disabled(this.mute, busy);
    disabled(this.solo, busy);
  }
}

const steps = [
  ['Previous event', -1, false],
  ['Next event', 1, false],
  ['Emit & previous', -1, true],
  ['Emit & next', 1, true],
] as const;

class TrackRow {
  readonly node = document.createElement('article');
  private readonly pick: HTMLButtonElement;
  private readonly count = document.createElement('p');
  private readonly countText = textIn(this.count);
  private readonly events = document.createElement('div');
  private readonly fill = span('event-fill');
  private readonly rows: Text[] = [];
  private readonly controls = document.createElement('div');
  private readonly stepButtons: HTMLButtonElement[];
  private total = 0;
  private position = -1;
  private remaining = 0;
  private busy = false;

  constructor(readonly index: number, actions: Actions, select: (index: number) => void) {
    this.node.id = `track-${index}`;
    this.node.className = 'track-card';
    this.pick = button(`Track ${index}`, 'track-pick', () => select(index));
    this.node.addEventListener('click', (event) => {
      if (!this.busy && event.target instanceof Element && !event.target.closest('button, .event-actions')) select(index);
    });
    this.count.className = 'track-count';
    this.events.className = 'events';
    this.controls.className = 'event-actions';
    const current = document.createElement('div');
    current.className = 'event current';
    this.fill.setAttribute('aria-hidden', 'true');
    current.append(this.fill);
    this.rows.push(textIn(current));
    this.events.append(current);
    this.stepButtons = steps.map(([label, delta, emit]) => button(label, '', () => actions.step(index, delta, emit)));
    this.controls.append(...this.stepButtons);
    this.node.append(this.pick, this.count, this.events, this.controls);
    this.select(false);
    this.setBusy(false);
  }

  apply(state: TrackState): void {
    if (this.position !== state.position || this.total !== state.total) {
      this.position = state.position;
      this.total = state.total;
      showText(this.countText, `${state.position}/${state.total}`);
      this.setBusy(this.busy);
    }
    const remaining = Math.min(1, Math.max(0, state.remaining));
    if (this.remaining !== remaining) {
      this.remaining = remaining;
      this.fill.style.transform = `scaleX(${remaining})`;
    }
    const count = Math.max(1, state.rows.length);
    while (this.rows.length > count) this.rows.pop()!.parentElement!.remove();
    while (this.rows.length < count) {
      const event = document.createElement('div');
      event.className = 'event';
      this.events.append(event);
      this.rows.push(textIn(event));
    }
    for (let i = 0; i < count; i++) showText(this.rows[i], state.rows[i] ?? '');
  }

  select(selected: boolean): void {
    pressed(this.pick, selected);
    this.node.classList.toggle('is-selected', selected);
    this.controls.hidden = !selected;
  }

  setBusy(busy: boolean): void {
    this.busy = busy;
    disabled(this.pick, busy);
    for (const button of this.stepButtons) disabled(button, busy || this.total === 0);
  }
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
  private readonly invert = element<HTMLButtonElement>('invert');
  private readonly bpm = element('bpm').firstChild as Text;
  private readonly channelCount = element('channel-count').firstChild as Text;
  private readonly trackCount = element('track-count').firstChild as Text;
  private readonly liveVoices = element('live-voices').firstChild as Text;
  private readonly pianos = new WeakMap<Element, Piano>();
  private readonly resize: ResizeObserver;
  private channels: ChannelRow[] = [];
  private tracks: TrackRow[] = [];
  private fields: readonly string[] = [];
  private width = 0;
  private selectedChannel?: ChannelRow;
  private selectedTrack?: TrackRow;
  private busy = false;

  constructor(private readonly actions: Actions) {
    this.invert.addEventListener('click', () => actions.channel('invert', 0));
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
    showText(this.channelCount, String(snapshot.channels.length));
    showText(this.trackCount, String(snapshot.tracks.length));
    showText(this.liveVoices, String(snapshot.liveVoices));

    if (this.fields.length !== snapshot.channelFields.length ||
        this.fields.some((field, i) => field !== snapshot.channelFields[i])) {
      this.fields = snapshot.channelFields;
      this.channelScroll.style.setProperty('--fields', String(this.fields.length));
      this.channelScroll.style.setProperty('--field-columns', this.fields.length ? `repeat(${this.fields.length}, 3.65rem)` : '');
      this.channelFields.replaceChildren(span('channel-extra', 'Channel'), span('channel-extra', 'Keyboard'),
        span('channel-extra', 'Voices'), ...this.fields.map((field) => span('channel-extra', field)),
        span('channel-extra'), span('channel-extra'));
      for (const row of this.channels) row.setFields(this.fields.length);
    }
    if (!sameOrder(this.channels, snapshot.channels)) {
      this.channels = reconcile(this.channelList, this.channels, snapshot.channels, (index) => {
        const row = new ChannelRow(index, this.actions, (i) => this.selectChannel(i));
        row.setFields(this.fields.length);
        row.setBusy(this.busy);
        this.pianos.set(row.piano.canvas, row.piano);
        this.resize.observe(row.piano.canvas, { box: 'device-pixel-content-box' });
        return row;
      }, (row) => this.resize.unobserve(row.piano.canvas));
      if (this.selectedChannel && !this.channels.includes(this.selectedChannel)) this.selectedChannel = undefined;
      this.channelsEmpty.hidden = this.channels.length !== 0;
      this.channelFields.hidden = this.channels.length === 0;
      disabled(this.invert, this.busy || this.channels.length === 0);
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
        const row = new TrackRow(index, this.actions, (i) => this.selectTrack(i));
        row.setBusy(this.busy);
        return row;
      });
      if (this.selectedTrack && !this.tracks.includes(this.selectedTrack)) this.selectedTrack = undefined;
      this.tracksEmpty.hidden = this.tracks.length !== 0;
    }
    for (let i = 0; i < this.tracks.length; i++) this.tracks[i].apply(snapshot.tracks[i]);
  }

  clear(): void {
    this.resetSelection();
    this.resize.disconnect();
    this.channels = [];
    this.tracks = [];
    this.fields = [];
    this.width = 0;
    this.channelList.replaceChildren();
    this.trackList.replaceChildren();
    this.channelFields.replaceChildren();
    this.channelScroll.style.removeProperty('--fields');
    this.channelScroll.style.removeProperty('--field-columns');
    this.trackList.style.removeProperty('--track-width');
    this.channelFields.hidden = true;
    this.channelsEmpty.hidden = false;
    this.tracksEmpty.hidden = false;
    disabled(this.invert, true);
    showText(this.bpm, '–');
    showText(this.channelCount, '0');
    showText(this.trackCount, '0');
    showText(this.liveVoices, '0');
  }

  resetSelection(): void {
    this.selectedChannel?.select(false);
    this.selectedTrack?.select(false);
    this.selectedChannel = undefined;
    this.selectedTrack = undefined;
    this.channelScroll.scrollTo(0, 0);
    this.trackScroll.scrollTo(0, 0);
  }

  setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    disabled(this.invert, busy || this.channels.length === 0);
    for (const row of this.channels) row.setBusy(busy);
    for (const row of this.tracks) row.setBusy(busy);
  }

  private selectChannel(index: number): void {
    if (this.busy || this.selectedChannel?.index === index) return;
    this.selectedChannel?.select(false);
    this.selectedChannel = this.channels.find((row) => row.index === index);
    this.selectedChannel?.select(true);
  }

  private selectTrack(index: number): void {
    if (this.busy || this.selectedTrack?.index === index) return;
    this.selectedTrack?.select(false);
    this.selectedTrack = this.tracks.find((row) => row.index === index);
    this.selectedTrack?.select(true);
  }
}
