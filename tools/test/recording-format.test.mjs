import assert from 'node:assert/strict';
import { test } from 'node:test';
import { automaticFormat } from '../../src/recording.ts';

for (const [video, audio, extension] of [
  ['avc', 'aac', '.mp4'], ['hevc', 'aac', '.mp4'], ['av1', 'aac', '.mp4'],
  ['vp8', 'opus', '.webm'], ['vp9', 'opus', '.webm'], ['av1', 'opus', '.webm'],
  ['vp9', 'vorbis', '.webm'],
  ['hevc', 'opus', '.mkv'], ['vp8', 'aac', '.mkv'], ['av1', 'flac', '.mkv'], ['avc', 'pcm-s16', '.mkv'],
  [undefined, 'aac', '.aac'], [undefined, 'opus', '.ogg'],
  [undefined, 'flac', '.flac'], [undefined, 'pcm-s16', '.wav'],
]) {
  test(`${video ?? 'audio only'} + ${audio} defaults to ${extension}`, () => {
    const format = automaticFormat(video, audio);
    assert.equal(format.fileExtension, extension);
    const supported = format.getSupportedCodecs();
    assert.ok(supported.includes(audio));
    if (video) assert.ok(supported.includes(video));
  });
}
