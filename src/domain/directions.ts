const whisper = {
  adapter: 'transformers-whisper',
  model: 'onnx-community/whisper-small',
  revision: '36050c46d777d46dc4b5f43f6d90574fc38f8732',
} as const;

export const directions = {
  'en-ru': {
    source: 'en', target: 'ru', recognitionLanguage: 'english', recognition: whisper,
    translation: {
      adapter: 'transformers-marian', model: 'Xenova/opus-mt-en-ru',
      revision: 'e050376e960175e8ddc5cff85025dc8436cddd68',
    },
  },
  'ru-en': {
    source: 'ru', target: 'en', recognitionLanguage: 'russian', recognition: whisper,
    translation: {
      adapter: 'transformers-marian', model: 'Xenova/opus-mt-ru-en',
      revision: 'afe8c6c738ec81b6d033fd8f44f9678a639a7c67',
    },
  },
} as const;

export type DirectionId = keyof typeof directions;
export type Direction = (typeof directions)[DirectionId];
export type Precision = 'int8' | 'fp32';

export const defaultPrecision: Precision = 'fp32';

export function isPrecision(value: string): value is Precision {
  return value === 'fp32' || value === 'int8';
}

export function isDirectionId(value: string): value is DirectionId {
  return Object.hasOwn(directions, value);
}
