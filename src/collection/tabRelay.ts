import type { ChangeOp } from '@collection/changes';
import { decodeMessages, encodeMessages } from '@collection/codec';
import type { Collection } from '@collection/collection';
import { matchesUntyped as matches } from '@collection/filter';
import type {
  CollectionDownMessage,
  CollectionUpMessage,
  Cursor,
  RejectReason,
} from '@collection/protocol';
import type { TabConnection, TabRelayHandler } from '@collection/tabConnection';
import type { GetIdType, GetParam } from '@collection/types';
import { simpleHash } from '@lib/hash';

/** What the relay needs from the client collection of its tab */
export interface TabRelayHost<TCollection extends Collection> {
  collection: TCollection;
  epoch(): string | undefined;
  /** Keeps the query in sync with the server until the returned function is called. `onChange` is called whenever its state might have changed. */
  watch(
    query: GetParam<TCollection, 'query'>,
    onChange: () => void,
  ): {
    state(): { isReady: boolean; cursor: Cursor | null; error?: string };
    entries(): Iterable<{
      id: GetIdType<TCollection>;
      v: number;
      item: GetParam<TCollection, 'item'>;
    }>;
    verify(): void;
    cancel(): void;
  };
  get(key: string): { item: GetParam<TCollection, 'item'>; v: number } | undefined;
  mutate(
    type: 'put' | 'update' | 'delete',
    id: GetIdType<TCollection>,
    payload: unknown,
    options: { baseVersion: number | null; conditional: boolean },
  ): Promise<number | null>;
}

interface RelayedQuery<TCollection extends Collection> {
  query: GetParam<TCollection, 'query'>;
  watch: ReturnType<TabRelayHost<TCollection>['watch']>;
  /** The tab has been told what the query consists of */
  isSynced: boolean;
  hasFailed: boolean;
}

interface RelayedTab<TCollection extends Collection> {
  queries: Map<string, RelayedQuery<TCollection>>;
  outgoing: CollectionDownMessage[];
}

/**
 * Runs in the tab that holds the connection to the server and answers the collections of the other tabs:
 * They ask it like they would ask the server, and it answers from what the collection of its own tab has in memory.
 * Tabs are close and reliable, so there is no catching up: A tab is told what a query consists of and fetches what it lacks.
 */
export class TabRelay<TCollection extends Collection> implements TabRelayHandler {
  protected tabs: Map<string, RelayedTab<TCollection>> = new Map();
  protected isFlushScheduled = false;
  protected port?: MessagePort;

  constructor(
    protected readonly connection: TabConnection,
    protected readonly host: TabRelayHost<TCollection>,
  ) {}

  onMessages(tabId: string, encoded: CollectionUpMessage[]): void {
    let tab = this.tabs.get(tabId);

    if (!tab) {
      tab = { queries: new Map(), outgoing: [] };
      this.tabs.set(tabId, tab);
    }

    let messages: CollectionUpMessage[];

    try {
      messages = decodeMessages(encoded);
    } catch {
      return;
    }

    for (const message of messages) {
      try {
        this.handle(tabId, tab, message);
      } catch (error) {
        console.error(`[${this.host.collection.domain}] Failed to answer another tab:`, error);
      }
    }

    this.flush();
  }

  onLeave(tabId: string): void {
    const tab = this.tabs.get(tabId);

    if (tab) {
      this.tabs.delete(tabId);

      for (const relayed of tab.queries.values()) {
        relayed.watch.cancel();
      }
    }
  }

  onStop(): void {
    for (const tabId of Array.from(this.tabs.keys())) {
      this.onLeave(tabId);
    }
  }

  /** A confirmed item of the host has changed, appeared (`old` undefined) or disappeared (`current` undefined). */
  onItemChange(
    id: GetIdType<TCollection>,
    old: GetParam<TCollection, 'item'> | undefined,
    current: { item: GetParam<TCollection, 'item'>; v: number } | undefined,
    seq: number,
  ): void {
    if (this.tabs.size === 0) {
      return;
    }

    for (const tab of this.tabs.values()) {
      let matchesOld = false;
      let matchesNew = false;

      for (const relayed of tab.queries.values()) {
        matchesNew ||= current !== undefined && matches(current.item, relayed.query);
        matchesOld ||= old !== undefined && matches(old, relayed.query);

        if (matchesNew) {
          break;
        }
      }

      if (matchesNew) {
        tab.outgoing.push(['update', current!.item, current!.v]);
      } else if (matchesOld) {
        tab.outgoing.push(['remove', id, current?.v ?? seq]);
      }
    }

    this.scheduleFlush();
  }

