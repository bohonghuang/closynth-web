export const waveformModes = { channel: 1, voice: 2, source: 3, intrinsic: 4 } as const;
export type WaveformMode = keyof typeof waveformModes;
export type WaveformKind = typeof waveformModes[WaveformMode];
export type CaptureMode = 0 | typeof waveformModes.channel | typeof waveformModes.voice;

export interface Settings {
  speedMilli: number;
  sampleRate: number;
  fps: number;
  subtick: number;
  resampler: string;
  piano: boolean;
  oscilloscope: boolean;
  waveform: WaveformMode;
}

export const defaults: Readonly<Settings> = {
  speedMilli: 1000, sampleRate: 32000, fps: 60, subtick: 1, resampler: 'nearest', piano: true, oscilloscope: false, waveform: 'channel',
};

export function activeWaveform(settings: Settings): WaveformMode | undefined {
  return settings.oscilloscope ? settings.waveform : undefined;
}

export interface WaveformFrame {
  mode: WaveformMode;
  width: number;
  // Repeated records: channel, voice, sample count, then that many samples.
  traces: Float32Array<ArrayBuffer>;
}

export interface SongInfo { id: number; name: string }
export interface LibraryInfo extends SongInfo { songs: SongInfo[] }
export interface Selection { library: number; song: number }

export interface PlaylistUpdate {
  libraries?: LibraryInfo[];
  removed?: number;
  error?: string;
  resamplers?: string[];
}

export type KeyWords = [number, number, number, number];
export interface ChannelState {
  index: number;
  objectId: number;
  enabled: boolean;
  voiceCount: number;
  keys: KeyWords;
  fields: (string | number | null)[];
}

export type EventRow = string | [column: number, text: string][];

export interface TrackState {
  index: number;
  position: number;
  total: number;
  eventSerial: number;
  remaining: number;
  arrayEvents: boolean;
  rows: EventRow[];
}

export interface Snapshot {
  bpm: number;
  liveVoices: number;
  maxPolyphony: number;
  channelFields: string[];
  channels: ChannelState[];
  tracks: TrackState[];
  waveform?: WaveformFrame;
  watchedSlot?: { requestId: number; source: string };
}

export type ChannelAction = 'mute' | 'solo' | 'invert';
export type SlotAction = { action: 'read' | 'unlock' } | { action: 'write' | 'lock'; source: string }
  | { action: 'step'; source: string; delta: -1 | 1 };
export interface SlotValue { source: string; integer: boolean; wheel: boolean; locked: boolean }
export type SlotResult = { value: SlotValue | null } | { error: string };
export type Phase = 'STOP' | 'PLAY' | 'PAUSE' | 'SYNTH';

// A new key releases the previous key on that piano; null only releases it.
export type PianoNote = { key: number; velocity: number } | null;

export const instrumentRate = 32000;
export interface InstrumentEntry { id: number; name: string; keys: number[] }
export interface InstrumentActivity { youngest: number | null; ages: [id: number, time: number][]; keys: KeyWords }
export interface InstrumentWave { frames: number; traces: Float32Array<ArrayBuffer>[] }

export type InstrumentCommand = { view: number } & (
  | { type: 'instrumentOpen'; index: number; objectId: number }
  | { type: 'instrumentClose' }
  | { type: 'instrumentAttach'; port: MessagePort; deviceRate: number }
  | { type: 'instrumentNote'; token: string; note: PianoNote; instrument: number | null }
  | { type: 'instrumentWave'; instrument: number; width: number }
  | { type: 'instrumentAudition'; ticket: number; instrument: number | null }
  | { type: 'instrumentDownload'; instrument: number; name: string }
);

export type InstrumentMessage = { view: number } & (
  | { type: 'instrumentClosed' }
  | { type: 'instrumentCatalog'; entries: InstrumentEntry[] }
  | { type: 'instrumentActivity'; activity: InstrumentActivity }
  | { type: 'instrumentWave'; instrument: number; wave: InstrumentWave }
  | { type: 'instrumentPosition'; ticket: number; position: number | null }
  | { type: 'instrumentDownloaded'; name: string; wav: ArrayBuffer }
  | { type: 'instrumentError'; reason: string }
);

export interface BackendFormat {
  name: string;
  extensions: string[];
}

