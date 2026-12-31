import { AudioEpoch } from './audio-clock.ts';
import { encodeInstrumentWav } from './instrument-wav.ts';
import { instrumentRate, reason, type Engine, type InstrumentCommand, type InstrumentMessage, type PianoNote } from './protocol.ts';

const fps = 60;
const frameSize = Math.round(instrumentRate / fps);

type Note = { note: NonNullable<PianoNote>; instrument: number | null; release?: true };
type Position = { frame: number; position: number | null };

export class InstrumentWorker {
  private view: number | undefined;
  private audio?: AudioEpoch;
  private natural = false;
  private dirty = false;
  private localActive = false;
  private auditionActive = false;
  private pending = new Map<string, Note | null>();
  private held = new Map<string, boolean>();
  private preview?: { ticket: number; positions: Position[]; shown: number };
  private nextExport = 0;

  constructor(private readonly engine: Engine, private readonly post: (message: InstrumentMessage, transfer?: Transferable[]) => void) {}

  close(invalidated = false) {
    const view = this.view;
    if (view === undefined) return;
    this.view = undefined;
    this.audio?.close();
    this.audio = undefined;
    this.preview = undefined;
    this.pending.clear();
    this.held.clear();
    this.dirty = this.localActive = this.auditionActive = false;
    this.engine.instrumentClose();
    if (invalidated) this.post({ type: 'instrumentClosed', view });
  }

  setNatural(natural: boolean) {
    if (this.natural === natural) return;
    this.natural = natural;
    if (this.view === undefined) return;
    if (!natural) {
      this.engine.instrumentReleaseNatural();
      for (const [token, routed] of this.held) if (routed) this.held.delete(token);
    }
    this.publishActivity();
  }

  beforeMainFrame() {
    this.applyNotes(true);
    for (const natural of this.held.values()) if (natural) return true;
    return false;
  }
  afterMainFrame() { if (!this.audio) this.publishActivity(); }
  checkChannel() { if (this.view !== undefined && !this.engine.instrumentValid()) this.close(true); }

  private publishActivity() {
    this.checkChannel();
    const view = this.view;
    if (view === undefined) return;
    try {
      const activity = this.engine.instrumentActivity(this.natural);
      const entries = this.engine.instrumentCatalog();
      if (entries) this.post({ type: 'instrumentCatalog', view, entries });
      const active = activity.youngest !== null;
      if (this.dirty || active) this.post({ type: 'instrumentActivity', view, activity });
      this.dirty = active;
    } catch (error) {
      this.error(view, error);
      this.close(true);
    }
  }

  private applyNotes(natural: boolean) {
    if (this.view === undefined || !this.pending.size) return;
    this.checkChannel();
    for (const [token, pending] of this.pending) {
      const route = pending ? this.natural && pending.instrument === null : this.held.get(token) ?? false;
      if (route !== natural) continue;
      if (pending?.release) this.pending.set(token, null);
      else this.pending.delete(token);
      if (pending) {
        this.held.set(token, route);
        if (!route) this.localActive = true;
      } else this.held.delete(token);
      this.engine.instrumentNote(token, pending?.note.key ?? -1, pending?.note.velocity ?? 0,
        pending?.instrument ?? -1, route);
    }
  }

  private attach(view: number, port: MessagePort, deviceRate: number) {
    this.audio?.close();
    this.audio = new AudioEpoch(port, frameSize, fps, instrumentRate, deviceRate, {
      render: (pcm) => {
        this.applyNotes(false);
        if (this.view !== view) return true;
        if (!this.localActive && !this.auditionActive) {
          pcm.fill(0, 0, frameSize * 2);
          return false;
        }
        const result = this.engine.instrumentRender(pcm, frameSize, instrumentRate);
        if (typeof result === 'boolean') this.localActive = result;
        else {
          this.localActive = result.active;
          this.auditionActive = result.playing;
          if (this.preview) {
            const frame = this.audio!.rendered + frameSize;
            this.preview.positions.push({ frame, position: result.playing ? result.position : null });
          }
        }
        return false;
      },
      slice: () => { if (this.natural || this.localActive || this.dirty) this.publishActivity(); },
      health: frame => {
        const preview = this.preview;
        if (!preview) return;
        let position: number | null = preview.shown;
        while (preview.positions.length && preview.positions[0].frame <= frame) {
          position = preview.positions.shift()!.position;
        }
        if (position !== preview.shown) this.post({ type: 'instrumentPosition', view, ticket: preview.ticket, position });
        if (position === null) this.preview = undefined;
        else preview.shown = position;
      },
      ending: () => {}, drained: () => {},
      error: error => {
        this.error(view, error);
        this.close(true);
      },
    });
  }

  private error(view: number, error: unknown) {
    this.post({ type: 'instrumentError', view, reason: reason(error) });
  }

  async control(command: InstrumentCommand) {
    const { view } = command;
    if (command.type === 'instrumentOpen') {
      this.close();
      try {
        const entries = this.engine.instrumentOpen(command.index, command.objectId);
        this.view = view;
        this.post({ type: 'instrumentCatalog', view, entries });
        this.publishActivity();
      } catch (error) { this.error(view, error); }
      return;
    }
    if (this.view !== view) {
      if (command.type === 'instrumentAttach') command.port.close();
      return;
    }
    try {
      switch (command.type) {
        case 'instrumentClose': this.close(); break;
        case 'instrumentAttach': this.attach(view, command.port, command.deviceRate); break;
        case 'instrumentNote': {
          const previous = this.pending.get(command.token);
          this.pending.set(command.token, command.note ? { note: command.note, instrument: command.instrument }
            : previous ? { ...previous, release: true } : null);
          break;
        }
        case 'instrumentWave': {
          const wave = this.engine.instrumentWaveform(command.instrument, Math.max(1, Math.min(command.width, 4096)));
          this.post({ type: 'instrumentWave', view, instrument: command.instrument, wave }, wave.traces.map(trace => trace.buffer));
          break;
        }
        case 'instrumentAudition': {
          const { instrument, ticket } = command;
          this.auditionActive = this.engine.instrumentAudition(instrument ?? -1, instrumentRate);
          this.preview = this.auditionActive ? { ticket, positions: [], shown: -1 } : undefined;
          if (instrument !== null && !this.auditionActive) this.post({ type: 'instrumentPosition', view, ticket, position: null });
          break;
        }
        case 'instrumentDownload': {
          const job = ++this.nextExport;
          const { rate, channels } = this.engine.instrumentExportStart(command.instrument);
          const chunks: Float32Array<ArrayBuffer>[] = [];
          for (;;) {
            const chunk = this.engine.instrumentExportChunk();
            if (!chunk) break;
            chunks.push(chunk);
            // Let audio refills and cancellation through during large renders.
            if (chunks.length % 4 === 0) {
              const turn = Promise.withResolvers<void>();
              setTimeout(turn.resolve, 0);
              await turn.promise;
              if (this.view !== view || job !== this.nextExport) return;
            }
          }
          const wav = encodeInstrumentWav(chunks, rate, channels);
          this.post({ type: 'instrumentDownloaded', view, name: command.name, wav }, [wav]);
          break;
        }
      }
    } catch (error) {
      if (command.type === 'instrumentAudition' && command.instrument !== null) {
        this.post({ type: 'instrumentPosition', view, ticket: command.ticket, position: null });
      }
      this.error(view, error);
    }
  }
}
