import type { Cancel } from '@core/commonTypes';

/**
 * Distributes changes between multiple server nodes, so each node can forward them to its own clients.
 * Can be implemented with anything that supports pub/sub: Redis, MongoDB change streams, Postgres NOTIFY, ...
 * Messages may be delivered out of order, but should not get lost.
 */
export interface Backplane {
  publish(domain: string, message: unknown): void;
  subscribe(domain: string, listener: (message: unknown) => void): Cancel;
}

/** Connects multiple nodes within the same process. Mostly useful for tests. */
export class InMemoryBackplane implements Backplane {
  protected listeners: Set<{ domain: string; listener: (message: unknown) => void }> = new Set();

  constructor(public readonly options: { delay?: number } = {}) {}

  publish(domain: string, message: unknown): void {
    for (const entry of Array.from(this.listeners)) {
      if (entry.domain === domain) {
        setTimeout(() => {
          if (this.listeners.has(entry)) {
            entry.listener(message);
          }
        }, this.options.delay ?? 0);
      }
    }
  }

  subscribe(domain: string, listener: (message: unknown) => void): Cancel {
    const entry = { domain, listener };
    this.listeners.add(entry);

    return () => {
      this.listeners.delete(entry);
    };
  }
}
