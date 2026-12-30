import workletUrl from './audio-worklet.js?url&no-inline';

export class AudioDevice {
  private context?: AudioContext;
  private loaded?: Promise<void>;
  private node?: AudioWorkletNode;
  private interpolate = false;
  private readonly stateChanged: () => void;
  private readonly failed: (epoch: number, message: string) => void;

  constructor(stateChanged: () => void, failed: (epoch: number, message: string) => void) {
    this.stateChanged = stateChanged;
    this.failed = failed;
  }

  get suspended() { return !!this.context && this.context.state !== 'running'; }

  async unlock() {
    const ctx = this.context ??= new AudioContext();
    ctx.onstatechange = this.stateChanged;
    // Call resume in the gesture's stack, before awaiting module or Worker work.
    const resumed = ctx.resume();
    this.loaded ??= (async () => {
      if (!ctx.audioWorklet) throw new Error('AudioWorklet is unavailable in this browser');
      await ctx.audioWorklet.addModule(workletUrl);
    })().catch(error => { this.loaded = undefined; throw error; });
    await Promise.all([resumed, this.loaded]);
  }

  setInterpolation(enabled: boolean) {
    this.interpolate = enabled;
    this.node?.port.postMessage({ type: 'interpolation', enabled });
  }

  attach(engineRate: number, epoch: number) {
    const ctx = this.context;
    if (!ctx || !this.loaded) throw new Error('Audio output has not been initialized');
    const channel = new MessageChannel();
    const node = new AudioWorkletNode(ctx, 'closynth-pcm', {
      numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2], processorOptions: { engineRate },
    });
    node.onprocessorerror = () => this.failed(epoch, 'AudioWorklet processor error');
    node.port.postMessage({ type: 'attach', port: channel.port2, interpolate: this.interpolate }, [channel.port2]);
    node.connect(ctx.destination);
    this.node = node;
    return { port: channel.port1, deviceRate: ctx.sampleRate };
  }

  detach() {
    if (!this.node) return;
    this.node.disconnect();
    this.node.port.postMessage({ type: 'detach' });
    this.node.port.close();
    this.node = undefined;
  }

  close() {
    this.detach();
    if (this.context) void this.context.close();
  }
}
