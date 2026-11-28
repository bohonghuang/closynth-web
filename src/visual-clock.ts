import type { Snapshot } from './protocol.ts';

export class VisualGrid {
  private anchor = 0;
  private tick = 0;
  private hz: number;
  private readonly rate: number;

  constructor(rate: number, fps: number) {
    this.rate = rate;
    this.hz = Math.min(fps, 60);
  }

  reanchor(frame: number, fps: number) {
    this.anchor = frame;
    this.tick = 0;
    this.hz = Math.min(fps, 60);
  }

  coversTick(end: number) {
    const scaledEnd = (end - this.anchor) * this.hz;
    if (scaledEnd <= this.tick * this.rate) return false;
    // A tick exactly at end is the first candidate for the next slice.
    this.tick = Math.ceil(scaledEnd / this.rate);
    return true;
  }
}

interface TimedSnapshot { frame: number; snapshot: Snapshot }

export class VisualTimeline {
  private source = -1;
  private due?: Snapshot;
  private future: TimedSnapshot[] = [];

  add(message: TimedSnapshot) {
    // Worker messages are ordered; future frames are confined to its lead window.
    if (message.frame <= this.source) this.due = message.snapshot;
    else this.future.push(message);
  }

  advance(sourceFrame: number) {
    this.source = Math.max(this.source, sourceFrame);
    let count = 0;
    for (const entry of this.future) {
      if (entry.frame > this.source) break;
      this.due = entry.snapshot;
      count++;
    }
    if (count) this.future.splice(0, count);
  }

  consume() {
    const latest = this.due;
    this.due = undefined;
    return latest;
  }

  reset() {
    this.source = -1;
    this.due = undefined;
    this.future.length = 0;
  }
}
