/// <reference lib="es2024.promise" />
import { AdtsOutputFormat, AudioSample, AudioSampleSource, BufferTarget, canEncodeVideo, CanvasSource, FlacOutputFormat,
  MkvOutputFormat, Mp4OutputFormat, OggOutputFormat, Output, WavOutputFormat, WebMOutputFormat,
  type AudioCodec, type OutputFormat, type VideoCodec } from 'mediabunny';
import type { WorkerMessage } from './protocol.ts';
import { recordingFps } from './recording-source.ts';
import { viewportCapture } from './viewport-capture.ts';

export type RecordingFrame = Extract<WorkerMessage, { type: 'recordFrame' }>;
const formats = { mkv: MkvOutputFormat, mp4: Mp4OutputFormat, webm: WebMOutputFormat, wav: WavOutputFormat };
interface RecordingOptions {
  container: keyof typeof formats | 'auto';
  duration: number;
  sampleRate: number;
  audio: { codec: AudioCodec; bitrate: number };
  video?: VideoOptions;
}
interface VideoOptions {
  codec: VideoCodec | 'auto';
  bitrate: number;
  width: number;
  height: number;
  dpi: number;
}

export function recordingOptions(form: HTMLFormElement): RecordingOptions {
  const fields = new FormData(form);
  const video = fields.has('video');
  const height = Number(fields.get('height'));
  const sampleRate = Number(fields.get('sampleRate'));
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) {
    throw new Error('Sample rate must be a whole number from 8000 to 96000 Hz.');
  }
  const duration = Number(fields.get('duration'));
  if (!Number.isInteger(duration) || duration < 1 || !Number.isSafeInteger(duration * sampleRate)) {
    throw new Error('Enter a valid duration in whole seconds (at least 1).');
  }
  const dpi = Number(fields.get('dpi'));
  if (video && (!Number.isFinite(dpi) || dpi < 24 || dpi > 600)) throw new Error('DPI must be between 24 and 600.');
  return {
    container: fields.get('container') as RecordingOptions['container'], duration, sampleRate,
    audio: { codec: fields.get('audioCodec') as AudioCodec, bitrate: Number(fields.get('audioBitrate')) * 1000 },
    video: video ? { codec: fields.get('videoCodec') as VideoOptions['codec'], bitrate: Number(fields.get('videoBitrate')) * 1000,
      width: 2 * Math.round(height * 8 / 9), height, dpi } : undefined,
  };
}

async function videoEncoder(format: OutputFormat, { codec, width, height, bitrate }: VideoOptions, signal: AbortSignal) {
  const ordinary: VideoCodec[] = ['avc', 'vp8', 'vp9', 'av1', 'hevc'];
  const candidates = codec === 'auto' ? ordinary.filter(item => format.getSupportedCodecs().includes(item)) : [codec];
  for (const hardwareAcceleration of ['prefer-hardware', 'no-preference'] as const) {
    for (const candidate of candidates) {
      signal.throwIfAborted();
      const config = { bitrate, hardwareAcceleration, latencyMode: 'realtime' } as const;
      if (await canEncodeVideo(candidate, { ...config, width, height, frameRate: recordingFps })) {
        return { codec: candidate, ...config };
      }
    }
  }
  throw new Error(`No ${codec === 'auto' ? format.fileExtension : codec} video encoder is available for ${width}×${height} at ${bitrate / 1000} kb/s.`);
}

export function automaticFormat(video: VideoCodec | undefined, audio: AudioCodec): OutputFormat {
  if (!video) {
    if (audio === 'aac') return new AdtsOutputFormat();
    if (audio === 'flac') return new FlacOutputFormat();
    if (audio === 'opus') return new OggOutputFormat();
    if (audio === 'pcm-s16') return new WavOutputFormat();
  }
  if (video === 'avc' && audio === 'aac') return new Mp4OutputFormat();
  if ((video === 'vp8' || video === 'vp9') && audio === 'opus') return new WebMOutputFormat();
  return new MkvOutputFormat();
}

export async function recordViewport(app: HTMLElement, options: RecordingOptions, signal: AbortSignal,
                                     next: () => Promise<RecordingFrame>, progress: (percent: number) => void) {
  const { container, duration, sampleRate, audio: audioOptions, video: videoOptions } = options;
  const explicit = container === 'auto' ? undefined : new formats[container]();
  const encoding = videoOptions && await videoEncoder(explicit ?? new MkvOutputFormat(), videoOptions, signal);
  signal.throwIfAborted();
  const format = explicit ?? automaticFormat(encoding?.codec, audioOptions.codec);
  const target = new BufferTarget();
  const output = new Output({ format, target });
  const { codec, bitrate } = audioOptions;
  const audio = new AudioSampleSource(codec === 'pcm-s16' ? { codec } : { codec, bitrate });
  output.addAudioTrack(audio);
  const capture = videoOptions && viewportCapture(app, videoOptions.width, videoOptions.height, videoOptions.dpi);
  const cancel = () => { void output.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let finished = false;
  try {
    const video = capture && encoding && new CanvasSource(capture.canvas, encoding);
    if (video) output.addVideoTrack(video, { frameRate: recordingFps });
    await output.start();
    const frames = video ? duration * recordingFps : duration;
    for (let frame = 0; frame < frames; frame++) {
      signal.throwIfAborted();
      const { start, pcm, snapshot } = await next();
      signal.throwIfAborted();
      // The worker renders directly at this rate. Do not resample or relabel its PCM.
      const sample = new AudioSample({ data: pcm, format: 'f32', sampleRate, numberOfChannels: 2, timestamp: start / sampleRate });
      try {
        if (capture && (frame === 0 || snapshot)) await capture.paint(signal);
        const packets = [audio.add(sample)];
        if (video) packets.push(video.add(frame / recordingFps, 1 / recordingFps));
        await Promise.all(packets);
      } finally { sample.close(); }
      progress(Math.floor((frame + 1) * 100 / frames));
    }
    signal.throwIfAborted();
    await output.finalize();
    signal.throwIfAborted();
    const extension = format instanceof OggOutputFormat && codec === 'opus' ? '.opus' : format.fileExtension;
    const blob = new Blob([target.buffer!], { type: format.mimeType });
    finished = true;
    return { blob, extension, capture };
  } catch (error) {
    await output.cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (!finished) capture?.close();
  }
}
