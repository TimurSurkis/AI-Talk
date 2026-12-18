import { initialOptions, type EngineCommand, type EngineEvent, type QueueState, type StopReason, type TextPair } from '../../application/contract.js';
import { SAMPLE_RATE } from '../../domain/audio.js';
import { defaultPrecision, directions, isDirectionId, type DirectionId } from '../../domain/directions.js';
import { openMicrophone, type Microphone } from '../../infrastructure/audio/microphone.js';
import { SessionResults } from '../results.js';

declare global {
  interface Window {
    aiTalk: { connect(sessionId: string): void; closeReady(): void; forceClose(): void };
  }
}

type Command<T = EngineCommand> = T extends EngineCommand ? Omit<T, 'sessionId'> : never;
type Phase = 'preparing' | 'microphone' | 'recording' | 'draining';

interface Session {
  id: string;
  direction: DirectionId;
  results: SessionResults;
  drafts: Map<number, HTMLElement>;
  opening: AbortController;
  port?: MessagePort;
  microphone?: Microphone;
  phase: Phase;
  stopReason?: StopReason;
  ended: boolean;
  sentSamples: number;
  queue?: QueueState;
}

const panel = document.querySelector<HTMLElement>('#session-panel')!;
const direction = document.querySelector<HTMLFieldSetElement>('#direction')!;
const directionOptions = document.querySelector<HTMLElement>('#direction-options')!;
const action = document.querySelector<HTMLButtonElement>('#session-action')!;
const actionLabel = document.querySelector<HTMLElement>('#action-label')!;
const forceClose = document.querySelector<HTMLButtonElement>('#force-close')!;
const status = document.querySelector<HTMLElement>('#status')!;
const sessionHint = document.querySelector<HTMLElement>('#session-hint')!;
const signal = document.querySelector<HTMLElement>('#signal')!;
const micLevel = document.querySelector<HTMLMeterElement>('#mic-level')!;
const notice = document.querySelector<HTMLElement>('#notice')!;
const sourceLanguage = document.querySelector<HTMLElement>('#source-language')!;
const targetLanguage = document.querySelector<HTMLElement>('#target-language')!;
const transcriptScroll = document.querySelector<HTMLElement>('#transcript-scroll')!;
const results = document.querySelector<HTMLOListElement>('#results')!;
const latest = document.querySelector<HTMLButtonElement>('#latest')!;
const empty = document.querySelector<HTMLElement>('#empty')!;
const emptyTitle = document.querySelector<HTMLElement>('#empty-title')!;

const languages = new Intl.DisplayNames('ru', { type: 'language' });
for (const [id, { source, target }] of Object.entries(directions)) {
  const label = document.createElement('label');
  label.className = 'direction-option';
  const option = document.createElement('input');
  option.type = 'radio';
  option.name = 'direction';
  option.value = id;
  option.checked = directionOptions.childElementCount === 0;
  option.setAttribute('aria-label', `${languages.of(source)} → ${languages.of(target)}`);
  label.append(option, `${source.toUpperCase()} → ${target.toUpperCase()}`);
  directionOptions.append(label);
}

const phaseText = {
  idle: { status: 'Можно начать', hint: 'Выберите направление и нажмите «Старт».', action: 'Старт' },
  preparing: { status: 'Подготавливаем модели…', hint: 'Микрофон включится после загрузки.', action: 'Отменить' },
  microphone: { status: 'Подключаем микрофон…', hint: 'Подключаем устройство по умолчанию в Windows.', action: 'Отменить' },
  recording: { status: 'Микрофон включён', hint: 'Говорите на исходном языке.', action: 'Стоп' },
  draining: { status: 'Обрабатываем остаток…', hint: 'Микрофон выключен. Переводим уже принятую речь.', action: 'Стоп' },
  closing: { status: 'Завершаем работу…', hint: 'Дожидаемся обработки принятой речи.', action: 'Стоп' },
};
const errors = {
  preparation: 'Не удалось подготовить локальные модели.',
  recognition: 'Сбой распознавания. Часть речи не обработана.',
  translation: 'Сбой перевода. Часть речи не обработана.',
  audio: 'Сбой передачи звука. Часть речи не обработана.',
};

let active: Session | undefined;
let closing = false;

function updateControls(): void {
  const phase = closing ? 'closing' : active?.phase ?? 'idle';
  const copy = phaseText[phase];
  panel.dataset.phase = phase;
  direction.disabled = phase !== 'idle';
  action.disabled = false;
  action.hidden = closing;
  action.setAttribute('aria-disabled', String(phase === 'draining'));
  actionLabel.textContent = copy.action;
  forceClose.hidden = !closing;
  signal.hidden = phase !== 'recording';
  if (signal.hidden) micLevel.value = 0;
  status.textContent = copy.status;
  sessionHint.textContent = copy.hint;
  emptyTitle.textContent = phase === 'recording' ? 'Ждём первую фразу' : 'Здесь появится перевод';
}

