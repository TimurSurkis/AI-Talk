import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Direction, Precision } from '../../domain/directions.js';

export type ModelResource = Direction['recognition'] | Direction['translation'];

export function defaultModelRoot(): string {
  return join(process.env.LOCALAPPDATA ?? homedir(), 'AI Talk', 'models');
}

export function resourceFiles(model: ModelResource, modes: readonly Precision[]): string[] {
  const files = ['config.json', 'generation_config.json', 'tokenizer.json', 'tokenizer_config.json'];
  if (model.adapter === 'transformers-whisper') files.push('preprocessor_config.json');
  for (const precision of modes) {
    const suffix = precision === 'int8' ? '_int8' : '';
    files.push(`onnx/encoder_model${suffix}.onnx`, `onnx/decoder_model_merged${suffix}.onnx`);
  }
  return files;
}

export async function missingFiles(root: string, model: ModelResource, mode: Precision): Promise<string[]> {
  const fileNames = resourceFiles(model, [mode]).map(file => `${model.model}/${file}`);
  const missing = await Promise.all(fileNames.map(async file => {
    const info = await stat(join(root, file)).catch(() => undefined);
    return info?.isFile() && info.size > 0 ? undefined : file;
  }));
  return missing.filter(file => file !== undefined);
}
