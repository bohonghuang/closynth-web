import type { AudioIn, AudioOut } from './protocol.ts';

export function sourceFrame(deviceFrames: number, engineRate: number, deviceRate: number) {
  return Math.floor(deviceFrames * engineRate / deviceRate);
}

export function initialLead(frameSize: number, fps: number) {
  return frameSize * Math.max(2, Math.round(fps / 30));
}

export function refillTarget(deviceFrames: number, engineRate: number, deviceRate: number, lead: number) {
  return sourceFrame(deviceFrames, engineRate, deviceRate) + lead;
}

export function pcmCapacity(frameSize: number) {
  return 2 ** Math.ceil(Math.log2(frameSize * 2)) * Float32Array.BYTES_PER_ELEMENT;
}

export class PcmPool {
  private idle: ArrayBuffer[] = [];
  private bytes = 0;
  private limit = 0;
  private scratch?: Float32Array<ArrayBuffer>;

  resize(frames: number, lead: number) {
    const bytes = pcmCapacity(frames);
    if (bytes !== this.bytes) {
      this.bytes = bytes;
      this.idle.length = 0;
      this.scratch = undefined;
    }
    this.limit = Math.ceil(lead / frames) + 4;
    if (this.idle.length > this.limit) this.idle.length = this.limit;
  }

  borrow() { return new Float32Array(this.idle.pop() ?? new ArrayBuffer(this.bytes)); }

  recycle(buffer: ArrayBuffer) {
    if (buffer.byteLength === this.bytes && this.idle.length < this.limit) this.idle.push(buffer);
  }

  get discarded() { return this.scratch ??= new Float32Array(new ArrayBuffer(this.bytes)); }
  get retained() { return this.idle.length; }
}

export interface Refill {
  rendered: number;
  frameSize: number;
  lead: number;
  engineRate: number;
  deviceRate: number;
  deviceFrames: number;
}

export function refillTurn(clock: Refill, render: (start: number, end: number, expired: boolean) => boolean) {
  const target = refillTarget(clock.deviceFrames, clock.engineRate, clock.deviceRate, clock.lead);
  const head = target - clock.lead;
  for (let i = 0; i < 8 && clock.rendered < target; i++) {
    const start = clock.rendered;
    const end = start + clock.frameSize;
    const ended = render(start, end, end <= head);
    clock.rendered = end;
    if (ended) return 'ended';
  }
  return clock.rendered < target ? 'owed' : 'covered';
}

interface Callbacks {
  render(pcm: Float32Array<ArrayBuffer>, expired: boolean): boolean;
  slice(start: number, end: number, expired: boolean): void;
  health(sourceFrame: number, underrunFrames: number, peak: number): void;
  ending(): void;
  drained(): void;
  error(error: unknown): void;
}

export class AudioEpoch {
  private readonly clock: Refill;
  private readonly pool = new PcmPool();
  private readonly port: MessagePort;
  private readonly callbacks: Callbacks;
  private task: number | undefined;
  private started = false;
  private eos = false;
  private closed = false;

  constructor(port: MessagePort, frameSize: number, fps: number, engineRate: number, deviceRate: number, callbacks: Callbacks) {
    this.clock = { rendered: 0, deviceFrames: 0, frameSize, engineRate, deviceRate, lead: initialLead(frameSize, fps) };
    this.port = port;
    this.callbacks = callbacks;
    this.pool.resize(frameSize, this.clock.lead);
    this.port.onmessage = ({ data }: MessageEvent<AudioOut>) => {
      if (this.closed) return;
      if (data.type === 'recycle') this.pool.recycle(data.buffer);
      if (data.type === 'pull' && data.deviceFrames > this.clock.deviceFrames) {
        this.clock.deviceFrames = data.deviceFrames;
        callbacks.health(sourceFrame(data.deviceFrames, engineRate, deviceRate), data.underrunFrames, data.peak);
        this.schedule();
      }
      if (data.type === 'drained' && this.eos) callbacks.drained();
    };
    this.schedule();
  }

  get rendered() { return this.clock.rendered; }

  resize(frameSize: number) {
    if (frameSize === this.clock.frameSize) return;
    this.clock.frameSize = frameSize;
    this.pool.resize(frameSize, this.clock.lead);
  }

  close() {
    this.closed = true;
    clearTimeout(this.task);
    this.task = undefined;
    this.port.close();
  }

  private send(message: AudioIn, transfer?: Transferable[]) { this.port.postMessage(message, transfer ?? []); }

  private schedule() {
    if (this.closed || this.eos || this.task !== undefined) return;
    this.task = setTimeout(this.refill, 0);
  }

  private readonly renderSlice = (start: number, end: number, expired: boolean) => {
    const pcm = expired ? this.pool.discarded : this.pool.borrow();
    const ended = this.callbacks.render(pcm, expired);
    if (!expired) this.send({ type: 'pcm', start, frames: end - start, buffer: pcm.buffer }, [pcm.buffer]);
    this.callbacks.slice(start, end, expired);
    return ended;
  };

  private readonly refill = () => {
    this.task = undefined;
    try {
      const result = refillTurn(this.clock, this.renderSlice);
      if (result === 'ended') {
        this.eos = true;
        this.send({ type: 'eos', end: this.clock.rendered });
        this.callbacks.ending();
      }
      if (!this.started && result !== 'owed') {
        this.started = true;
        this.send({ type: 'start' });
      }
      if (result === 'owed') this.schedule();
    } catch (error) { this.callbacks.error(error); }
  };
}
