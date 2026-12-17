import type { CollectionDownMessage, CollectionUpMessage } from '@collection/protocol';
import type { DisposableCancel } from '@core/commonTypes';
import disposable from '@lib/disposable';

export type {
  CollectionDownMessage,
  CollectionUpMessage,
  Cursor,
  Digest,
  DigestMode,
  MutationId,
  RejectReason,
} from '@collection/protocol';

export abstract class Connection<TIn, TOut> {
  protected listeners: Set<{
    domain: string;
    onMessage: (message: TIn) => void;
  }> = new Set();

  onMessage(domain: string, onMessage: (message: TIn) => void): DisposableCancel {
    const listener = { domain, onMessage };
    this.listeners.add(listener);

    return disposable(() => {
      this.listeners.delete(listener);
    });
  }

  protected unhandledListeners: Set<(domain: string, messages: TIn[]) => void> = new Set();

  /** Messages for a domain that nobody listens to - e.g. to start a collection on demand. */
  onUnhandled(listener: (domain: string, messages: TIn[]) => void): DisposableCancel {
    this.unhandledListeners.add(listener);

    return disposable(() => {
      this.unhandledListeners.delete(listener);
    });
  }

  receive(domain: string, messages: TIn[]): void {
    let handled = false;

    for (const listener of Array.from(this.listeners)) {
      if (listener.domain === domain) {
        handled = true;

        for (const message of messages) {
          listener.onMessage(message);
        }
      }
    }

    if (!handled) {
      for (const listener of Array.from(this.unhandledListeners)) {
        listener(domain, messages);
      }
    }
  }

  abstract send(domain: string, messages: TOut[]): void;
}

/** How a connection to the server ended last time */
export interface ConnectionCloseInfo {
  code: number;
  reason: string;
  /** Whether the connection waits for `retry()` or `reconnect()` instead of trying again by itself */
  stopped: boolean;
}

/**
 * Where the connection to the server stands:
 * - `connecting`: Has not been connected yet and is trying to - or waiting to try again (`nextRetryAt`).
 * - `connected`: Connected.
 * - `reconnecting`: Was connected, lost the connection and is trying to get it back - or waiting to try again (`nextRetryAt`).
 * - `stopped`: Does not try again by itself, e.g. after the server refused the user (see `lastClose`), until `retry()` or `reconnect()` is called.
 * - `closed`: The connection has been closed for good.
 */
export type ConnectionStatus = 'connecting' | 'connected' | 'reconnecting' | 'stopped' | 'closed';

export interface ConnectionState {
  status: ConnectionStatus;
  /** Failed attempts since the connection was last established. 0 while connected. */
  attempt: number;
  /** When the next attempt starts (ms since epoch), while waiting for it */
  nextRetryAt?: number;
  /** How the last connection - or attempt - ended. Undefined while connected and before the first one has ended. */
  lastClose?: ConnectionCloseInfo;
}

function sameState(a: ConnectionState, b: ConnectionState): boolean {
  return (
    a.status === b.status &&
    a.attempt === b.attempt &&
    a.nextRetryAt === b.nextRetryAt &&
    a.lastClose?.code === b.lastClose?.code &&
    a.lastClose?.reason === b.lastClose?.reason &&
    a.lastClose?.stopped === b.lastClose?.stopped
  );
}

/** Client side of a connection. Can go offline and online any number of times. */
export abstract class ClientConnection extends Connection<
  CollectionDownMessage,
  CollectionUpMessage
