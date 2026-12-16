export const SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = SAMPLE_RATE / 50;

export interface SampleRange {
  startSample: number;
  endSample: number;
}

export interface SegmentationOptions {
  silenceMs: number;
  maxFragmentMs: number;
  draftIntervalMs: number;
  speechRms: number;
}

export interface AudioFragment extends SampleRange {
  fragmentId: number;
  lastBlockAtMs: number;
}

export interface OpenFragment extends AudioFragment {
  frames: readonly Float32Array[];
}

export class Segmenter {
  #frame = new Float32Array(FRAME_SAMPLES);
  #used = 0;
  #end = 0;
  #lastBlockAtMs = 0;
  #frames: Float32Array[] = [];
  #start = 0;
  #fragmentId = 1;
  #silence = 0;
  #draftVersion = 0;

  constructor(
    private readonly options: SegmentationOptions,
    private readonly close: (fragment: OpenFragment) => void,
    private readonly draft: (fragment: OpenFragment, version: number) => void,
  ) {}

  get openSamples(): number {
    return this.#frames.length ? this.#end - this.#start : this.#used;
  }

  get earliestSample(): number | undefined {
    if (this.#frames.length) return this.#start;
    if (this.#used) return this.#end - this.#used;
  }

  push(samples: Float32Array, receivedAtMs: number): void {
    for (let offset = 0; offset < samples.length;) {
      const count = Math.min(FRAME_SAMPLES - this.#used, samples.length - offset);
      this.#frame.set(samples.subarray(offset, offset + count), this.#used);
      offset += count;
      this.#used += count;
      this.#end += count;
      if (this.#used === FRAME_SAMPLES) this.#consumeFrame(receivedAtMs);
    }
    this.#lastBlockAtMs = receivedAtMs;
  }

  finish(): void {
    if (this.#used) this.#consumeFrame(this.#lastBlockAtMs);
    this.#closeFragment();
  }

  #consumeFrame(receivedAtMs: number): void {
    const frame = this.#frame.subarray(0, this.#used);
    this.#frame = new Float32Array(FRAME_SAMPLES);
    this.#used = 0;
    this.#lastBlockAtMs = receivedAtMs;

    let energy = 0;
    for (const sample of frame) energy += sample * sample;
    const speech = energy >= frame.length * this.options.speechRms ** 2;
    if (!this.#frames.length) {
      if (!speech) return;
      this.#start = this.#end - frame.length;
    }
    this.#frames.push(frame);
    this.#silence = speech ? 0 : this.#silence + frame.length;
    const samplesPerMs = SAMPLE_RATE / 1000;
    const duration = this.#end - this.#start;
    if (duration >= this.options.maxFragmentMs * samplesPerMs ||
        this.#silence >= this.options.silenceMs * samplesPerMs) {
      this.#closeFragment();
    } else {
      const version = Math.floor(duration / (this.options.draftIntervalMs * samplesPerMs));
      if (version > this.#draftVersion) {
        this.#draftVersion = version;
        this.draft(this.#fragment(this.#frames.slice()), version);
      }
    }
  }

  #closeFragment(): void {
    if (!this.#frames.length) return;
    const fragment = this.#fragment(this.#frames);
    this.#fragmentId++;
    this.#frames = [];
    this.#silence = 0;
    this.#draftVersion = 0;
    this.close(fragment);
  }

  #fragment(frames: readonly Float32Array[]): OpenFragment {
    return {
      fragmentId: this.#fragmentId,
      startSample: this.#start,
      endSample: this.#end,
      lastBlockAtMs: this.#lastBlockAtMs,
      frames,
    };
  }
}
