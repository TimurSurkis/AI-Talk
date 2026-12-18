import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { defaultPrecision, directions, isPrecision, type Precision } from '../../domain/directions.js';
import { defaultModelRoot, resourceFiles, type ModelResource } from './resources.js';

interface HubFile {
  rfilename: string;
  size: number;
  blobId: string;
  lfs?: { sha256: string };
}

async function matches(path: string, entry: HubFile): Promise<boolean> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile() || info.size !== entry.size) return false;
  const hash = createHash(entry.lfs ? 'sha256' : 'sha1');
  if (!entry.lfs) hash.update(`blob ${entry.size}\0`);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex') === (entry.lfs?.sha256 ?? entry.blobId);
}

async function provision(root: string, model: ModelResource, precision: Precision, from?: string): Promise<void> {
  const origin = 'https://huggingface.co';
  const metadata = await fetch(`${origin}/api/models/${model.model}/revision/${model.revision}?blobs=true`);
  if (!metadata.ok) throw new Error(`Метаданные ${model.model}: HTTP ${metadata.status}.`);
  const listing = await metadata.json() as { sha: string; siblings: HubFile[] };
  if (listing.sha !== model.revision) throw new Error(`Неожиданная ревизия ${model.model}.`);
  console.log(`${model.model} @ ${model.revision}`);
  for (const file of resourceFiles(model, precision)) {
    const entry = listing.siblings.find(item => item.rfilename === file);
    if (!entry) throw new Error(`В ревизии нет файла ${file}.`);
    const destination = join(root, model.model, file);
    if (!(await matches(destination, entry))) {
      await mkdir(dirname(destination), { recursive: true });
      const temporary = `${destination}.${randomUUID()}.part`;
      try {
        const existing = from && join(from, model.model, file);
        if (existing && await matches(existing, entry)) {
          await copyFile(existing, temporary);
        } else {
          const response = await fetch(`${origin}/${model.model}/resolve/${model.revision}/${file}`);
          if (!response.ok || !response.body) throw new Error(`${file}: HTTP ${response.status}.`);
          await pipeline(Readable.from(response.body, { objectMode: false }), createWriteStream(temporary, { flags: 'wx' }));
        }
        if (!(await matches(temporary, entry))) throw new Error(`Контрольная сумма ${file} не совпала.`);
        await rename(temporary, destination);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    console.log(`  ${file}`);
  }
}

try {
  const { values } = parseArgs({
    options: { models: { type: 'string' }, from: { type: 'string' }, precision: { type: 'string' } },
  });
  const precision = values.precision ?? defaultPrecision;
  if (!isPrecision(precision)) throw new Error('--precision: укажите fp32 или int8.');
  const root = resolve(values.models ?? defaultModelRoot());
  const models = new Map<string, ModelResource>();
  for (const direction of Object.values(directions)) {
    models.set(direction.recognition.model, direction.recognition);
    models.set(direction.translation.model, direction.translation);
  }
  for (const model of models.values()) await provision(root, model, precision, values.from);
  console.log(`Модели готовы: ${root}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Не удалось подготовить модели.');
  process.exitCode = 1;
}
