import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { initialOptions, type EngineEvent, type PipelineOptions } from '../src/application/contract.js';
import { Engine } from '../src/application/engine.js';
import type { ModelKit } from '../src/application/models.js';
import { SAMPLE_RATE, Segmenter } from '../src/domain/audio.js';
import { SessionResults } from '../src/presentation/results.js';

const frame = SAMPLE_RATE / 50;
const options = { ...initialOptions, silenceMs: 40, draftIntervalMs: 20, maxFragmentMs: 100, backlogMs: 1000 };

function harness(overrides: Partial<PipelineOptions> = {}) {
  const events: EngineEvent[] = [];
  const requests: { samples: number; recognition: PromiseWithResolvers<string> }[] = [];
  const kit: ModelKit = {
    recognize(samples, language) {
      assert.equal(language, 'english');
      const recognition = Promise.withResolvers<string>();
      requests.push({ samples: samples.length, recognition });
      return recognition.promise;
    },
    async translate(text, source, target) {
      assert.deepEqual([source, target], ['en', 'ru']);
      return `translation:${text}`;
    },
  };
  const engine = new Engine({ prepare: async () => kit }, () => 10, event => events.push(event));
  let offset = 0;
  return {
    engine, events, requests,
    async start(sessionId = 'a') {
      offset = 0;
      engine.receive({
        type: 'start', sessionId, direction: 'en-ru', precision: 'int8', options: { ...options, ...overrides },
      });
      await setImmediate();
    },
    pcm(frames: number, level = 0.3, sessionId = 'a') {
      const samples = new Float32Array(frame * frames).fill(level);
      engine.receive({ type: 'pcm', sessionId, offset, samples });
      offset += samples.length;
    },
    end(sessionId = 'a') {
      engine.receive({ type: 'end', sessionId, endSample: offset });
    },
    async resolve(index: number, text: string) {
      requests[index].recognition.resolve(text);
      await setImmediate();
    },
  };
}

test('one job at a time: oldest closed fragments precede the latest waiting draft', async () => {
  const h = harness();
  await h.start();
  h.pcm(1);
  h.pcm(12);
  assert.deepEqual(h.requests.map(r => r.samples / frame), [1]);
  await h.resolve(0, 'old, usable now');
  assert.deepEqual(h.requests.map(r => r.samples / frame), [1, 5]);
  await h.resolve(1, 'same');
  await h.resolve(2, 'same');
  assert.deepEqual(h.requests.map(r => r.samples / frame), [1, 5, 5, 3]);
  await h.resolve(3, 'latest');
  assert.deepEqual(h.events.filter(e => e.type === 'draft').map(e => [e.fragmentId, e.version]), [[1, 1], [3, 3]]);
  assert.deepEqual(h.events.filter(e => e.type === 'final').map(e => [e.fragmentId, e.pair?.original]), [[1, 'same'], [2, 'same']]);
  h.end();
  await h.resolve(4, 'last');
  assert.equal(h.events.at(-1)?.type, 'complete');
});

test('Stop accepts in-transit PCM, waits for end, and an empty final clears the draft', async () => {
  const h = harness();
  await h.start();
  h.pcm(1);
  await h.resolve(0, 'draft');
  h.engine.receive({ type: 'stop', sessionId: 'a', reason: 'requested' });
  h.engine.receive({ type: 'start', sessionId: 'b', direction: 'en-ru', precision: 'fp32', options });
  h.pcm(1);
  assert.deepEqual(h.requests.map(r => r.samples / frame), [1]);
  assert.equal(h.events.some(e => e.type === 'complete'), false);
  assert.ok(h.events.some(e => e.type === 'start-rejected' && e.sessionId === 'b'));
  h.end();
  assert.equal(h.requests[1].samples, frame * 2);
  await h.resolve(1, '  ');
  const final = h.events.find(e => e.type === 'final');
  assert.equal(final?.pair, null);
  const progress = h.events.filter(e => e.type === 'progress').at(-1);
  assert.equal(progress?.finalSamples, 0);
  assert.equal(progress?.bufferedSamples, 0);
  assert.equal(h.events.at(-1)?.type, 'complete');
});

test('overload includes the running final and drains all captured samples', async () => {
  const h = harness({ backlogMs: 100 });
  await h.start();
  h.pcm(5);
  h.pcm(2);
  assert.equal(h.events.filter(e => e.type === 'stop-capture').length, 1);
  h.end();
  await h.resolve(0, 'first');
  assert.equal(h.requests[1].samples, frame * 2);
  await h.resolve(1, 'tail');
  assert.deepEqual(h.events.filter(e => e.type === 'final').map(e => e.endSample), [frame * 5, frame * 7]);
  assert.deepEqual(h.events.at(-1), { type: 'complete', sessionId: 'a', incomplete: false });
});

