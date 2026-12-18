import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { EngineCommand, EngineEvent, PipelineOptions, QueueState, StopReason } from '../../application/contract.js';
import { SAMPLE_RATE } from '../../domain/audio.js';
import { defaultPrecision, type DirectionId, type Precision } from '../../domain/directions.js';
import { playWav } from '../../infrastructure/audio/playback.js';
import { SessionResults } from '../results.js';
import { monotonicMs } from './clock.js';

export interface RunOptions {
  wav: string;
  warmupWav?: string;
  models: string;
  direction: DirectionId;
  precision: Precision;
  threads: number;
  pipeline: PipelineOptions;
  timing: boolean;
}

type Command<T = EngineCommand> = T extends EngineCommand ? Omit<T, 'sessionId'> : never;
const seconds = (samples: number) => samples / SAMPLE_RATE;
const write = (value: object) => console.log(JSON.stringify(value));

export async function run(options: RunOptions): Promise<boolean> {
  const sessionId = randomUUID();
  const results = new SessionResults(sessionId);
  const args = [options.models, String(options.threads)];
  if (options.warmupWav) args.push(options.warmupWav);
  const worker = fork(fileURLToPath(new URL('./worker.js', import.meta.url)), args, { serialization: 'advanced' });
  const capture = new AbortController();
  let startedAtMs: number | undefined;
  let endedAtMs: number | undefined;
  let queueTimer: NodeJS.Timeout | undefined;
  let sentSamples = 0;
  let state: QueueState = { receivedSamples: 0, finalSamples: 0, bufferedSamples: 0, audioLagSamples: 0 };
  let peakFinal = 0;
  let peakBuffered = 0;
  let maxSendLatenessMs = 0;
  let lastSendAtMs: number | undefined;
  let stopReason: StopReason | undefined;
  let blocksSent = 0;
  const finalLatencies: number[] = [];
  const queueSamples: number[] = [];
  let printedDrafts = 0;
  let engineFailed = false;
  let completed = false;
  let success = false;
  let playback: Promise<void> | undefined;

  function finishCapture(): void {
    if (endedAtMs !== undefined) return;
    clearTimeout(queueTimer);
    endedAtMs = monotonicMs();
    send({ type: 'end', endSample: sentSamples });
  }

  function disconnect(): void {
    if (worker.connected) worker.disconnect();
  }

  function send(command: Command): void {
    if (!worker.connected) return;
    worker.send({ ...command, sessionId }, error => {
      if (error && !completed) disconnect();
    });
  }

  function stop(reason: StopReason): void {
    if (stopReason || endedAtMs !== undefined) return;
    stopReason = reason;
    capture.abort();
    send({ type: 'stop', reason });
    if (!playback) finishCapture();
  }

  const onInterrupt = () => stop('requested');
  process.on('SIGINT', onInterrupt);

  function buffered(): number {
    return state.bufferedSamples + sentSamples - state.receivedSamples;
  }

  function sampleQueue(expectedIndex: number): void {
    if (startedAtMs === undefined || endedAtMs !== undefined) return;
    const elapsedMs = monotonicMs() - startedAtMs;
    const index = Math.max(expectedIndex, Math.floor(elapsedMs / 1000));
    queueSamples[index] = state.finalSamples;
    write({
      type: 'queue', index, elapsedMs, finalSeconds: seconds(state.finalSamples),
      bufferedSeconds: seconds(buffered()), audioLagSeconds: seconds(state.audioLagSamples),
      inTransitSeconds: seconds(sentSamples - state.receivedSamples),
      sentSamples, lastSendAtMs: lastSendAtMs === undefined ? null : lastSendAtMs - startedAtMs,
    });
    const nextAtMs = startedAtMs + (index + 1) * 1000;
    queueTimer = setTimeout(() => sampleQueue(index + 1), Math.max(1, Math.ceil(nextAtMs - monotonicMs())));
  }

  function startPlayback(): void {
    const start = monotonicMs();
    startedAtMs = start;
    write({
      type: 'configuration', direction: options.direction, precision: options.precision, threads: options.threads,
      warmup: Boolean(options.warmupWav), pipeline: options.pipeline,
    });
    sampleQueue(0);
    playback = playWav(options.wav, start, monotonicMs, capture.signal, (offset, samples, scheduledAtMs) => {
      const actualAtMs = monotonicMs();
      lastSendAtMs = actualAtMs;
      maxSendLatenessMs = Math.max(maxSendLatenessMs, actualAtMs - scheduledAtMs);
      blocksSent++;
      sentSamples += samples.length;
      send({ type: 'pcm', offset, samples });
      if (options.timing) write({
        type: 'send-time', offset, endSample: sentSamples,
        scheduledMs: scheduledAtMs - start, actualMs: actualAtMs - start,
      });
      peakBuffered = Math.max(peakBuffered, buffered());
      if (seconds(buffered()) * 1000 >= options.pipeline.backlogMs) stop('overload');
    }).catch(error => {
      const detail = error instanceof Error ? ` ${error.message}` : '';
      console.error(`Ошибка чтения WAV.${detail} Движок обработает уже принятый звук.`);
      stop('source-lost');
    }).finally(finishCapture);
  }

  function handle(event: EngineEvent): void {
    if (event.sessionId !== sessionId || completed) return;
    if (results.accept(event)) {
      const at = monotonicMs();
      let latencyMs: number | undefined;
      if (event.type === 'draft') printedDrafts++;
      if (event.type === 'final' && event.pair) {
        latencyMs = at - event.lastBlockAtMs;
        finalLatencies.push(latencyMs);
      }
      const { sessionId: _, lastBlockAtMs, ...result } = event;
      write({ ...result, elapsedMs: at - (startedAtMs ?? at), latencyMs });
      return;
    }
    switch (event.type) {
      case 'preparing':
        console.error('Подготавливаем модели…');
        break;
      case 'ready':
        if (!capture.signal.aborted) startPlayback();
        break;
      case 'draining':
        if (event.reason === 'overload') console.error('Перегрузка: останавливаем подачу записи.');
        console.error('Обрабатываем остаток…');
        break;
      case 'stop-capture':
        stop(event.reason);
        break;
      case 'progress':
        state = event;
        peakFinal = Math.max(peakFinal, event.finalSamples);
        peakBuffered = Math.max(peakBuffered, buffered());
        break;
      case 'closed':
        write({ type: 'closed', fragmentId: event.fragmentId, startSample: event.startSample, endSample: event.endSample });
        break;
      case 'error':
        engineFailed = true;
        capture.abort();
        console.error(`Сбой обработки (${event.stage}).`, ...(event.missingResources ?? []));
        if (event.missingResources?.length) {
          const mode = options.precision === defaultPrecision ? '' : ` -- --precision ${options.precision}`;
          console.error(`Подготовьте модели: npm run prepare:models${mode}`);
        }
        break;
      case 'start-rejected':
        console.error('Недопустимые параметры сессии.');
        completed = true;
        disconnect();
        break;
      case 'complete': {
        completed = true;
        capture.abort();
        clearTimeout(queueTimer);
        const at = monotonicMs();
        const sorted = finalLatencies.sort((a, b) => a - b);
        const middle = Math.floor(sorted.length / 2);
        const median = sorted.length ? (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[middle]) / 2 : null;
        const reason = engineFailed ? 'engine-error' : stopReason ?? 'eof';
        const firstMinute = meanMinute(queueSamples, 0);
        const lastMinute = meanMinute(queueSamples, 4);
        const growth = reason === 'eof' && !event.incomplete && sentSamples === 300 * SAMPLE_RATE &&
          firstMinute !== null && lastMinute !== null ? lastMinute - firstMinute : null;
        write({
          type: 'summary', reason, incomplete: event.incomplete,
          sentSamples, blocksSent, maxSendLatenessMs,
          finalPairs: sorted.length, drafts: printedDrafts, medianFinalMs: median,
          maxFinalMs: sorted.at(-1) ?? null, peakFinalSeconds: seconds(peakFinal),
          peakBufferedSeconds: seconds(peakBuffered), tailMs: endedAtMs === undefined ? null : at - endedAtMs,
          firstMinuteFinalSeconds: firstMinute, fifthMinuteFinalSeconds: lastMinute, queueGrowthSeconds: growth,
        });
        success = !event.incomplete && (reason === 'eof' || reason === 'requested');
        disconnect();
        break;
      }
    }
  }

  try {
    await new Promise<void>(resolve => {
      worker.on('message', value => handle(value as EngineEvent));
      worker.once('error', () => {
        if (!completed) console.error('Не удалось запустить процесс обработки.');
        disconnect();
        resolve();
      });
      worker.once('exit', code => {
        if (!completed || code !== 0) {
          console.error('Процесс обработки завершился со сбоем.');
          success = false;
        }
        resolve();
      });
      send({
        type: 'start', direction: options.direction, precision: options.precision, options: options.pipeline,
      });
    });
    return success;
  } finally {
    capture.abort();
    clearTimeout(queueTimer);
    process.off('SIGINT', onInterrupt);
    await playback;
  }
}

function meanMinute(samples: readonly number[], minute: number): number | null {
  const window = samples.slice(minute * 60, (minute + 1) * 60).filter(value => value !== undefined);
  return window.length === 60 ? seconds(window.reduce((total, value) => total + value, 0) / 60) : null;
}
