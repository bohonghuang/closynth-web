import type { Snapshot } from './protocol.ts';

export const recordingFps = 60;

export class RecordingSource {
  private readonly block: Float32Array<ArrayBuffer>;
  private readonly rate: number;
  private readonly render: (pcm: Float32Array<ArrayBuffer>) => boolean;
  private readonly snapshot?: () => Snapshot;
  private offset: number;
  private blockNumber = 0;
  private displayedBlock = 0;
  private frame = 0;
  private ended = false;

  constructor(rate: number, blockSize: number, render: (pcm: Float32Array<ArrayBuffer>) => boolean,
              snapshot?: () => Snapshot) {
    this.rate = rate;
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
    this.blockNumber++;
    return true;
  }

  next(frames = 1) {
    const start = Math.floor(this.frame * this.rate / recordingFps);
    this.frame += frames;
    const end = Math.floor(this.frame * this.rate / recordingFps);
    const pcm = new Float32Array(2 * (end - start));
    let snapshot: Snapshot | undefined;
    // Sample the visual state of the block containing the frame's first sample,
    // before rendering any further blocks needed for this frame's audio.
    if (this.snapshot && this.available() && this.blockNumber !== this.displayedBlock) {
      this.displayedBlock = this.blockNumber;
      snapshot = this.snapshot();
    }
    for (let copied = 0; copied < pcm.length && this.available();) {
      const length = Math.min(pcm.length - copied, this.block.length - this.offset);
      pcm.set(this.block.subarray(this.offset, this.offset + length), copied);
      this.offset += length;
      copied += length;
    }
    return { start, pcm, snapshot };
  }
}
