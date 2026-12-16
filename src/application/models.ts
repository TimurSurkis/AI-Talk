import type { Direction, Precision } from '../domain/directions.js';

export interface ModelKit {
  recognize(samples: Float32Array, language: string): Promise<string>;
  translate(text: string, source: string, target: string): Promise<string>;
}

export interface ModelProvider {
  prepare(direction: Direction, precision: Precision): Promise<ModelKit>;
}

export class MissingModelResources extends Error {
  constructor(readonly resources: string[]) {
    super('Local model resources are missing');
  }
}
