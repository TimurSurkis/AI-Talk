import { SAMPLE_RATE, Segmenter, type OpenFragment } from '../domain/audio.js';
import { directions, isDirectionId } from '../domain/directions.js';
import type { EngineCommand, EngineEvent, StopReason, TextPair } from './contract.js';
import { MissingModelResources, type ModelKit, type ModelProvider } from './models.js';

type Start = Extract<EngineCommand, { type: 'start' }>;
type SessionEvent<T = EngineEvent> = T extends EngineEvent ? Omit<T, 'sessionId'> : never;
type FailureStage = Extract<EngineEvent, { type: 'error' }>['stage'];
type DraftJob = { type: 'draft'; fragment: OpenFragment; version: number };
type Job = { type: 'final'; fragment: OpenFragment } | DraftJob;

export class Engine {
  #active?: Session;

  constructor(
    private readonly models: ModelProvider,
    private readonly now: () => number,
    private readonly emit: (event: EngineEvent) => void,
  ) {}

  receive(command: EngineCommand): void {
    if (command.type === 'start') {
      if (this.#active || !isDirectionId(command.direction) || !validOptions(command.options) ||
          !['int8', 'fp32'].includes(command.precision)) {
        this.emit({ type: 'start-rejected', sessionId: command.sessionId });
        return;
      }
      const session = new Session(command, this.models, this.now, event => {
        if (event.type === 'complete') this.#active = undefined;
        this.emit({ ...event, sessionId: command.sessionId });
      });
      this.#active = session;
      void session.prepare();
    } else if (command.sessionId === this.#active?.id) {
      this.#active.receive(command);
    }
  }
}

class Session {
  readonly #segmenter: Segmenter;
  readonly #closed: OpenFragment[] = [];
  readonly #direction;
  #draft?: DraftJob;
  #kit?: ModelKit;
  #busy = true;
  #failed = false;
  #ended = false;
  #stopReason?: StopReason;
  #received = 0;
  #finalSamples = 0;
  #runningFinal?: OpenFragment;

  constructor(
    private readonly start: Start,
    private readonly models: ModelProvider,
    private readonly now: () => number,
    private readonly emit: (event: SessionEvent) => void,
  ) {
    this.#direction = directions[start.direction];
    this.#segmenter = new Segmenter(start.options, fragment => {
      this.#closed.push(fragment);
      this.#finalSamples += fragment.endSample - fragment.startSample;
      this.#draft = undefined;
      const { frames, ...range } = fragment;
      this.emit({ type: 'closed', ...range });
    }, (fragment, version) => {
      this.#draft = { type: 'draft', fragment, version };
    });
  }

  get id(): string {
    return this.start.sessionId;
  }

  async prepare(): Promise<void> {
    this.emit({ type: 'preparing' });
    try {
      this.#kit = await this.models.prepare(this.#direction, this.start.precision);
      if (!this.#failed && !this.#stopReason) this.emit({ type: 'ready' });
    } catch (error) {
      this.#fail('preparation', error);
    } finally {
      this.#busy = false;
      this.#schedule();
    }
  }

  receive(command: Exclude<EngineCommand, Start>): void {
    if (this.#failed || this.#ended) return;
    switch (command.type) {
      case 'stop':
        this.#stop(command.reason);
        break;
      case 'end':
        if (command.endSample !== this.#received) {
          this.#fail('audio');
          break;
        }
        this.#stop('eof');
        this.#ended = true;
        this.#segmenter.finish();
        this.#progress();
        break;
      case 'pcm':
        if (!this.#kit || !(command.samples instanceof Float32Array) ||
            command.offset !== this.#received || command.samples.length === 0) {
          this.#fail('audio');
          break;
        }
        this.#received += command.samples.length;
        this.#segmenter.push(command.samples, this.now());
        this.#progress();
        break;
    }
    this.#schedule();
  }

  #stop(reason: StopReason): void {
    if (this.#stopReason) return;
    this.#stopReason = reason;
    this.emit({ type: 'draining', reason });
  }

  #progress(): void {
    const earliest = this.#runningFinal?.startSample ?? this.#closed[0]?.startSample ??
      this.#segmenter.earliestSample;
    const bufferedSamples = this.#finalSamples + this.#segmenter.openSamples;
    this.emit({
      type: 'progress',
      receivedSamples: this.#received,
      finalSamples: this.#finalSamples,
      bufferedSamples,
      audioLagSamples: earliest === undefined ? 0 : this.#received - earliest,
    });
    if (!this.#stopReason && bufferedSamples >= this.start.options.backlogMs * SAMPLE_RATE / 1000) {
      this.#stop('overload');
      this.emit({ type: 'stop-capture', reason: 'overload' });
    }
  }

  #schedule(): void {
    if (this.#busy) return;
    if (this.#failed) {
      this.emit({ type: 'complete', incomplete: true });
      return;
    }
    const closed = this.#closed.shift();
    if (closed) {
      this.#runningFinal = closed;
      void this.#run({ type: 'final', fragment: closed });
      return;
    }
    if (this.#ended) {
      this.emit({ type: 'complete', incomplete: false });
      return;
    }
    const draft = this.#draft;
    if (!draft || this.#stopReason) return;
    this.#draft = undefined;
    void this.#run(draft);
  }

  async #run(job: Job): Promise<void> {
    this.#busy = true;
    const { frames, ...range } = job.fragment;
    let stage: FailureStage = 'recognition';
    try {
      const samples = new Float32Array(range.endSample - range.startSample);
      let offset = 0;
      for (const frame of frames) {
        samples.set(frame, offset);
        offset += frame.length;
      }
      const kit = this.#kit!;
      const original = (await kit.recognize(samples, this.#direction.recognitionLanguage)).trim();
      if (this.#failed) return;
      let pair: TextPair | null = null;
      if (original) {
        stage = 'translation';
        const translation = (await kit.translate(original, this.#direction.source, this.#direction.target)).trim();
        if (translation) pair = { original, translation };
      }
      if (this.#failed) return;
      if (job.type === 'final') this.emit({ type: 'final', ...range, pair });
      else if (pair) this.emit({ type: 'draft', ...range, version: job.version, pair });
    } catch (error) {
      this.#fail(stage, error);
    } finally {
      if (job.type === 'final') {
        this.#runningFinal = undefined;
        this.#finalSamples -= range.endSample - range.startSample;
        if (!this.#failed) this.#progress();
      }
      this.#busy = false;
      this.#schedule();
    }
  }

  #fail(stage: FailureStage, error?: unknown): void {
    if (this.#failed) return;
    this.#failed = true;
    this.#closed.length = 0;
    this.emit({
      type: 'error',
      stage,
      missingResources: error instanceof MissingModelResources ? error.resources : undefined,
    });
  }
}

function validOptions(options: Start['options']): boolean {
  return [options.silenceMs, options.maxFragmentMs, options.draftIntervalMs].every(
    value => Number.isSafeInteger(value) && value >= 20 && value % 20 === 0,
  ) && options.maxFragmentMs <= 30_000 &&
    Number.isFinite(options.speechRms) && options.speechRms > 0 && options.speechRms <= 1 &&
    Number.isFinite(options.backlogMs) && options.backlogMs >= options.maxFragmentMs;
}