function showNotice(message: string): void {
  notice.textContent = message;
  notice.hidden = !message;
}

function selectedDirection(): DirectionId | undefined {
  const value = directionOptions.querySelector<HTMLInputElement>('input:checked')?.value;
  if (value && isDirectionId(value)) return value;
}

function showLanguages(directionId: DirectionId): void {
  const { source, target } = directions[directionId];
  sourceLanguage.textContent = source.toUpperCase();
  targetLanguage.textContent = target.toUpperCase();
}

function atLatest(): boolean {
  const { scrollHeight, scrollTop, clientHeight } = transcriptScroll;
  return scrollHeight - scrollTop - clientHeight <= 16;
}

function updateLatestButton(): void {
  const hide = results.childElementCount === 0 || atLatest();
  if (hide && document.activeElement === latest) transcriptScroll.focus({ preventScroll: true });
  latest.hidden = hide;
}

function scrollToLatest(): void {
  transcriptScroll.scrollTop = transcriptScroll.scrollHeight;
  updateLatestButton();
}

function showLevel(samples: Float32Array): void {
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  const decibels = 10 * Math.log10(energy / samples.length);
  micLevel.value = Math.max(0, Math.min(1, (decibels + 56) / 50));
}

function send(session: Session, command: Command): void {
  session.port?.postMessage({ ...command, sessionId: session.id });
}

function finishCapture(session: Session): void {
  if (!session.port || session.ended) return;
  session.ended = true;
  send(session, { type: 'end', endSample: session.sentSamples });
}

function stopCapture(session: Session): void {
  if (!session.port) return;
  send(session, { type: 'stop', reason: session.stopReason! });
  if (session.microphone) session.microphone.stop();
  else finishCapture(session);
}

function stop(session: Session, reason: StopReason): void {
  if (session.stopReason) return;
  session.stopReason = reason;
  session.phase = 'draining';
  session.opening.abort();
  stopCapture(session);
  updateControls();
}

function checkQueue(session: Session): void {
  const { queue } = session;
  const waiting = (queue?.bufferedSamples ?? 0) + session.sentSamples - (queue?.receivedSamples ?? 0);
  if (waiting >= initialOptions.backlogMs * SAMPLE_RATE / 1000 && !session.stopReason) {
    showNotice('Обработка не успевает за речью. Микрофон остановлен.');
    stop(session, 'overload');
  }
}

async function capture(session: Session): Promise<void> {
  session.phase = 'microphone';
  updateControls();
  try {
    const microphone = await openMicrophone(session.opening.signal, {
      block(samples) {
        if (active !== session || session.ended) return;
        if (session.phase === 'recording') showLevel(samples);
        send(session, { type: 'pcm', offset: session.sentSamples, samples });
        session.sentSamples += samples.length;
        checkQueue(session);
      },
      end: () => finishCapture(session),
      lost() {
        if (active !== session) return;
        showNotice('Микрофон отключился. Обрабатываем уже принятый звук.');
        stop(session, 'source-lost');
      },
      failed() {
        if (active !== session) return;
        showNotice('Сбой захвата микрофона. Часть звука могла не поступить в обработку.');
        stop(session, 'source-lost');
        finishCapture(session);
      },
    });
    if (active !== session || session.stopReason) {
      microphone.dispose();
      return;
    }
    session.microphone = microphone;
    session.phase = 'recording';
    updateControls();
  } catch (error) {
    if (active !== session || session.stopReason) return;
    const denied = error instanceof DOMException && error.name === 'NotAllowedError';
    showNotice(denied ? 'Нет доступа к микрофону. Проверьте разрешения Windows.' :
      'Не удалось подключить системный микрофон.');
    stop(session, 'source-lost');
  }
}

function pairCell(label: string, language: string, text: string): HTMLElement {
  const cell = document.createElement('div');
  cell.className = 'pair-cell';
  const caption = document.createElement('span');
  caption.className = 'pair-label';
  caption.textContent = `${label} · ${language.toUpperCase()}`;
  const content = document.createElement('p');
  content.lang = language;
  content.textContent = text;
  cell.append(caption, content);
  return cell;
}

function pairRow(directionId: DirectionId, pair: TextPair, draft: boolean): HTMLElement {
  const row = document.createElement('li');
  row.className = draft ? 'pair draft' : 'pair';
  const heading = document.createElement('span');
  heading.className = 'pair-state';
  heading.textContent = draft ? 'Черновик' : 'Готово';
  const { source, target } = directions[directionId];
  const text = document.createElement('div');
  text.className = 'pair-text';
  text.append(pairCell('Оригинал', source, pair.original), pairCell('Перевод', target, pair.translation));
  row.append(heading, text);
  return row;
}