export interface Engine {
  backendFormats(): BackendFormat[];
  addLibraries(files: MusicFile[], settings: Settings): { libraries: LibraryInfo[]; errors: string[] };
  appendSongFiles(library: number, files: MusicFile[]): LibraryInfo;
  appendSongExpression(library: number, source: string): LibraryInfo;
  removeLibrary(library: number): void;
  removeSong(library: number, song: number): LibraryInfo;
  selectSong(library: number, song: number, settings: Settings): { song: number; frameSize: number };
  clearPlayer(): void;
  resamplers(): string[];
  resetSong(): void;
  configure(settings: Settings): number;
  enterSynth(): void;
  setChannel(action: ChannelAction, index: number): void;
  channelSlot(index: number, objectId: number, name: string, action: SlotAction['action'], source: string, delta: number): SlotValue | null;
  channelMutes(): number[];
  setChannelMutes(indices: number[]): void;
  noteOn(channel: number, key: number, velocity: number): boolean;
  noteOff(channel: number, key: number): void;
  stepTrack(index: number, delta: -1 | 1, emit: boolean): void;
  jumpTrack(index: number, position: number, emit: boolean): void;
  closeTrack(index: number): void;
  snapshot(previewRows: number): Snapshot;
  eventErrorCount(): number;
  eventErrorMessages(start: number): string[];
  clearEventErrors(): void;
  renderInto(pcm: Float32Array<ArrayBuffer>, synth: boolean, keepAlive?: boolean, capture?: CaptureMode): boolean;
  waveforms(mode: WaveformKind, width: number): Float32Array<ArrayBuffer>;
  instrumentOpen(index: number, objectId: number): InstrumentEntry[];
  instrumentClose(): void;
  instrumentValid(): boolean;
  instrumentCatalog(): InstrumentEntry[] | null;
  instrumentNote(token: string, key: number, velocity: number, instrument: number, natural: boolean): void;
  instrumentReleaseNatural(): void;
  instrumentActivity(natural: boolean): InstrumentActivity;
  instrumentWaveform(id: number, width: number): InstrumentWave;
  instrumentAudition(id: number, rate: number): boolean;
  instrumentRender(pcm: Float32Array<ArrayBuffer>, frames: number, rate: number): boolean | { active: boolean; playing: boolean; position: number };
  instrumentExportStart(id: number): { rate: number; channels: number };
  instrumentExportChunk(): Float32Array<ArrayBuffer> | null;
}

export interface MusicFile { name: string; bytes: ArrayBuffer }

export type PlaylistCommand =
  | { type: 'addLibraries'; files: File[]; bootstrap?: { module: WebAssembly.Module; hostUrl: string } }
  | { type: 'appendSongFiles'; library: number; files: File[] }
  | { type: 'appendSongExpression'; library: number; source: string }
  | { type: 'removeLibrary'; library: number }
  | { type: 'removeSongs'; songs: Selection[] }
  | ({ type: 'selectSong' } & Selection);

export type Command = PlaylistCommand | InstrumentCommand
  | { type: 'play' | 'pause' | 'synth' }
  | ({ type: 'recordStart'; video: boolean; duration: number; fillDuration: boolean } & Selection)
  | { type: 'recordFrame' | 'recordStop' }
  | { type: 'configure'; settings: Settings }
  | { type: 'waveformWidth'; width: number }
  | { type: 'setChannel'; action: ChannelAction; index: number }
  | ({ type: 'channelSlot'; index: number; objectId: number; name: string } & SlotAction)
  | { type: 'unwatchChannelSlot'; watchId: number }
  | { type: 'pianoNote'; channel: number; note: PianoNote }
  | { type: 'stepTrack'; index: number; delta: -1 | 1; emit: boolean }
  | { type: 'jumpTrack'; index: number; position: number; emit: boolean }
  | { type: 'closeTrack'; index: number }
  | { type: 'watchEventErrors' | 'clearEventErrors' }
  | { type: 'attachAudio'; epoch: number; port: MessagePort; deviceRate: number };

export type Request = Command & { sessionId: number; requestId: number };

export interface State {
  phase: Phase;
  ended: boolean;
  draining: boolean;
  selection: Selection | null;
  settings: Settings;
}

export type WorkerMessage = { sessionId: number } & (
  | InstrumentMessage
  | ({ type: 'state'; requestId: number | null; audio: 'keep' | 'replace' | 'detach'; epoch?: number;
       playlist?: PlaylistUpdate; snapshot?: Snapshot } & State)
  | { type: 'error'; requestId: number | null; reason: string; epoch?: number }
  | { type: 'eventErrors'; count: number; list?: { view: number; reset: boolean; messages: string[] } }
  | { type: 'channelSlot'; requestId: number; result: SlotResult }
  | { type: 'snapshot'; epoch: number; frame: number; snapshot: Snapshot }
  | { type: 'recordFrame'; requestId: number; start: number; pcm: Float32Array<ArrayBuffer>; done: boolean; snapshot?: Snapshot }
  | { type: 'health'; epoch: number; sourceFrame: number; underrunFrames: number; peak: number; actualFps: number }
);

export type AudioIn =
  | { type: 'pcm'; start: number; frames: number; buffer: ArrayBuffer }
  | { type: 'start' }
  | { type: 'eos'; end: number };
export type AudioOut =
  | { type: 'pull'; deviceFrames: number; underrunFrames: number; peak: number }
  | { type: 'recycle'; buffer: ArrayBuffer }
  | { type: 'drained' };

export function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
