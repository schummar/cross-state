import {
  ClientConnection,
  ServerConnection,
  type CollectionDownMessage,
  type CollectionUpMessage,
} from '@collection/connection';

export interface DirectConnectionOptions<TUser> {
  user?: TUser;
  /** Called for every new server side connection - initially and after each reconnect. Usually `(connection) => hub.connect(connection)`. */
  accept?: (connection: ServerConnection<TUser>) => void;
  /** Delay (ms) of every message
   * @default 0
   */
  delay?: number;
  /** Simulate a network transport: Messages are serialized to JSON and parsed again.
   * @default true
   */
  serialize?: boolean;
}

class DirectClient extends ClientConnection {
  server?: DirectServer<any>;

  constructor(protected link: DirectConnection<any>) {
    super();
  }

  send(domain: string, messages: CollectionUpMessage[]): void {
    const { server } = this;

    this.link.deliver(messages, (delivered) => {
      if (server && !server.isClosed) {
        server.receive(domain, delivered);
      }
    });
  }

  setStatus(connected: boolean): void {
    this.setConnected(connected);
  }
}

class DirectServer<TUser> extends ServerConnection<TUser> {
  constructor(
    protected link: DirectConnection<TUser>,
    protected client: DirectClient,
  ) {
    super();
  }

  send(domain: string, messages: CollectionDownMessage[]): void {
    if (this.closed) {
      return;
    }

    this.link.deliver(messages, (delivered) => {
      if (!this.closed) {
        this.client.receive(domain, delivered);
      }
    });
  }

  close(_code?: number, _reason?: string): void {
    this.notifyClose();
  }
}

/** Connects a client and a server within the same process. Can simulate connection losses. */
export class DirectConnection<TUser = unknown> {
  readonly options: DirectConnectionOptions<TUser>;
  readonly client: DirectClient = new DirectClient(this);
  server: DirectServer<TUser>;

  constructor(options: DirectConnectionOptions<TUser> = {}) {
    this.options = options;

    this.server = this.createServer();
    this.client.setStatus(true);
  }

  protected createServer(): DirectServer<TUser> {
    const server = new DirectServer<TUser>(this, this.client);
    server.user = this.options.user;
    this.client.server = server;
    this.options.accept?.(server);
    return server;
  }

  deliver<T>(messages: T, callback: (messages: T) => void): void {
    setTimeout(() => {
      // Plain JSON is all that a transport has to preserve
      callback(this.options.serialize === false ? messages : JSON.parse(JSON.stringify(messages)));
    }, this.options.delay ?? 0);
  }

  get isConnected(): boolean {
    return this.client.isConnected;
  }

  /** Cut the connection. Messages that are on their way get lost. */
  disconnect(): void {
    if (!this.client.isConnected) {
      return;
    }

    this.server.close();
    this.client.setStatus(false);
  }

  /** Establish a new connection after `disconnect`. */
  connect(): void {
    if (this.client.isConnected) {
      return;
    }

    this.server = this.createServer();
    this.client.setStatus(true);
  }
}