test('inference failure preserves published pairs and allows a new session', async () => {
  const h = harness();
  await h.start();
  h.pcm(10);
  await h.resolve(0, 'first');
  h.requests[1].recognition.reject(new Error('adapter failed'));
  await setImmediate();
  assert.equal(h.events.filter(e => e.type === 'final').length, 1);
  assert.deepEqual(h.events.at(-1), { type: 'complete', sessionId: 'a', incomplete: true });
  assert.equal(h.events.find(e => e.type === 'error')?.stage, 'recognition');
  await h.start('b');
  h.engine.receive({ type: 'end', sessionId: 'a', endSample: 99 });
  h.pcm(1, 0.3, 'b');
  h.end('b');
  await h.resolve(2, 'second session');
  await h.resolve(3, 'second session final');
  assert.deepEqual(h.events.at(-1), { type: 'complete', sessionId: 'b', incomplete: false });
});

test('presentation rejects old versions, old sessions, duplicate finals and drafts after an empty final', () => {
  const results = new SessionResults('a');
  const range = { sessionId: 'a', fragmentId: 1, startSample: 0, endSample: frame, lastBlockAtMs: 0 };
  const pair = { original: 'one', translation: 'один' };
  assert.ok(results.accept({ type: 'draft', ...range, version: 3, pair }));
  assert.equal(results.accept({ type: 'draft', ...range, version: 2, pair }), false);
  assert.equal(results.accept({ type: 'draft', ...range, sessionId: 'old', version: 4, pair }), false);
  assert.ok(results.accept({ type: 'final', ...range, pair: null }));
  assert.equal(results.accept({ type: 'draft', ...range, version: 4, pair }), false);
  assert.equal(results.accept({ type: 'final', ...range, pair }), false);
  assert.ok(results.accept({ type: 'final', ...range, fragmentId: 2, pair }));
});

test('fragment ranges are independent of PCM transport boundaries, including a partial final frame', () => {
  const samples = new Float32Array(frame * 12 + 30);
  samples.fill(0.3, frame, frame * 3);
  samples.fill(0.3, frame * 6);
  function process(block: number): number[][] {
    const ranges: number[][] = [];
    const segmenter = new Segmenter(options, f => { ranges.push([f.startSample, f.endSample]); }, () => {});
    for (let offset = 0; offset < samples.length; offset += block) {
      segmenter.push(samples.subarray(offset, offset + block), offset);
    }
    segmenter.finish();
    assert.equal(segmenter.openSamples, 0);
    return ranges;
  }
  const expected = [[frame, frame * 5], [frame * 6, frame * 11], [frame * 11, samples.length]];
  assert.deepEqual(process(547), expected);
  assert.deepEqual(process(samples.length), expected);
});

test('a missing end-of-audio range fails the session without publishing a partial pair', async () => {
  const h = harness();
  await h.start();
  h.pcm(1);
  h.engine.receive({ type: 'end', sessionId: 'a', endSample: frame * 2 });
  assert.equal(h.events.find(e => e.type === 'error')?.stage, 'audio');
  await h.resolve(0, 'too late');
  assert.equal(h.events.some(e => e.type === 'draft' || e.type === 'final'), false);
  assert.deepEqual(h.events.at(-1), { type: 'complete', sessionId: 'a', incomplete: true });
});

test('five minutes of PCM can drain without accumulating already processed samples', async () => {
  let received = 0;
  let finalized = 0;
  let largestBuffer = 0;
  const engine = new Engine({
    async prepare() {
      return {
        recognize: async () => 'speech',
        translate: async () => 'translation',
      };
    },
  }, () => 10, event => {
    if (event.type === 'progress') {
      received = event.receivedSamples;
      largestBuffer = Math.max(largestBuffer, event.bufferedSamples);
    }
    if (event.type === 'final') finalized = event.endSample;
  });
  engine.receive({
    type: 'start', sessionId: 'long', direction: 'en-ru', precision: 'int8', options: initialOptions,
  });
  await setImmediate();
  const samples = new Float32Array(1600).fill(0.3);
  const endSample = 300 * SAMPLE_RATE;
  for (let offset = 0; offset < endSample; offset += samples.length) {
    engine.receive({ type: 'pcm', sessionId: 'long', offset, samples });
    await setImmediate();
  }
  engine.receive({ type: 'end', sessionId: 'long', endSample });
  await setImmediate();
  assert.equal(received, endSample);
  assert.equal(finalized, endSample);
  assert.equal(largestBuffer, 12 * SAMPLE_RATE);
});