function displayResult(session: Session, event: EngineEvent): void {
  if (!session.results.accept(event)) return;
  const follow = atLatest();
  const previous = session.drafts.get(event.fragmentId);
  if (event.pair) {
    const draft = event.type === 'draft';
    const row = pairRow(session.direction, event.pair, draft);
    if (previous) previous.replaceWith(row);
    else {
      const laterDraft = [...session.drafts].find(([id]) => id > event.fragmentId)?.[1];
      results.insertBefore(row, laterDraft ?? null);
    }
    if (draft) session.drafts.set(event.fragmentId, row);
  } else {
    previous?.remove();
  }
  if (event.type === 'final') session.drafts.delete(event.fragmentId);
  empty.hidden = results.childElementCount > 0;
  if (follow) scrollToLatest();
  else updateLatestButton();
}

function releaseCapture(session: Session): void {
  session.opening.abort();
  session.microphone?.dispose();
}

function complete(session: Session): void {
  releaseCapture(session);
  session.port?.close();
  for (const draft of session.drafts.values()) draft.remove();
  empty.hidden = results.childElementCount > 0;
  updateLatestButton();
  active = undefined;
  updateControls();
  if (closing) window.aiTalk.closeReady();
}

function engineEvent(session: Session, event: EngineEvent): void {
  if (active !== session || event.sessionId !== session.id) return;
  switch (event.type) {
    case 'ready':
      if (!session.stopReason) void capture(session);
      break;
    case 'draft':
    case 'final':
      displayResult(session, event);
      break;
    case 'progress':
      session.queue = event;
      checkQueue(session);
      break;
    case 'stop-capture':
      if (!session.stopReason) showNotice('Обработка не успевает за речью. Микрофон остановлен.');
      stop(session, event.reason);
      break;
    case 'error':
      releaseCapture(session);
      session.ended = true;
      session.phase = 'draining';
      showNotice(event.missingResources?.length ?
        `Нет файла ${event.missingResources[0]}. Запустите npm run prepare:models.` : errors[event.stage]);
      updateControls();
      break;
    case 'start-rejected':
      showNotice('Движок не принял команду запуска. Повторите попытку.');
      complete(session);
      break;
    case 'complete':
      complete(session);
      break;
  }
}

action.addEventListener('click', () => {
  if (closing || action.getAttribute('aria-disabled') === 'true') return;
  if (active) {
    stop(active, 'requested');
    return;
  }
  const selected = selectedDirection();
  if (!selected) return;
  const id = crypto.randomUUID();
  active = {
    id, direction: selected, results: new SessionResults(id), drafts: new Map(),
    opening: new AbortController(), phase: 'preparing', sentSamples: 0, ended: false,
  };
  showLanguages(selected);
  results.replaceChildren();
  transcriptScroll.scrollTop = 0;
  updateLatestButton();
  empty.hidden = false;
  showNotice('');
  updateControls();
  window.aiTalk.connect(id);
});
directionOptions.addEventListener('change', () => {
  const selected = selectedDirection();
  if (selected && !results.childElementCount) showLanguages(selected);
});
latest.addEventListener('click', () => scrollToLatest());
transcriptScroll.addEventListener('scroll', updateLatestButton);
new ResizeObserver(updateLatestButton).observe(transcriptScroll);
forceClose.addEventListener('click', () => window.aiTalk.forceClose());

window.addEventListener('message', event => {
  if (event.source !== window) return;
  const session = active;
  switch (event.data?.type) {
    case 'engine-port': {
      const port = event.ports[0];
      if (!port) return;
      if (!session || event.data.sessionId !== session.id || session.port) {
        port.close();
        return;
      }
      session.port = port;
      port.onmessage = ({ data }: MessageEvent<EngineEvent>) => engineEvent(session, data);
      const draftIntervalMs = session.direction === 'en-ru' ? 4000 : 6000;
      send(session, { type: 'start', direction: session.direction, precision: defaultPrecision,
        options: { ...initialOptions, draftIntervalMs } });
      if (session.stopReason) stopCapture(session);
      break;
    }
    case 'engine-exit':
      if (session && event.data.sessionId === session.id) {
        showNotice('Процесс обработки остановился. Часть речи могла не обработаться.');
        complete(session);
      }
      break;
    case 'window-closing':
      closing = true;
      if (session) stop(session, 'requested');
      else window.aiTalk.closeReady();
      updateControls();
      break;
  }
});

const initialDirection = selectedDirection();
if (initialDirection) showLanguages(initialDirection);
updateControls();
