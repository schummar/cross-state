import { frameToJson } from '@collection/codec';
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
  /** `ws` reports protocol violations of the peer here. Without a listener, they would end the process. */
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
}

export interface WebSocketServerConnectionOptions {
  /** Messages with more characters than this end the connection.
   * @default 1_000_000
   */
  maxMessageSize?: number;
  /** How much (characters of JSON) may wait to be sent. A client that does not read what it has asked for - or what changes for it -
   * is disconnected at that point, instead of being buffered for without limit. It catches up when it connects again.
   * Only effective for sockets whose `send` takes a callback, like those of `ws`.
   * @default 32_000_000
   */
  maxBufferedSize?: number;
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
        this.close();
        return;
      }

      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && Array.isArray(parsed[1])) {
        this.receive(parsed[0], parsed[1]);
      } else {
        this.close();
      }
    });

    ws.addEventListener('close', () => {
      this.notifyClose();
    });

    // E.g. an invalid frame. The socket is of no use anymore - and without a listener, `ws` would throw the error as uncaught exception.
    ws.addEventListener('error', () => {
      this.close();
    });
  }

  send(domain: string, messages: CollectionDownMessage[]): void {
    if (this.closed) {
      return;
    }

    // A change that goes to many connections is only serialized once
    const data = frameToJson(domain, messages);
    const size = this.ws.send.length < 2 ? 0 : data.length;

    if (this.buffered + size > (this.options.maxBufferedSize ?? 32_000_000) && this.buffered > 0) {
      // The client does not take what it is sent. It will catch up after it has reconnected.
      this.close();
      return;
    }

    try {
      this.inFlight++;
      this.buffered += size;
      this.ws.send(data, () => this.sent(size));
    } catch {
      this.sent(size);
      // The socket is closing. The client will catch up after it has reconnected.
    }
  }

  /**
   * End the session. Pass `CLOSE_UNAUTHORIZED` or `CLOSE_FORBIDDEN` when the user has signed out, their session has expired
   * or they may not connect anymore: The client then stops reconnecting on its own.
   */
  protected inFlight = 0;
  /** Characters that have been handed to the socket, but not to the network yet */
  protected buffered = 0;
  protected waiters: (() => void)[] = [];

  protected sent(size = 0): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    this.buffered = Math.max(0, this.buffered - size);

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