  protected handle(
    tabId: string,
    tab: RelayedTab<TCollection>,
    message: CollectionUpMessage,
  ): void {
    const { collection } = this.host;

    switch (message[0]) {
      case 'enable': {
        const [, key, query, , verify] = message;
        tab.queries.get(key)?.watch.cancel();

        const relayed: RelayedQuery<TCollection> = {
          query: query as GetParam<TCollection, 'query'>,
          isSynced: false,
          hasFailed: false,
          watch: this.host.watch(query as GetParam<TCollection, 'query'>, () => {
            if (tab.queries.get(key) === relayed && this.tabs.get(tabId) === tab) {
              this.progress(tab, key, relayed);
              this.scheduleFlush();
            }
          }),
        };
        tab.queries.set(key, relayed);

        if (verify === true) {
          relayed.watch.verify();
        }

        if (!relayed.watch.state().isReady) {
          // Until the server has answered, the tab at least gets what we have
          const epoch = this.host.epoch();

          if (epoch !== undefined) {
            tab.outgoing.push(['epoch', epoch]);
          }

          for (const entry of relayed.watch.entries()) {
            tab.outgoing.push(['update', entry.item, entry.v]);
          }
        }

        this.progress(tab, key, relayed);
        break;
      }

      case 'disable': {
        const [, key] = message;
        tab.queries.get(key)?.watch.cancel();
        tab.queries.delete(key);
        break;
      }

      case 'pull': {
        const [, key, ids] = message;
        const relayed = tab.queries.get(key);
        const cursor = relayed?.watch.state().cursor;

        if (!relayed || !cursor) {
          return;
        }

        for (const id of ids) {
          const record = this.host.get(simpleHash(id));

          if (
            record &&
            Array.from(tab.queries.values()).some((x) => matches(record.item, x.query))
          ) {
            tab.outgoing.push(['update', record.item, record.v]);
          } else {
            tab.outgoing.push(['remove', id, record ? record.v : cursor[1]]);
          }
        }

        tab.outgoing.push(['init', key, cursor, null]);
        break;
      }

      case 'reconcile': {
        // Only an answer to fingerprints, which we never send
        break;
      }

      case 'put':
      case 'update':
      case 'delete': {
        const [type, mutationId, payload, baseVersion, conditional] = message;
        const id = (
          type === 'put'
            ? (payload as Record<string, unknown>)[collection.id]
            : type === 'update'
              ? (payload as { id: unknown; ops: ChangeOp[] }).id
              : payload
        ) as GetIdType<TCollection>;

        const answer = (answer: CollectionDownMessage) => {
          if (this.tabs.get(tabId) === tab) {
            tab.outgoing.push(answer);
            this.scheduleFlush();
          }
        };

        this.host
          .mutate(type, id, payload, { baseVersion, conditional: conditional === true })
          .then(
            (v) => answer(['ack', mutationId, v]),
            (error: { rejection?: { reason: RejectReason; message?: string } }) =>
              answer([
                'reject',
                mutationId,
                error?.rejection?.reason ?? 'error',
                error?.rejection?.message,
              ]),
          );
        break;
      }
    }
  }

  /** Tells the tab what its query consists of, as soon as we know it ourselves. */
  protected progress(
    tab: RelayedTab<TCollection>,
    key: string,
    relayed: RelayedQuery<TCollection>,
  ): void {
    const state = relayed.watch.state();

    if (state.error !== undefined) {
      if (!relayed.hasFailed) {
        relayed.hasFailed = true;
        tab.outgoing.push(['error', key, state.error]);
      }
      return;
    }

    relayed.hasFailed = false;

    if (relayed.isSynced || !state.isReady || !state.cursor) {
      return;
    }

    relayed.isSynced = true;
    tab.outgoing.push(['epoch', state.cursor[0]]);
    // One bucket with everything: The tab drops what is not part of it and asks for what it lacks
    tab.outgoing.push([
      'diff',
      key,
      1,
      [[0, Array.from(relayed.watch.entries(), (entry) => [entry.id, entry.v])]],
      state.cursor,
    ]);
  }

  /** Collects what is sent to a tab, without relying on timers: Those hardly run in background tabs. */
  protected scheduleFlush(): void {
    if (this.isFlushScheduled) {
      return;
    }

    this.isFlushScheduled = true;

    if (this.port === undefined && typeof MessageChannel !== 'undefined') {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => this.flush();
      (channel.port1 as { unref?: () => void }).unref?.();
      this.port = channel.port2;
    }

    if (this.port) {
      this.port.postMessage(null);
    } else {
      void Promise.resolve().then(() => this.flush());
    }
  }

  protected flush(): void {
    this.isFlushScheduled = false;

    for (const [tabId, tab] of this.tabs) {
      if (tab.outgoing.length > 0) {
        const messages = tab.outgoing;
        tab.outgoing = [];
        this.connection.sendToTab(tabId, this.host.collection.domain, encodeMessages(messages));
      }
    }
  }
}
