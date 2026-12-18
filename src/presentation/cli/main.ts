import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { initialOptions } from '../../application/contract.js';
import { MissingModelResources } from '../../application/models.js';
import { Segmenter } from '../../domain/audio.js';
import { defaultPrecision, directions, isDirectionId, isPrecision } from '../../domain/directions.js';
import { readWav } from '../../infrastructure/audio/wav.js';
import { defaultModelRoot } from '../../infrastructure/models/resources.js';
import { monotonicMs } from './clock.js';
import { run } from './run.js';

const help = `AI Talk — консольный прогон

npm run console -- --wav <запись.wav> --direction <en-ru|ru-en>
npm run console -- --segments <запись.wav>
npm run console -- --reference <фрагменты.txt> --direction <en-ru|ru-en> [--stream-probe]

--precision <fp32|int8>  Режим моделей, по умолчанию ${defaultPrecision.toUpperCase()}
--models <каталог>       Каталог локальных моделей
--threads <число>       Потоки CPU внутри операции, по умолчанию 4
--warmup-wav <файл>      Короткая реплика для прогрева перед подачей записи (до 30 с)
--timing                 Вывести время подачи каждого блока для замеров
--silence-ms <число>     Пауза до закрытия фрагмента, по умолчанию 1000
--max-fragment-ms <число> Максимальный фрагмент, по умолчанию 12000
--draft-ms <число>       Интервал запроса черновика, по умолчанию 2000
--speech-rms <число>     Порог детектора уровня, по умолчанию 0.01
--backlog-ms <число>     Защитный предел ожидающего аудио, по умолчанию 60000

Для WAV требуется моно, 16 кГц, PCM16 или float32. Ctrl+C прекращает подачу с обработкой хвоста.
Эталон: UTF-8, один речевой фрагмент на непустую строку.`;

function frameMs(value: string | undefined, fallback: number, name: string, max = Infinity): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 20 || parsed > max || parsed % 20 !== 0) {
    throw new Error(`${name}: ожидается положительное число миллисекунд, кратное 20 (максимум ${max === Infinity ? 'не задан' : max}).`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      wav: { type: 'string' },
      segments: { type: 'string' },
      reference: { type: 'string' },
      direction: { type: 'string' },
      precision: { type: 'string' },
      models: { type: 'string' },
      threads: { type: 'string' },
      'warmup-wav': { type: 'string' },
      timing: { type: 'boolean' },
      'stream-probe': { type: 'boolean' },
      'silence-ms': { type: 'string' },
      'max-fragment-ms': { type: 'string' },
      'draft-ms': { type: 'string' },
      'speech-rms': { type: 'string' },
      'backlog-ms': { type: 'string' },
    },
  });
  if (values.help || process.argv.length === 2) {
    console.log(help);
    return;
  }
  if ([values.wav, values.segments, values.reference].filter(Boolean).length !== 1) {
    throw new Error('Укажите ровно один режим: --wav, --segments или --reference.');
  }
  const pipeline = {
    silenceMs: frameMs(values['silence-ms'], initialOptions.silenceMs, '--silence-ms'),
    maxFragmentMs: frameMs(values['max-fragment-ms'], initialOptions.maxFragmentMs, '--max-fragment-ms', 30_000),
    draftIntervalMs: frameMs(values['draft-ms'], initialOptions.draftIntervalMs, '--draft-ms'),
    speechRms: Number(values['speech-rms'] ?? initialOptions.speechRms),
    backlogMs: Number(values['backlog-ms'] ?? initialOptions.backlogMs),
  };
  if (!(pipeline.speechRms > 0 && pipeline.speechRms <= 1)) throw new Error('--speech-rms: ожидается число в диапазоне (0, 1].');
  if (!Number.isSafeInteger(pipeline.backlogMs) || pipeline.backlogMs < pipeline.maxFragmentMs) {
    throw new Error('--backlog-ms: предел должен быть не меньше максимальной длительности фрагмента.');
  }
  if (values.segments) {
    const segmenter = new Segmenter(pipeline, ({ fragmentId, startSample, endSample }) => {
      console.log(JSON.stringify({ fragmentId, startSample, endSample }));
    }, () => {});
    for await (const samples of readWav(values.segments)) segmenter.push(samples, 0);
    segmenter.finish();
    return;
  }
  const direction = values.direction ?? '';
  const precision = values.precision ?? defaultPrecision;
  if (!isDirectionId(direction)) throw new Error('Укажите --direction en-ru или ru-en.');
  if (!isPrecision(precision)) throw new Error('--precision: укажите fp32 или int8.');
  const threads = Number(values.threads ?? 4);
  if (!Number.isSafeInteger(threads) || threads < 1) throw new Error('--threads: ожидается положительное целое число.');
  const models = resolve(values.models ?? defaultModelRoot());

  if (values.reference) {
    const { TransformersModels } = await import('../../infrastructure/models/transformers.js');
    const model = new TransformersModels(models, threads);
    const input = createReadStream(values.reference, { encoding: 'utf8' });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      let index = 0;
      for await (const line of lines) {
        const text = line.trim();
        if (!text) continue;
        const chunks: string[] = [];
        let startedAtMs = 0;
        let firstWordsMs: number | undefined;
        let wordChunks = 0;
        const plain = await model.translateReference(directions[direction], precision, text);
        if (values['stream-probe']) {
          startedAtMs = monotonicMs();
          const streamed = await model.translateReference(directions[direction], precision, text, chunk => {
            if (!chunk) return;
            const elapsedMs = monotonicMs() - startedAtMs;
            if (chunk.trim()) {
              firstWordsMs ??= elapsedMs;
              wordChunks++;
            }
            chunks.push(chunk);
            console.log(JSON.stringify({ type: 'words', index: index + 1, elapsedMs, chunk }));
          });
          console.log(JSON.stringify({
            type: 'stream-probe', index: index + 1, firstWordsMs, totalMs: monotonicMs() - startedAtMs,
            chunks: wordChunks, sameAsWithoutStreaming: streamed === plain, matchesFinal: chunks.join('').trim() === streamed.trim(),
          }));
        }
        console.log(JSON.stringify({ type: 'reference', index: ++index, original: text, translation: plain }));
      }
    } finally {
      lines.close();
      input.destroy();
      await model.dispose();
    }
    return;
  }
  const ok = await run({
    wav: values.wav!, warmupWav: values['warmup-wav'], models, direction, precision, threads, pipeline,
    timing: values.timing ?? false,
  });
  if (!ok) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  if (error instanceof MissingModelResources) {
    console.error('Подготовьте модели: npm run prepare:models (для INT8 добавьте -- --precision int8).', ...error.resources);
  } else {
    console.error(error instanceof Error ? error.message : 'Не удалось запустить консоль.');
  }
  process.exitCode = 1;
}
