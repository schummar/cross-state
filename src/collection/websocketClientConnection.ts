import {
  ClientConnection,
  type ConnectionCloseInfo,
  type ConnectionState,
  type CollectionDownMessage,
  type CollectionUpMessage,
} from '@collection/connection';

export interface WebSocketClientConnectionOptions {
  /** @default The current origin with ws(s) protocol, followed by `path` */
  url?: string | (() => string);
  /** Path on the current origin. Only used without `url`.
   * @default '/'
   */
  path?: string;
  /**
   * Close codes after which the connection does not try again on its own - until `retry()` or `reconnect()` is called.
   * @default [4401, 4403] (CLOSE_UNAUTHORIZED, CLOSE_FORBIDDEN)
   */
  stopOnCodes?: number[];
  /** Delay (ms) before trying to reconnect. Doubles with each failed attempt, up to `maxReconnectDelay`.
   * @default 1000
   */
  reconnectDelay?: number;
  /** @default 30_000 */
  maxReconnectDelay?: number;
  /** Share of the delay that is left to chance: With 0.25, a client waits between 75% and 100% of the delay.
   * Keeps clients that have lost their connection at the same time - e.g. because the server was restarted - from coming back all at once.
   * @default 0.25
   */
  reconnectJitter?: number;
  /** Custom WebSocket implementation, e.g. for older Node.js versions. */
  WebSocket?: typeof WebSocket;
}

/** Why the connection ended last time */
export type WebSocketCloseInfo = ConnectionCloseInfo;

export class WebSocketClientConnection extends ClientConnection implements Disposable {
  ws?: WebSocket;
  /** How the last connection ended. Undefined while connected and before the first attempt has ended. */
  lastClose?: WebSocketCloseInfo;
  protected closeListeners: Set<(info: WebSocketCloseInfo) => void> = new Set();
  protected disposed = false;
  protected attempts = 0;
  protected timer?: ReturnType<typeof setTimeout>;
  protected wasConnected = false;

  constructor(public readonly options: WebSocketClientConnectionOptions = {}) {
    super();
    this.start();
  }

  protected start(): void {
    if (this.disposed) {
      return;
    }

    const {
      url = () => window.location.origin.replace(/^http/, 'ws') + (this.options.path ?? ''),
    } = this.options;
    const WS = this.options.WebSocket ?? WebSocket;
    const ws = (this.ws = new WS(typeof url === 'function' ? url() : url));
    this.setConnectionState(this.waitingState());

    ws.addEventListener('open', () => {
      if (this.ws === ws) {
        this.attempts = 0;
        this.lastClose = undefined;
        this.wasConnected = true;
        this.setConnected(true, { status: 'connected', attempt: 0 });
      }
    });

    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) {
        return;
      }

      this.ws = undefined;
      const { code = 1006, reason = '' } = (event ?? {}) as { code?: number; reason?: string };
      const stopped = (this.options.stopOnCodes ?? [4401, 4403]).includes(code);
      const lastClose = (this.lastClose = { code, reason, stopped });

      if (stopped) {
        // Trying again would not help. Whoever can fix it (e.g. by signing in) calls retry().
        this.setConnected(false, { status: 'stopped', attempt: ++this.attempts, lastClose });
      } else {
        const jitter = Math.min(1, Math.max(0, this.options.reconnectJitter ?? 0.25));
        const delay = Math.round(
          Math.min(
            (this.options.reconnectDelay ?? 1000) * 2 ** this.attempts++,
            this.options.maxReconnectDelay ?? 30_000,
          ) *
            (1 - jitter * Math.random()),
        );
        this.setConnected(false, this.waitingState(Date.now() + delay));

        if (!this.ws && !this.disposed) {
          // Unless a listener has called retry() already
          this.timer = setTimeout(() => this.start(), delay);
        }
      }

      for (const listener of Array.from(this.closeListeners)) {
        listener(lastClose);
      }
    });

    ws.addEventListener('error', () => {
      // 'close' follows - with the code, which is all a browser tells about the error - and triggers the reconnect
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) {
        return;
      }

      let parsed: unknown;

      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        // Nothing that our server would send. What was lost is made up for after connecting again.
        ws.close();
        return;
      }

      if (Array.isArray(parsed) && typeof parsed[0] === 'string' && Array.isArray(parsed[1])) {
        this.receive(parsed[0], parsed[1] as CollectionDownMessage[]);
      }
    });
  }

  /** Trying to connect - or waiting to try again until `nextRetryAt` */
  protected waitingState(nextRetryAt?: number): ConnectionState {
    return {
      status: this.wasConnected ? 'reconnecting' : 'connecting',
      attempt: this.attempts,
      nextRetryAt,
      lastClose: this.lastClose,
    };
  }

  send(domain: string, messages: CollectionUpMessage[]): void {
    if (this.connected && this.ws?.readyState === 1) {
      this.ws.send(JSON.stringify([domain, messages]));
    }
  }

  /** Called whenever a connection ends - with the close code, e.g. to tell "signed out" from "offline". */
  onClose(listener: (info: WebSocketCloseInfo) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  /** If the connection is waiting to try again - or has stopped after an auth failure - try now. */
  retry(): void {
    if (!this.ws && !this.disposed) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.attempts = 0;
      this.start();
    }
  }

  /** Close the current socket. The connection will be re-established automatically. */
  reconnect(): void {
    if (this.ws) {
      this.ws.close();
    } else {
      this.retry();
    }
  }

  close(): void {
    this.disposed = true;
    clearTimeout(this.timer);

    const { ws } = this;
    this.ws = undefined;
    ws?.close();
    this.setConnected(false, {
      status: 'closed',
      attempt: this.attempts,
      lastClose: this.lastClose,
    });
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
