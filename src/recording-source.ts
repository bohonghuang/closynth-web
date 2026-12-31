import type { Snapshot } from './protocol.ts';

export class RecordingSource {
  private readonly block: Float32Array<ArrayBuffer>;
  private readonly rate: number;
  private readonly fps: number;
  private readonly render: (pcm: Float32Array<ArrayBuffer>) => boolean;
  private readonly snapshot?: () => Snapshot;
  private offset: number;
  private position = 0;
  private frame = 0;
  private ended = false;

  constructor(rate: number, fps: number, blockSize: number, render: (pcm: Float32Array<ArrayBuffer>) => boolean,
              snapshot?: () => Snapshot) {
    this.rate = rate;
    this.fps = fps;
    this.render = render;
    this.snapshot = snapshot;
    this.block = new Float32Array(2 * blockSize);
    this.offset = this.block.length;
  }

  get done() { return this.ended && this.offset === this.block.length; }

  private available() {
    if (this.offset !== this.block.length) return true;
    if (this.ended) return false;
    this.ended = this.render(this.block);
    this.offset = 0;
    return true;
  }

  private nextVideoBoundary(start: number) {
    const blockFrames = this.block.length / 2;
    // Sample the engine block containing each video tick, as in live playback.
    // Use that block's PCM start for presentation, not the later nominal tick.
    const nextTick = Math.ceil((start + blockFrames) * this.fps / this.rate);
    return Math.floor(nextTick * this.rate / (this.fps * blockFrames)) * blockFrames;
  }

  next(frames = 1, limit = Infinity, fillDuration = false) {
    const start = this.position;
    const boundary = this.snapshot ? this.nextVideoBoundary(start) : Math.floor((this.frame += frames) * this.rate / this.fps);
    const end = Math.min(boundary, limit);
    const pcm = new Float32Array(2 * (end - start));
    const snapshot = this.snapshot && pcm.length && this.available() ? this.snapshot() : undefined;
    let copied = 0;
    while (copied < pcm.length && this.available()) {
      const length = Math.min(pcm.length - copied, this.block.length - this.offset);
      pcm.set(this.block.subarray(this.offset, this.offset + length), copied);
      this.offset += length;
      copied += length;
    }
    // Keep the last snapshot and continue with silence when export must reach the duration limit.
    const length = fillDuration ? pcm.length : copied;
    this.position += length / 2;
    return { start, pcm: length === pcm.length ? pcm : pcm.subarray(0, length), snapshot,
      done: fillDuration ? this.position === limit : this.done };
  }
}
