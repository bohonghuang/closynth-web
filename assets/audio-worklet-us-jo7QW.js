// This module is loaded directly by AudioWorklet; no imports or main-thread PCM.
export class PcmSink {
  constructor(engineRate, deviceRate, port, interpolate = true) {
    this.interpolate = interpolate;
    this.engineRate = engineRate;
    this.deviceRate = deviceRate;
    this.port = port;
    this.queue = new Array(256);
    this.head = 0;
    this.tail = 0;
    this.lastEnd = 0;
    this.source = 0;
    this.remainder = 0;
    this.deviceFrames = 0;
    this.underrunFrames = 0;
    this.reportAt = 0;
    this.reportEvery = Math.round(deviceRate * 0.008);
    this.peak = 0;
    this.eos = Infinity;
    this.started = false;
    this.done = false;
    port.onmessage = ({ data }) => this.receive(data);
  }

  receive(message) {
    if (message.type === 'pcm') {
      const { start, frames, buffer } = message;
      const end = start + frames;
      if (start < this.lastEnd || end <= this.source || this.done || this.tail - this.head === this.queue.length) {
        this.recycle(buffer);
        return;
      }
      this.queue[this.tail++ & 255] = { start, end, data: new Float32Array(buffer) };
      this.lastEnd = end;
    } else if (message.type === 'start') {
      this.started = true;
    } else if (message.type === 'eos') {
      this.eos = message.end;
    }
  }

  recycle(buffer) { this.port.postMessage({ type: 'recycle', buffer }, [buffer]); }

  discardBefore(source) {
    while (this.head !== this.tail) {
      const i = this.head & 255;
      const block = this.queue[i];
      if (block.end > source) break;
      this.queue[i] = undefined;
      this.head++;
      this.recycle(block.data.buffer);
    }
  }

  process(left, right) {
    if (!this.started || this.done) { left.fill(0); right.fill(0); return; }
    const { deviceRate, engineRate, queue, eos } = this;
    let { source, remainder, peak, underrunFrames } = this;
    for (let i = 0; i < left.length; i++) {
      let l = 0, r = 0;
      if (source < eos) {
        this.discardBefore(source);
        const current = this.head === this.tail ? undefined : queue[this.head & 255];
        if (current && source >= current.start) {
          const offset = (source - current.start) * 2;
          l = current.data[offset];
          r = current.data[offset + 1];
          if (this.interpolate && remainder !== 0 && source + 1 < eos) {
            const next = source + 1 < current.end ? current
              : this.head + 1 === this.tail ? undefined : queue[(this.head + 1) & 255];
            if (next && source + 1 >= next.start) {
              const j = (source + 1 - next.start) * 2;
              const mix = remainder / deviceRate;
              l += (next.data[j] - l) * mix;
              r += (next.data[j + 1] - r) * mix;
            }
          }
        } else underrunFrames++;
      }
      left[i] = l;
      right[i] = r;
      peak = Math.max(peak, Math.abs(l), Math.abs(r));
      if (engineRate === deviceRate) source++;
      else {
        remainder += engineRate;
        if (remainder >= deviceRate) {
          const advance = Math.floor(remainder / deviceRate);
          source += advance;
          remainder -= advance * deviceRate;
        }
      }
    }
    this.discardBefore(source);
    this.source = source;
    this.remainder = remainder;
    this.underrunFrames = underrunFrames;
    this.deviceFrames += left.length;
    const finished = source >= eos;
    if (this.deviceFrames >= this.reportAt || finished) {
      this.port.postMessage({ type: 'pull', deviceFrames: this.deviceFrames, underrunFrames, peak });
      this.reportAt = this.deviceFrames + this.reportEvery;
      peak = 0;
    }
    this.peak = peak;
    if (finished) {
      this.done = true;
      this.port.postMessage({ type: 'drained' });
    }
  }
}

if (typeof AudioWorkletProcessor !== 'undefined') {
  registerProcessor('closynth-pcm', class extends AudioWorkletProcessor {
    constructor(options) {
      super();
      this.engineRate = options.processorOptions.engineRate;
      this.port.onmessage = ({ data }) => {
        if (data.type === 'attach') this.sink = new PcmSink(this.engineRate, sampleRate, data.port, data.interpolate);
        if (data.type === 'interpolation' && this.sink) this.sink.interpolate = data.enabled;
        if (data.type === 'detach') {
          this.sink?.port.close();
          this.sink = undefined;
        }
      };
    }

    process(_inputs, outputs) {
      const out = outputs[0];
      if (this.sink && out?.length === 2) this.sink.process(out[0], out[1]);
      return true;
    }
  });
}
