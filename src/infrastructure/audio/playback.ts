import { setTimeout as sleep } from 'node:timers/promises';
import { SAMPLE_RATE } from '../../domain/audio.js';
import { readWav } from './wav.js';

export async function playWav(
  path: string, startMs: number, now: () => number, signal: AbortSignal,
  accept: (offset: number, samples: Float32Array, scheduledAtMs: number) => void,
): Promise<void> {
  let offset = 0;
  for await (const samples of readWav(path)) {
    if (signal.aborted) break;
    const scheduledAtMs = startMs + (offset + samples.length) * 1000 / SAMPLE_RATE;
    try {
      while (now() < scheduledAtMs) {
        await sleep(Math.max(1, scheduledAtMs - now()), undefined, { signal });
      }
    } catch (error) {
      if (signal.aborted) break;
      throw error;
    }
    if (signal.aborted) break;
    accept(offset, samples, scheduledAtMs);
    offset += samples.length;
  }
}
