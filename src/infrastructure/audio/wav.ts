import { open, type FileHandle } from 'node:fs/promises';
import { SAMPLE_RATE } from '../../domain/audio.js';

async function readAt(file: FileHandle, size: number, position: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await file.read(buffer, offset, size - offset, position + offset);
    if (!bytesRead) throw new Error('Файл WAV закончился раньше заявленного размера.');
    offset += bytesRead;
  }
  return buffer;
}

export async function* readWav(path: string, blockSamples = SAMPLE_RATE / 10): AsyncGenerator<Float32Array> {
  const file = await open(path, 'r');
  try {
    const header = await readAt(file, 12, 0);
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('Ожидается WAV (RIFF).');
    }
    const end = header.readUInt32LE(4) + 8;
    if (end > (await file.stat()).size) throw new Error('Файл WAV обрезан.');
    let format: { bytes: number; float: boolean } | undefined;
    let data: { position: number; size: number } | undefined;
    for (let offset = 12; offset + 8 <= end;) {
      const chunk = await readAt(file, 8, offset);
      const name = chunk.toString('ascii', 0, 4);
      const size = chunk.readUInt32LE(4);
      const position = offset + 8;
      offset = position + size + size % 2;
      if (offset > end) throw new Error('Некорректный блок WAV.');
      if (name === 'fmt ' && !format) {
        if (size < 16) throw new Error('Некорректный формат WAV.');
        const info = await readAt(file, Math.min(size, 40), position);
        const tag = info.readUInt16LE(0);
        const bits = info.readUInt16LE(14);
        const alignment = info.readUInt16LE(12);
        const subtype = tag === 0xfffe && info.length === 40 && info.readUInt16LE(16) >= 22 &&
          info.toString('hex', 26, 40) === '000000001000800000aa00389b71' ? info.readUInt16LE(24) : tag;
        const float = subtype === 3 && bits === 32;
        const integer = subtype === 1 && bits === 16;
        if (info.readUInt16LE(2) !== 1 || info.readUInt32LE(4) !== SAMPLE_RATE ||
            alignment !== bits / 8 || (!integer && !float)) {
          throw new Error('Ожидается WAV: моно, 16 кГц, PCM16 или float32.');
        }
        format = { bytes: alignment, float };
      }
      if (name === 'data' && !data) data = { position, size };
      if (format && data) break;
    }
    if (!format || !data || data.size % format.bytes !== 0 || data.size === 0) {
      throw new Error('В WAV нет корректного блока аудио.');
    }
    for (let offset = 0; offset < data.size;) {
      const size = Math.min(blockSamples * format.bytes, data.size - offset);
      const buffer = await readAt(file, size, data.position + offset);
      const samples = new Float32Array(size / format.bytes);
      for (let index = 0; index < samples.length; index++) {
        const position = index * format.bytes;
        const sample = format.float ? buffer.readFloatLE(position) : buffer.readInt16LE(position) / 32768;
        samples[index] = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
      }
      offset += size;
      yield samples;
    }
  } finally {
    await file.close();
  }
}
