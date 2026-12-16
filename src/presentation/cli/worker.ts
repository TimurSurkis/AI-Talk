import { Engine } from '../../application/engine.js';
import type { EngineCommand } from '../../application/contract.js';
import type { ModelProvider } from '../../application/models.js';
import { SAMPLE_RATE } from '../../domain/audio.js';
import { readWav } from '../../infrastructure/audio/wav.js';
import { TransformersModels } from '../../infrastructure/models/transformers.js';
import { monotonicMs } from './clock.js';

const [, , root, threads, warmupWav] = process.argv;
const models = new TransformersModels(root, Number(threads));
const provider: ModelProvider = {
  async prepare(direction, precision) {
    const kit = await models.prepare(direction, precision);
    if (warmupWav) {
      const reader = readWav(warmupWav, SAMPLE_RATE * 30 + 1);
      try {
        const { value: samples } = await reader.next();
        if (!samples || samples.length > SAMPLE_RATE * 30) throw new Error('Invalid warmup WAV duration');
        const text = (await kit.recognize(samples, direction.recognitionLanguage)).trim();
        if (!text) throw new Error('Warmup WAV has no recognized speech');
        await kit.translate(text, direction.source, direction.target);
      } finally {
        await reader.return(undefined);
      }
    }
    return kit;
  },
};

let active = false;
const engine = new Engine(provider, monotonicMs, event => {
  if (event.type === 'preparing') active = true;
  if (event.type === 'complete') active = false;
  if (process.connected) process.send?.(event, undefined, {}, () => {});
});

process.on('message', message => engine.receive(message as EngineCommand));
// On Windows the console can deliver Ctrl+C to both processes; only the parent stops capture.
process.on('SIGINT', () => {});
process.once('disconnect', () => {
  if (active) process.exit(1);
  void models.dispose().catch(() => { process.exitCode = 1; });
});
