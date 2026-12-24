/// <reference lib="es2024.promise" />
import { viewportCapture } from './viewport-capture.ts';
import { AudioSample, AudioSampleSource, BufferTarget, Output, VideoSample, VideoSampleSource,
  WebMOutputFormat, canEncodeAudio, canEncodeVideo, QUALITY_HIGH } from 'mediabunny';
import type { WorkerMessage } from './protocol.ts';
import { recordingFps, recordingSeconds } from './recording-source.ts';

export type RecordingFrame = Extract<WorkerMessage, { type: 'recordFrame' }>;

export async function recordViewport(width: number, height: number, sampleRate: number, signal: AbortSignal,
                                     next: () => Promise<RecordingFrame>, progress: (seconds: number) => void) {
  const videoConfig = { codec: 'vp8', bitrate: QUALITY_HIGH } as const;
  const audioConfig = { codec: 'opus', bitrate: 160_000 } as const;
  const audioFormat = { sampleRate: 48_000, numberOfChannels: 2 };
  if (!await canEncodeVideo(videoConfig.codec, { ...videoConfig, width, height }) ||
      !await canEncodeAudio(audioConfig.codec, { ...audioConfig, ...audioFormat })) {
    throw new Error('This browser cannot encode VP8 video and Opus audio at the current viewport size.');
  }
  signal.throwIfAborted();
  const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() });
  const video = new VideoSampleSource(videoConfig);
  const audio = new AudioSampleSource({ ...audioConfig, transform: { sampleRate: audioFormat.sampleRate } });
  output.addVideoTrack(video, { frameRate: recordingFps });
  output.addAudioTrack(audio);
  const capture = viewportCapture(width, height);
  try {
    await output.start();
    progress(0);
    for (let frame = 0; frame < recordingSeconds * recordingFps; frame++) {
      signal.throwIfAborted();
      // The worker round trip yields to the live page. Capture its updated DOM and canvases
      // directly, without waiting for a compositor frame (which may be throttled).
      const { start, pcm } = await next();
      signal.throwIfAborted();
      const image = new VideoSample(await capture(), { timestamp: frame / recordingFps, duration: 1 / recordingFps });
      try { await video.add(image); }
      finally { image.close(); }
      const sample = new AudioSample({ data: pcm, format: 'f32', sampleRate,
        numberOfChannels: audioFormat.numberOfChannels, timestamp: start / sampleRate });
      try { await audio.add(sample); }
      finally { sample.close(); }
      if ((frame + 1) % recordingFps === 0) progress((frame + 1) / recordingFps);
    }
    signal.throwIfAborted();
    await output.finalize();
    return new Blob([output.target.buffer!], { type: 'video/webm' });
  } catch (error) {
    await output.cancel();
    throw error;
  }
}
