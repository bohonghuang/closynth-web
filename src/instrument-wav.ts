/** Encode interleaved raw instrument samples as little-endian 16-bit PCM. */
export function encodeInstrumentWav(chunks: readonly Float32Array<ArrayBuffer>[], rate: number, channels: number): ArrayBuffer {
  if (channels !== 1 && channels !== 2) throw new RangeError('WAV requires one or two channels');
  const blockAlign = channels * 2;
  const byteRate = rate * blockAlign;
  if (!Number.isInteger(rate) || rate <= 0 || byteRate > 0xffffffff) throw new RangeError('Invalid WAV sample rate');

  let samples = 0;
  for (const chunk of chunks) samples += chunk.length;
  const dataBytes = samples * 2;
  if (samples % channels !== 0) throw new RangeError('WAV samples must make up whole frames');
  if (dataBytes > 0xffffffff - 36) throw new RangeError('Instrument audio is too large for a WAV file');

  const bytes = new ArrayBuffer(44 + dataBytes);
  const wav = new DataView(bytes);
  const writeTag = (offset: number, tag: string) => {
    for (let i = 0; i < 4; i++) wav.setUint8(offset + i, tag.charCodeAt(i));
  };
  writeTag(0, 'RIFF');
  wav.setUint32(4, 36 + dataBytes, true);
  writeTag(8, 'WAVE');
  writeTag(12, 'fmt ');
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, channels, true);
  wav.setUint32(24, rate, true);
  wav.setUint32(28, byteRate, true);
  wav.setUint16(32, blockAlign, true);
  wav.setUint16(34, 16, true);
  writeTag(36, 'data');
  wav.setUint32(40, dataBytes, true);

  let offset = 44;
  for (const chunk of chunks) {
    for (const sample of chunk) {
      const clamped = Math.max(-1, Math.min(1, sample));
      wav.setInt16(offset, Math.round(clamped * (clamped < 0 ? 0x8000 : 0x7fff)), true);
      offset += 2;
    }
  }
  return bytes;
}