> {
  protected connected = false;
  protected statusListeners: Set<(isConnected: boolean) => void> = new Set();
  protected state: ConnectionState = { status: 'connecting', attempt: 0 };
  protected stateListeners: Set<(state: ConnectionState) => void> = new Set();

  get isConnected(): boolean {
    return this.connected;
  }

  /** Called whenever the connection is (re-)established or lost. */
  onStatus(listener: (isConnected: boolean) => void): DisposableCancel {
    this.statusListeners.add(listener);

    return disposable(() => {
      this.statusListeners.delete(listener);
    });
  }

  /** Whether the server can be reached. Differs from `isConnected` for connections that go through something in between - like another tab. */
  get isUpstreamConnected(): boolean {
    return this.connected;
  }

  onUpstreamStatus(listener: (isConnected: boolean) => void): DisposableCancel {
    return this.onStatus(listener);
  }

  /** Where the connection to the server stands - in more detail than `isUpstreamConnected`. Through another tab, it is that tab's connection. */
  get connectionState(): ConnectionState {
    return this.state;
  }

  /** Called whenever `connectionState` changes. */
  onConnectionState(listener: (state: ConnectionState) => void): DisposableCancel {
    this.stateListeners.add(listener);

    return disposable(() => {
      this.stateListeners.delete(listener);
    });
  }

  /**
   * Set the connection status. Without `state`, `connectionState` follows in a simple way: `connected` - or `connecting`/`reconnecting`.
   * Connections that know more pass it.
   */
  protected setConnected(connected: boolean, state?: ConnectionState): void {
    const changed = this.connected !== connected;
    this.connected = connected;

    if (state) {
      this.setConnectionState(state);
    } else if (changed) {
      this.setConnectionState(this.followState(connected));
    }

    if (!changed) {
      return;
    }

    for (const listener of Array.from(this.statusListeners)) {
      listener(connected);
    }
  }

  /** The state that follows from a change of `isConnected`, if the connection does not say more. Undefined keeps the state as it is. */
  protected followState(connected: boolean): ConnectionState | undefined {
    if (connected) {
      return { status: 'connected', attempt: 0 };
    }

    const { status, attempt, lastClose } = this.state;
    return {
      status: status === 'connected' || status === 'reconnecting' ? 'reconnecting' : status,
      attempt,
      lastClose,
    };
  }

  protected setConnectionState(state: ConnectionState | undefined): void {
    if (!state || sameState(this.state, state)) {
      return;
    }

    this.state = state;

    for (const listener of Array.from(this.stateListeners)) {
      listener(state);
    }
  }
}

/**
 * Close codes that tell the client not to reconnect on its own: The user is not signed in (anymore) or not allowed to connect.
 * Browsers don't reveal the HTTP status of a refused WebSocket upgrade, so refuse a connection by accepting it and closing it with one of these.
 */
export const CLOSE_UNAUTHORIZED = 4401;
export const CLOSE_FORBIDDEN = 4403;

/** Longest delay setTimeout supports */
const MAX_TIMEOUT = 2 ** 31 - 1;

/** Server side of a connection. Represents exactly one session: After it is closed, a new connection has to be created. */
export abstract class ServerConnection<TUser = unknown> extends Connection<
  CollectionUpMessage,
  CollectionDownMessage
> {
  user?: TUser;
  protected closed = false;
  protected closeListeners: Set<() => void> = new Set();
  protected userListeners: Set<() => void> = new Set();

  /**
   * End the session. The client may connect again - as a new connection.
   * Transports that support it pass `code` and `reason` on: `CLOSE_UNAUTHORIZED` and `CLOSE_FORBIDDEN` stop the client from reconnecting on its own.
   */
  abstract close(code?: number, reason?: string): void;

  protected expiryTimer?: ReturnType<typeof setTimeout>;

  /**
   * Optional backpressure: Resolves when the transport can take more. Large initial syncs wait for it between chunks,
   * so they are not held in memory all at once while the transport is still busy - e.g. compressing.
   */
  whenWritable?(): Promise<void> | void;

  /**
   * Close the connection with `CLOSE_UNAUTHORIZED` at the given time - e.g. when the session it was authenticated with expires.
   * Calling it again moves the time; `null` cancels it.
   */
  expireAt(time: Date | number | null): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;

    if (time === null || this.closed) {
      return;
    }

    const at = typeof time === 'number' ? time : time.getTime();

    const schedule = () => {
      const delay = at - Date.now();

      if (delay <= 0) {
        this.close(CLOSE_UNAUTHORIZED, 'Session expired');
        return;
      }

      this.expiryTimer = setTimeout(schedule, Math.min(delay, MAX_TIMEOUT));
      const timer = this.expiryTimer as { unref?: () => void };
      timer.unref?.();
    };

    schedule();
  }

  /**
   * Call this when the user or their rights have changed - e.g. after a role was granted or revoked.
   * All collections apply their rules again: The client loses what it may not see anymore and gets what it may see now.
   */
  setUser(user: TUser | undefined): void {
    this.user = user;

    for (const listener of Array.from(this.userListeners)) {
      listener();
    }
  }

  onUserChange(listener: () => void): DisposableCancel {
    this.userListeners.add(listener);

    return disposable(() => {
      this.userListeners.delete(listener);
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onClose(listener: () => void): DisposableCancel {
    this.closeListeners.add(listener);

    return disposable(() => {
      this.closeListeners.delete(listener);
    });
  }

  protected notifyClose(): void {
    if (this.closed) {
      return;
    }

    this.closed = true;
    clearTimeout(this.expiryTimer);

    for (const listener of Array.from(this.closeListeners)) {
      listener();
    }
  }
}
