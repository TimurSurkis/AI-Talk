import {
  env, LogLevel, pipeline, TextStreamer,
  type AutomaticSpeechRecognitionPipeline, type TranslationPipeline,
} from '@huggingface/transformers';
import { resolve, sep } from 'node:path';
import { MissingModelResources, type ModelKit, type ModelProvider } from '../../application/models.js';
import type { Direction, Precision } from '../../domain/directions.js';
import { missingFiles } from './resources.js';

export class TransformersModels implements ModelProvider {
  #recognizer?: { key: string; pipeline: AutomaticSpeechRecognitionPipeline };
  #translator?: { key: string; pipeline: TranslationPipeline };
  readonly #options;

  constructor(private readonly root: string, threads: number) {
    env.localModelPath = resolve(root) + sep;
    env.allowRemoteModels = false;
    env.useFSCache = false;
    env.logLevel = LogLevel.ERROR;
    this.#options = {
      local_files_only: true, device: 'cpu' as const,
      session_options: { intraOpNumThreads: threads, interOpNumThreads: 1 },
    };
  }

  async prepare(direction: Direction, precision: Precision): Promise<ModelKit> {
    const recognizerKey = `${direction.recognition.model}:${precision}`;
    const [missingRecognition, missingTranslation] = await Promise.all([
      this.#recognizer?.key === recognizerKey ? [] : missingFiles(this.root, direction.recognition, precision),
      this.#translator?.key === this.#translationKey(direction, precision) ? [] :
        missingFiles(this.root, direction.translation, precision),
    ]);
    const missing = [...missingRecognition, ...missingTranslation];
    if (missing.length) throw new MissingModelResources(missing);
    if (this.#recognizer?.key !== recognizerKey) {
      await this.#disposeRecognizer();
      const recognizer = await pipeline('automatic-speech-recognition', direction.recognition.model, {
        ...this.#options, dtype: precision,
      });
      this.#recognizer = { key: recognizerKey, pipeline: recognizer };
    }
    const recognizer = this.#recognizer.pipeline;
    const translator = await this.#prepareTranslator(direction, precision);
    return {
      recognize: async (samples, language) => {
        const result = await recognizer(samples, { language, task: 'transcribe', return_timestamps: false });
        return (Array.isArray(result) ? result[0] : result).text;
      },
      translate: async (text, source, target) => {
        if (source !== direction.source || target !== direction.target) throw new Error('Unexpected translation direction');
        return (await translator(text))[0].translation_text;
      },
    };
  }

  async translateReference(
    direction: Direction, precision: Precision, text: string, onWords?: (chunk: string) => void,
  ): Promise<string> {
    const translator = await this.#prepareTranslator(direction, precision);
    const streamer = onWords && new TextStreamer(translator.tokenizer, { callback_function: onWords });
    const result = await translator(text, streamer ? { streamer } : undefined);
    return result[0].translation_text;
  }

  async dispose(): Promise<void> {
    await Promise.all([this.#disposeRecognizer(), this.#disposeTranslator()]);
  }

  async #prepareTranslator(direction: Direction, precision: Precision): Promise<TranslationPipeline> {
    const key = this.#translationKey(direction, precision);
    if (this.#translator?.key !== key) {
      await this.#disposeTranslator();
      const missing = await missingFiles(this.root, direction.translation, precision);
      if (missing.length) throw new MissingModelResources(missing);
      const translator = await pipeline('translation', direction.translation.model, {
        ...this.#options, dtype: precision,
      });
      this.#translator = { key, pipeline: translator };
    }
    return this.#translator.pipeline;
  }

  #translationKey(direction: Direction, precision: Precision): string {
    return `${direction.translation.model}:${precision}`;
  }

  async #disposeRecognizer(): Promise<void> {
    const previous = this.#recognizer;
    this.#recognizer = undefined;
    await previous?.pipeline.dispose();
  }

  async #disposeTranslator(): Promise<void> {
    const previous = this.#translator;
    this.#translator = undefined;
    await previous?.pipeline.dispose();
  }
}
