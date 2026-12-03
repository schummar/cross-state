import {
  ServerConnection,
  type CollectionDownMessage,
  type CollectionUpMessage,
} from '@collection/connection';

/** The subset of the WebSocket interface that is needed. Compatible with browsers' WebSocket and the `ws` package. */
export interface WebSocketLike {
  /** The callback is supported by `ws`: It is called once the data has been handed to the network. */
  send(data: string, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
}

export interface WebSocketServerConnectionOptions {
  /** Messages with more characters than this end the connection.
   * @default 1_000_000
   */
  maxMessageSize?: number;
}

/**
 * Settings for the `perMessageDeflate` option of `ws`' WebSocketServer that suit collections: Messages are JSON with a lot of repetition,
 * so they shrink to a fraction. Small messages are sent as they are. Browsers support it out of the box.
 *
 * `new WebSocketServer({ server, perMessageDeflate: COLLECTION_DEFLATE })`
 */
export const COLLECTION_DEFLATE = {
  threshold: 1024,
  zlibDeflateOptions: { level: 6 },
  // A smaller window than the default (15) costs a little ratio, but much less memory per connection
  serverMaxWindowBits: 13,
  concurrencyLimit: 10,
} as const;

/** Wraps a single, accepted WebSocket. Create one per incoming socket and pass it to `hub.connect`. */
export class WebSocketServerConnection<TUser = unknown> extends ServerConnection<TUser> {
  constructor(
    public readonly ws: WebSocketLike,
    user?: TUser,
    public readonly options: WebSocketServerConnectionOptions = {},
  ) {
    super();
    this.user = user;

    ws.addEventListener('message', (event) => {
      let parsed;

      if (String(event.data).length > (options.maxMessageSize ?? 1_000_000)) {
        // Nothing that our client would send
        this.close();
        return;
      }

      try {
        parsed = JSON.parse(String(event.data)) as [
          domain: string,
          messages: CollectionUpMessage[],
        ];
      } catch {
        return;
      }

      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && Array.isArray(parsed[1])) {
        this.receive(parsed[0], parsed[1]);
      }
    });

    ws.addEventListener('close', () => {
      this.notifyClose();
    });
  }

  send(domain: string, messages: CollectionDownMessage[]): void {
    if (this.closed) {
      return;
    }

    try {
      this.inFlight++;
      this.ws.send(JSON.stringify([domain, messages]), () => this.sent());
    } catch {
      this.sent();
      // The socket is closing. The client will catch up after it has reconnected.
    }
  }

  /**
   * End the session. Pass `CLOSE_UNAUTHORIZED` or `CLOSE_FORBIDDEN` when the user has signed out, their session has expired
   * or they may not connect anymore: The client then stops reconnecting on its own.
   */
  protected inFlight = 0;
  protected waiters: (() => void)[] = [];

  protected sent(): void {
    this.inFlight = Math.max(0, this.inFlight - 1);

    if (this.inFlight <= 1) {
      for (const resolve of this.waiters.splice(0)) {
        resolve();
      }
    }
  }

  /** Resolves when at most one message is still on its way. Sockets without send callbacks are always writable. */
  whenWritable(): Promise<void> | void {
    if (this.inFlight <= 1 || this.closed || this.ws.send.length < 2) {
      return;
    }

    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(code?: number, reason?: string): void {
    for (const resolve of this.waiters.splice(0)) {
      resolve();
    }

    try {
      this.ws.close(code, reason);
    } catch {
      this.ws.close();
    }
    this.notifyClose();
  }
}
