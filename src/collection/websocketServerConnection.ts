import {
  ServerConnection,
  type CollectionDownMessage,
  type CollectionUpMessage,
} from '@collection/connection';
import { fromExtendedJsonString, toExtendedJsonString } from '@lib/extendedJson';

/** The subset of the WebSocket interface that is needed. Compatible with browsers' WebSocket and the `ws` package. */
export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
}

export interface WebSocketServerConnectionOptions {
  /** Messages with more characters than this end the connection.
   * @default 1_000_000
   */
  maxMessageSize?: number;
}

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
        parsed = fromExtendedJsonString(String(event.data)) as [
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
      this.ws.send(toExtendedJsonString([domain, messages]));
    } catch {
      // The socket is closing. The client will catch up after it has reconnected.
    }
  }

  close(): void {
    this.ws.close();
    this.notifyClose();
  }
}
