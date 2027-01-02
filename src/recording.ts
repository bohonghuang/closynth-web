/// <reference lib="es2024.promise" />
import { AdtsOutputFormat, AudioSample, AudioSampleSource, BufferTarget, canEncodeVideo, CanvasSource, FlacOutputFormat,
  MkvOutputFormat, Mp4OutputFormat, OggOutputFormat, Output, WavOutputFormat, WebMOutputFormat,
  type AudioCodec, type OutputFormat, type VideoCodec } from 'mediabunny';
import type { Settings, WorkerMessage } from './protocol.ts';
import { viewportCapture } from './viewport-capture.ts';

export type RecordingFrame = Extract<WorkerMessage, { type: 'recordFrame' }>;
const formats = { mkv: MkvOutputFormat, mp4: Mp4OutputFormat, webm: WebMOutputFormat };
interface RecordingOptions {
  container: keyof typeof formats | 'auto';
  duration: number;
  fadeInSeconds: number;
  fadeOutSeconds: number;
  sampleRate: number;
  fps: number;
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

export function recordingOptions(form: HTMLFormElement, { sampleRate, fps }: Settings): RecordingOptions {
  if (!form.reportValidity()) throw new Error('Check the highlighted export settings.');
  const fields = new FormData(form);
  const video = fields.has('video');
  const duration = Number(fields.get('hours')) * 3600 + Number(fields.get('minutes')) * 60 + Number(fields.get('seconds'));
  if (duration < 1) throw new Error('Enter a duration of at least one second.');
  return {
    container: fields.get('container') as RecordingOptions['container'], duration, sampleRate, fps,
    fadeInSeconds: Math.min(duration, Number(fields.get('fadeInSeconds'))),
    fadeOutSeconds: Math.min(duration, Number(fields.get('fadeOutSeconds'))),
    audio: { codec: fields.get('audioCodec') as AudioCodec, bitrate: Number(fields.get('audioBitrate')) * 1000 },
    video: video ? { codec: fields.get('videoCodec') as VideoOptions['codec'], bitrate: Number(fields.get('videoBitrate')) * 1000,
      width: Number(fields.get('width')), height: Number(fields.get('height')), dpi: Number(fields.get('dpi')) } : undefined,
  };
}

function preferredVideoContainer(video: VideoCodec, audio: AudioCodec): 'mp4' | 'webm' | undefined {
  if (audio === 'aac' && (video === 'avc' || video === 'hevc' || video === 'av1')) return 'mp4';
  if ((audio === 'opus' || audio === 'vorbis') && (video === 'vp8' || video === 'vp9' || video === 'av1')) return 'webm';
}

async function videoEncoder(format: OutputFormat | undefined, audio: AudioCodec,
                            { codec, width, height, bitrate }: VideoOptions, fps: number, signal: AbortSignal) {
  const ordinary: VideoCodec[] = ['avc', 'vp8', 'vp9', 'av1', 'hevc'];
  const supported = format?.getSupportedCodecs();
  let groups: VideoCodec[][];
  if (codec !== 'auto') groups = [[codec]];
  else if (supported) groups = [ordinary.filter(item => supported.includes(item))];
  else {
    const preferred: VideoCodec[] = [], fallback: VideoCodec[] = [];
    for (const item of ordinary) (preferredVideoContainer(item, audio) ? preferred : fallback).push(item);
    groups = [preferred, fallback];
  }
  for (const candidates of groups) {
    for (const hardwareAcceleration of ['prefer-hardware', 'no-preference'] as const) {
      const config = { bitrate, hardwareAcceleration, latencyMode: 'realtime' } as const;
      for (const candidate of candidates) {
        signal.throwIfAborted();
        if (await canEncodeVideo(candidate, { ...config, width, height, frameRate: fps })) {
          return { codec: candidate, ...config };
        }
      }
    }
  }
  throw new Error(`No ${codec === 'auto' ? format?.fileExtension ?? 'compatible' : codec} video encoder is available for ${width}×${height} at ${bitrate / 1000} kb/s.`);
}

export function automaticFormat(video: VideoCodec | undefined, audio: AudioCodec): OutputFormat {
  if (!video) {
    if (audio === 'aac') return new AdtsOutputFormat();
    if (audio === 'flac') return new FlacOutputFormat();
    if (audio === 'opus') return new OggOutputFormat();
    if (audio === 'pcm-s16') return new WavOutputFormat();
  } else {
    const container = preferredVideoContainer(video, audio);
    if (container) return new formats[container]();
  }
  return new MkvOutputFormat();
}

export async function recordViewport(app: HTMLElement, options: RecordingOptions, signal: AbortSignal,
                                     next: () => Promise<RecordingFrame>, progress: (percent: number) => void) {
  const { container, duration, fadeInSeconds, fadeOutSeconds, sampleRate, fps, audio: audioOptions, video: videoOptions } = options;
  const explicit = container === 'auto' ? undefined : new formats[container]();
  const encoding = videoOptions && await videoEncoder(explicit, audioOptions.codec, videoOptions, fps, signal);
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
  try {
    const video = capture && encoding && new CanvasSource(capture.canvas, encoding);
    // A fixed frame rate in the container would snap PCM-aligned timestamps back to the nominal FPS grid.
    if (video) output.addVideoTrack(video);
    await output.start();
    const limit = duration * sampleRate;
    const fadeInEnd = fadeInSeconds * sampleRate;
    // An early song end cuts the export, not the fade envelope anchored to the requested limit.
    const fadeOutStart = limit - fadeOutSeconds * sampleRate;
    const last = limit - 1;
    const fadeInGain = (position: number) => position / fadeInEnd;
    const fadeOutGain = (position: number) => (last - position) / (last - fadeOutStart);
    for (;;) {
      signal.throwIfAborted();
      const { start, pcm, done } = await next();
      signal.throwIfAborted();
      if (!pcm.length) break;
      // The worker renders directly at this rate. Do not resample or relabel its PCM.
      const timestamp = start / sampleRate;
      const sampleCount = pcm.length / 2;
      const end = start + sampleCount;
      for (let position = start; position < Math.min(end, fadeInEnd); position++) {
        const i = (position - start) * 2;
        const gain = fadeInGain(position);
        pcm[i] *= gain;
        pcm[i + 1] *= gain;
      }
      if (fadeOutSeconds && end > fadeOutStart) {
        for (let position = Math.max(start, fadeOutStart + 1); position < end; position++) {
          const i = (position - start) * 2;
          const gain = fadeOutGain(position);
          pcm[i] *= gain;
          pcm[i + 1] *= gain;
        }
      }
      const sample = new AudioSample({ data: pcm, format: 'f32', sampleRate, numberOfChannels: 2, timestamp });
      try {
        if (capture && video) {
          let gain = start < fadeInEnd ? fadeInGain(start) : 1;
          if (fadeOutSeconds) {
            // The last picture is held until the end; land on black without adding a frame.
            if (end === limit) gain = 0;
            else if (start > fadeOutStart) gain *= fadeOutGain(start);
          }
          await capture.paint(signal, 1 - gain);
          await Promise.all([audio.add(sample), video.add(timestamp, sampleCount / sampleRate)]);
        } else await audio.add(sample);
      } finally { sample.close(); }
      progress(done ? 100 : Math.floor(end * 100 / limit));
      if (done || end >= limit) break;
    }
    signal.throwIfAborted();
    await output.finalize();
    signal.throwIfAborted();
    const extension = format instanceof OggOutputFormat && codec === 'opus' ? '.opus' : format.fileExtension;
    return { blob: new Blob([target.buffer!], { type: format.mimeType }), extension };
  } catch (error) {
    await output.cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    capture?.close();
  }
}
