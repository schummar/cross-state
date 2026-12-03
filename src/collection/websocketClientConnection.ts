import {
  ClientConnection,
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
  /** Custom WebSocket implementation, e.g. for older Node.js versions. */
  WebSocket?: typeof WebSocket;
}

/** Why the connection ended last time */
export interface WebSocketCloseInfo {
  code: number;
  reason: string;
  /** Whether the connection waits for `retry()` or `reconnect()` instead of trying again by itself */
  stopped: boolean;
}

export class WebSocketClientConnection extends ClientConnection implements Disposable {
  ws?: WebSocket;
  /** How the last connection ended. Undefined while connected and before the first attempt has ended. */
  lastClose?: WebSocketCloseInfo;
  protected closeListeners: Set<(info: WebSocketCloseInfo) => void> = new Set();
  protected disposed = false;
  protected attempts = 0;
  protected timer?: ReturnType<typeof setTimeout>;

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

    ws.addEventListener('open', () => {
      if (this.ws === ws) {
        this.attempts = 0;
        this.lastClose = undefined;
        this.setConnected(true);
      }
    });

    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) {
        return;
      }

      this.ws = undefined;
      const { code = 1006, reason = '' } = (event ?? {}) as { code?: number; reason?: string };
      const stopped = (this.options.stopOnCodes ?? [4401, 4403]).includes(code);
      this.lastClose = { code, reason, stopped };
      this.setConnected(false);

      for (const listener of Array.from(this.closeListeners)) {
        listener(this.lastClose);
      }

      if (stopped) {
        // Trying again would not help. Whoever can fix it (e.g. by signing in) calls retry().
        return;
      }

      const delay = Math.min(
        (this.options.reconnectDelay ?? 1000) * 2 ** this.attempts++,
        this.options.maxReconnectDelay ?? 30_000,
      );
      this.timer = setTimeout(() => this.start(), delay);
    });

    ws.addEventListener('error', () => {
      // 'close' follows and triggers the reconnect
    });

    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) {
        return;
      }

      const [domain, messages] = JSON.parse(String(event.data)) as [
        domain: string,
        messages: CollectionDownMessage[],
      ];

      this.receive(domain, messages);
    });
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
    this.setConnected(false);
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
