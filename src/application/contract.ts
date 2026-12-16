import type { AudioFragment, SegmentationOptions } from '../domain/audio.js';
import type { DirectionId, Precision } from '../domain/directions.js';

export interface PipelineOptions extends SegmentationOptions {
  backlogMs: number;
}

export const initialOptions: Readonly<PipelineOptions> = {
  silenceMs: 1000,
  maxFragmentMs: 12_000,
  draftIntervalMs: 2000,
  speechRms: 0.01,
  backlogMs: 60_000,
};

export type StopReason = 'requested' | 'overload' | 'source-lost' | 'eof';

export type EngineCommand = { sessionId: string } & (
  | { type: 'start'; direction: DirectionId; precision: Precision; options: PipelineOptions }
  | { type: 'pcm'; offset: number; samples: Float32Array }
  | { type: 'stop'; reason: StopReason }
  | { type: 'end'; endSample: number }
);

export interface TextPair {
  original: string;
  translation: string;
}

export interface QueueState {
  receivedSamples: number;
  finalSamples: number;
  bufferedSamples: number;
  audioLagSamples: number;
}

export type TextEvent =
  | ({ type: 'draft'; version: number; pair: TextPair } & AudioFragment)
  | ({ type: 'final'; pair: TextPair | null } & AudioFragment);

export type EngineEvent = { sessionId: string } & (
  | { type: 'preparing' | 'ready' | 'start-rejected' }
  | { type: 'draining'; reason: StopReason }
  | { type: 'stop-capture'; reason: 'overload' }
  | { type: 'error'; stage: 'preparation' | 'recognition' | 'translation' | 'audio'; missingResources?: string[] }
  | { type: 'complete'; incomplete: boolean }
  | ({ type: 'progress' } & QueueState)
  | ({ type: 'closed' } & AudioFragment)
  | TextEvent
);
