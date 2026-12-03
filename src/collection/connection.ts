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

  receive(domain: string, messages: TIn[]): void {
    for (const listener of Array.from(this.listeners)) {
      if (listener.domain === domain) {
        for (const message of messages) {
          listener.onMessage(message);
        }
      }
    }
  }

  abstract send(domain: string, messages: TOut[]): void;
}

/** Client side of a connection. Can go offline and online any number of times. */
export abstract class ClientConnection extends Connection<
  CollectionDownMessage,
  CollectionUpMessage
> {
  protected connected = false;
  protected statusListeners: Set<(isConnected: boolean) => void> = new Set();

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

  protected setConnected(connected: boolean): void {
    if (this.connected === connected) {
      return;
    }

    this.connected = connected;

    for (const listener of Array.from(this.statusListeners)) {
      listener(connected);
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
