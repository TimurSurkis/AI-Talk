import type { EngineEvent, TextEvent } from '../application/contract.js';

export class SessionResults {
  #lastFinal = 0;
  readonly #draftVersions = new Map<number, number>();

  constructor(private readonly sessionId: string) {}

  accept(event: EngineEvent): event is TextEvent & { sessionId: string } {
    if (event.sessionId !== this.sessionId || (event.type !== 'draft' && event.type !== 'final')) return false;
    if (event.fragmentId <= this.#lastFinal) return false;
    if (event.type === 'final') {
      this.#lastFinal = event.fragmentId;
      this.#draftVersions.delete(event.fragmentId);
      return true;
    }
    if (event.version <= (this.#draftVersions.get(event.fragmentId) ?? 0)) return false;
    this.#draftVersions.set(event.fragmentId, event.version);
    return true;
  }
}
