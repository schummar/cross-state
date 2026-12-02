import {
  ClientConnection,
  type CollectionDownMessage,
  type CollectionUpMessage,
} from '@collection/connection';

export interface WebSocketClientConnectionOptions {
  /** @default The current origin with ws(s) protocol */
  url?: string | (() => string);
  /** Delay (ms) before trying to reconnect. Doubles with each failed attempt, up to `maxReconnectDelay`.
   * @default 1000
   */
  reconnectDelay?: number;
  /** @default 30_000 */
  maxReconnectDelay?: number;
  /** Custom WebSocket implementation, e.g. for older Node.js versions. */
  WebSocket?: typeof WebSocket;
}

export class WebSocketClientConnection extends ClientConnection implements Disposable {
  ws?: WebSocket;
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

    const { url = () => window.location.origin.replace(/^http/, 'ws') } = this.options;
    const WS = this.options.WebSocket ?? WebSocket;
    const ws = (this.ws = new WS(typeof url === 'function' ? url() : url));

    ws.addEventListener('open', () => {
      if (this.ws === ws) {
        this.attempts = 0;
        this.setConnected(true);
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) {
        return;
      }

      this.ws = undefined;
      this.setConnected(false);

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

  /** If the connection is waiting to try again, do it now. */
  retry(): void {
    if (this.timer !== undefined && !this.ws && !this.disposed) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.start();
    }
  }

  /** Close the current socket. The connection will be re-established automatically. */
  reconnect(): void {
    this.ws?.close();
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
