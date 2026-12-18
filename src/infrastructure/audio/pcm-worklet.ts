declare const AudioWorkletProcessor: new () => { readonly port: MessagePort };
declare function registerProcessor(name: string, processor: typeof PcmCapture): void;

class PcmCapture extends AudioWorkletProcessor {
  readonly #blockSamples: number;
  #block: Float32Array<ArrayBuffer>;
  #used = 0;
  #stopped = false;

  constructor({ processorOptions }: { processorOptions: { blockSamples: number } }) {
    super();
    this.#blockSamples = processorOptions.blockSamples;
    this.#block = new Float32Array(this.#blockSamples);
    this.port.onmessage = ({ data }) => {
      if (data !== 'stop' || this.#stopped) return;
      this.#stopped = true;
      if (this.#used) this.#send(this.#block.slice(0, this.#used));
      this.port.postMessage('end');
    };
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.#stopped) return false;
    const mono = inputs[0]?.[0];
    if (!mono) return true;
    for (let offset = 0; offset < mono.length;) {
      const count = Math.min(this.#blockSamples - this.#used, mono.length - offset);
      this.#block.set(mono.subarray(offset, offset + count), this.#used);
      this.#used += count;
      offset += count;
      if (this.#used === this.#blockSamples) {
        this.#send(this.#block);
        this.#block = new Float32Array(this.#blockSamples);
        this.#used = 0;
      }
    }
    return true;
  }

  #send(block: Float32Array<ArrayBuffer>): void {
    this.port.postMessage(block, [block.buffer]);
  }
}

registerProcessor('pcm-capture', PcmCapture);
export {};
