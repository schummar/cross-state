import {
  ClientConnection,
  type ConnectionState,
  type CollectionDownMessage,
  type CollectionUpMessage,
} from '@collection/connection';
import { randomId } from '@collection/randomId';
import type { DisposableCancel, Duration } from '@core/commonTypes';
import disposable from '@lib/disposable';
import { calcDuration } from '@lib/duration';

/** The part of the Web Locks API that is needed. */
export interface TabLocks {
  request(
    name: string,
    options: { steal?: boolean; signal?: AbortSignal },
    callback: () => Promise<unknown>,
  ): Promise<unknown>;
}

/** The part of BroadcastChannel that is needed. */
export interface TabChannel {
  postMessage(message: unknown): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  close(): void;
}

export interface TabConnectionOptions {
  /**
   * Creates the actual connection to the server. Only called in the tab that is in charge - and again whenever this tab takes over.
   * If the connection has a `[Symbol.dispose]` method, it is called when another tab takes over.
   */
  connect: () => ClientConnection;
  /** Tabs with the same name share a connection.
   * @default 'default'
   */
  name?: string;
  /** @default navigator.locks. Without locks every tab uses its own connection. */
  locks?: TabLocks | false;
  /** @default (name) => new BroadcastChannel(name) */
  channel?: (name: string) => TabChannel;
  /** How often a tab checks whether the tab in charge still answers.
   * @default { seconds: 5 }
   */
  pingInterval?: Duration;
  /** A visible tab takes over if the tab in charge has not answered for this long - e.g. because the browser has frozen it.
   * @default { seconds: 10 }
   */
  timeout?: Duration;
  /** The tab in charge forgets about a tab that it has not heard of for this long.
   * @default { minutes: 3 }
   */
  forgetAfter?: Duration;
}

/** What a collection does for the other tabs while its tab is in charge */
export interface TabRelayHandler {
  onMessages(tab: string, messages: CollectionUpMessage[]): void;
  onLeave(tab: string): void;
  /** This tab is not in charge anymore */
  onStop(): void;
}

type TabMessage =
  | { type: 'who'; from: string }
  | { type: 'leader'; from: string; upstream: boolean; state?: ConnectionState }
  | { type: 'hello' | 'ping' | 'bye'; from: string; to: string }
  | { type: 'pong' | 'reset'; from: string; to: string }
  | { type: 'up'; from: string; to: string; domain: string; messages: CollectionUpMessage[] }
  | { type: 'down'; from: string; to: string; domain: string; messages: CollectionDownMessage[] };

/**
 * Lets all tabs of a browser share one connection to the server.
 * One tab is in charge: It holds the connection, and its collections answer the other tabs from what they have in memory and pass their changes on.
 * When that tab is closed - or does not answer anymore - another one takes over.
 */
export class TabConnection extends ClientConnection implements Disposable {
  readonly id: string = randomId();
  protected role?: 'leader' | 'follower';
  protected leader?: string;
  protected upstream?: ClientConnection;
  protected upstreamConnected = false;
  protected upstreamCancels: (() => void)[] = [];
  protected channel?: TabChannel;
  protected relays: Map<string, TabRelayHandler> = new Map();
  protected domains: Set<string> = new Set();
  protected roleListeners: Set<(isLeader: boolean) => void> = new Set();
  protected upstreamListeners: Set<(isConnected: boolean) => void> = new Set();
  protected nudgeListeners: Set<() => void> = new Set();
  /** Leader: when each known tab was last heard of */
  protected tabs: Map<string, number> = new Map();
  protected releaseLock?: () => void;
  protected pendingLock?: AbortController;
  protected pingTimer?: ReturnType<typeof setInterval>;
  protected lastAnswer = 0;
  protected waitingSince?: number;
  protected disposed = false;
  protected port?: MessagePort;
  protected closePort?: () => void;
  protected deferred: (() => void)[] = [];

  constructor(public readonly options: TabConnectionOptions) {
    super();

    const name = `cross-state:tabs:${options.name ?? 'default'}`;
    const locks =
      options.locks ?? (globalThis.navigator as { locks?: TabLocks } | undefined)?.locks ?? false;
    const createChannel =
      options.channel ??
      (typeof BroadcastChannel === 'undefined'
        ? undefined
        : (channelName: string) => new BroadcastChannel(channelName) as TabChannel);

    if (!locks || !createChannel) {
      // Nothing to coordinate with
      this.becomeLeader();
      return;
    }

    this.channel = createChannel(name);
    this.channel.onmessage = (event) => this.onTabMessage(event.data as TabMessage);
    this.post({ type: 'who', from: this.id });
    this.acquire(locks, name);

    this.pingTimer = setInterval(
      () => this.ping(locks, name),
      calcDuration(options.pingInterval ?? { seconds: 5 }),
    );
    unrefTimer(this.pingTimer);
  }

  get isLeader(): boolean {
    return this.role === 'leader';
  }

  /** Whether the server can be reached - by this tab or by the one in charge */
  override get isUpstreamConnected(): boolean {
    return this.upstreamConnected;
  }

  override onUpstreamStatus(listener: (isConnected: boolean) => void): DisposableCancel {
    this.upstreamListeners.add(listener);
    return disposable(() => {
      this.upstreamListeners.delete(listener);
    });
  }

  /** Called whenever this tab takes charge or loses it. */
  onRole(listener: (isLeader: boolean) => void): DisposableCancel {
    this.roleListeners.add(listener);
    return disposable(() => {
      this.roleListeners.delete(listener);
    });
  }

  /** Called in the tab in charge when another tab reminds it to get on with work that timers of background tabs would delay. */
  onNudge(listener: () => void): DisposableCancel {
    this.nudgeListeners.add(listener);
    return disposable(() => {
      this.nudgeListeners.delete(listener);
    });
  }

  /** Registers what answers the other tabs for a domain while this tab is in charge. */
  serve(domain: string, handler: TabRelayHandler): DisposableCancel {
    this.relays.set(domain, handler);

    return disposable(() => {
      if (this.relays.get(domain) === handler) {
        this.relays.delete(domain);
      }
    });
  }

  /** For relays: Send messages to another tab. */
  sendToTab(tab: string, domain: string, messages: CollectionDownMessage[]): void {
    if (this.role === 'leader' && messages.length > 0) {
      this.post({ type: 'down', from: this.id, to: tab, domain, messages });
    }
  }

  override onMessage(
    domain: string,
    onMessage: (message: CollectionDownMessage) => void,
  ): DisposableCancel {
    if (!this.domains.has(domain)) {
      this.domains.add(domain);
      this.listenUpstream(domain);
    }

    return super.onMessage(domain, onMessage);
  }

  send(domain: string, messages: CollectionUpMessage[]): void {
    if (this.role === 'leader') {
      this.upstream?.send(domain, messages);
    } else if (this.leader !== undefined) {
      this.post({ type: 'up', from: this.id, to: this.leader, domain, messages });
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    clearInterval(this.pingTimer);
    this.pendingLock?.abort();

    if (this.role === 'follower' && this.leader !== undefined) {
      this.post({ type: 'bye', from: this.id, to: this.leader });
    }

    this.stopLeading();
    this.setConnected(false);
    this.setConnectionState({ ...this.lostState(), status: 'closed', nextRetryAt: undefined });
    this.releaseLock?.();
    this.channel?.close();
    this.channel = undefined;
    this.closePort?.();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Who is in charge
  ///////////////////////////////////////////////////////////////////////////////

  protected acquire(locks: TabLocks, name: string, steal = false): void {
    this.pendingLock?.abort();
    const controller = steal ? undefined : new AbortController();
    this.pendingLock = controller;

    locks
      .request(name, steal ? { steal: true } : { signal: controller!.signal }, () => {
        if (this.disposed) {
          return Promise.resolve();
        }

        if (this.pendingLock === controller) {
          this.pendingLock = undefined;
        }

        this.becomeLeader();

        // The lock is held until this connection is disposed, its tab is closed - or another tab takes it away
        return new Promise<void>((resolve) => {
          this.releaseLock = resolve;
        });
      })
      .then(
        () => undefined,
        () => {
          if (controller?.signal.aborted || this.disposed) {
            // We have given up this request ourselves
            return;
          }

          // Another tab has taken over, because we did not answer
          this.stopLeading();
          this.post({ type: 'who', from: this.id });
          this.acquire(locks, name);
        },
      );
  }

  protected becomeLeader(): void {
    if (this.role === 'leader' || this.disposed) {
      return;
    }

    // What was sent to the previous tab in charge is not known to have arrived
    this.setConnected(false);
    this.role = 'leader';
    this.leader = this.id;
    this.tabs.clear();
    this.setUpstreamConnected(false);

    for (const listener of Array.from(this.roleListeners)) {
      listener(true);
    }

    const upstream = (this.upstream = this.options.connect());

    for (const domain of this.domains) {
      this.listenUpstream(domain);
    }

    this.upstreamCancels.push(
      upstream.onStatus((isConnected) => {
        if (this.upstream !== upstream) {
          return;
        }

        this.setUpstreamConnected(isConnected);
        this.setConnected(isConnected);
        this.announce();
      }),
      upstream.onConnectionState((state) => {
        if (this.upstream !== upstream) {
          return;
        }

        this.setConnectionState(state);
        this.announce();
      }),
    );

    this.setUpstreamConnected(upstream.isConnected);
    this.setConnected(upstream.isConnected);
    this.setConnectionState(upstream.connectionState);
    this.announce();
  }

  protected stopLeading(): void {
    if (this.role !== 'leader') {
      return;
    }

    this.role = 'follower';
    this.leader = undefined;
    this.tabs.clear();

    for (const cancel of this.upstreamCancels) {
      cancel();
    }

    this.upstreamCancels = [];
    const upstream = this.upstream as (ClientConnection & Partial<Disposable>) | undefined;
    this.upstream = undefined;
    upstream?.[Symbol.dispose]?.();

    for (const relay of this.relays.values()) {
      relay.onStop();
    }

    this.setConnected(false);
    this.setUpstreamConnected(false);
    this.setConnectionState(this.lostState());

    for (const listener of Array.from(this.roleListeners)) {
      listener(false);
    }
  }

  protected listenUpstream(domain: string): void {
    const { upstream } = this;

    if (upstream) {
      this.upstreamCancels.push(
        upstream.onMessage(domain, (message) => {
          if (this.upstream === upstream) {
            this.receive(domain, [message]);
          }
        }),
      );
    }
  }

  protected setUpstreamConnected(isConnected: boolean): void {
    if (this.upstreamConnected === isConnected) {
      return;
    }

    this.upstreamConnected = isConnected;

    for (const listener of Array.from(this.upstreamListeners)) {
      listener(isConnected);
    }
  }

  protected announce(): void {
    this.post({
      type: 'leader',
      from: this.id,
      upstream: this.upstreamConnected,
      state: this.state,
    });
  }

  /** `connectionState` describes the connection to the server, held by whichever tab is in charge. It does not follow this tab's link to that tab. */
  protected override followState(): undefined {
    return undefined;
  }

  /** The state after losing the connection to the server, or the tab that holds it - until there is news */
  protected lostState(): ConnectionState {
    const { status, attempt, lastClose } = this.state;
    return {
      status: status === 'connected' ? 'reconnecting' : status,
      attempt,
      lastClose,
    };
  }

  /** What the tab in charge says about its connection to the server. Tabs of older versions only tell whether it is connected. */
  protected followLeaderState(upstream: boolean, state: ConnectionState | undefined): void {
    this.setUpstreamConnected(upstream);
    this.setConnectionState(
      state ?? (upstream ? { status: 'connected', attempt: 0 } : this.lostState()),
    );
  }

  ///////////////////////////////////////////////////////////////////////////////
  // Between tabs
  ///////////////////////////////////////////////////////////////////////////////

  protected post(message: TabMessage): void {
    try {
      this.channel?.postMessage(message);
    } catch {
      // The channel is closed
    }
  }

  protected onTabMessage(message: TabMessage): void {
    if (this.disposed || typeof message !== 'object' || message === null) {
      return;
    }

    if (message.type === 'who') {
      if (this.role === 'leader') {
        this.announce();
      }
      return;
    }

    if (message.type === 'leader') {
      if (this.role === 'leader') {
        // Two tabs in charge can only be a matter of a moment: The lock decides, and whoever lost it is told
        return;
      }

      this.role = 'follower';
      this.lastAnswer = Date.now();
      this.waitingSince = undefined;

      if (this.leader !== message.from) {
        // A new tab is in charge: Like a reconnect, everything that is not confirmed is sent again
        this.setConnected(false);
        this.leader = message.from;
        this.post({ type: 'hello', from: this.id, to: message.from });
        this.followLeaderState(message.upstream, message.state);
        this.setConnected(true);
      } else {
        this.followLeaderState(message.upstream, message.state);
      }
      return;
    }

    if (message.to !== this.id) {
      return;
    }

    if (this.role === 'leader') {
      this.onFollowerMessage(message);
    } else if (message.from === this.leader) {
      this.lastAnswer = Date.now();
      this.waitingSince = undefined;

      if (message.type === 'down') {
        this.receive(message.domain, message.messages);
      } else if (message.type === 'reset') {
        // The tab in charge has forgotten about us
        this.setConnected(false);
        this.post({ type: 'hello', from: this.id, to: message.from });
        this.setConnected(true);
      }
    }
  }

  protected onFollowerMessage(message: TabMessage & { to: string }): void {
    const tab = message.from;
    const now = Date.now();

    if (message.type === 'bye') {
      this.forget(tab);
      return;
    }

    if (message.type === 'hello') {
      // Whatever we knew about the tab is outdated
      this.forget(tab);
      this.tabs.set(tab, now);
      return;
    }

    if (!this.tabs.has(tab)) {
      this.post({ type: 'reset', from: this.id, to: tab });
      return;
    }

    this.tabs.set(tab, now);

    if (message.type === 'ping') {
      // A tab that the browser has frozen still receives messages from other tabs - but nothing else, like the answers of the server.
      // So the answer takes a detour that a frozen tab does not complete.
      this.defer(() => this.post({ type: 'pong', from: this.id, to: tab }));

      // Timers of background tabs hardly run. So this is the occasion to do what they would do.
      const forgetAfter = calcDuration(this.options.forgetAfter ?? { minutes: 3 });

      for (const [other, lastSeen] of this.tabs) {
        if (now - lastSeen > forgetAfter) {
          this.forget(other);
        }
      }

      (this.upstream as { retry?: () => void } | undefined)?.retry?.();

      for (const listener of Array.from(this.nudgeListeners)) {
        listener();
      }
    } else if (message.type === 'up') {
      this.relays.get(message.domain)?.onMessages(tab, message.messages);
    }
  }

  /** Run something soon - without a timer, which would be delayed in background tabs. Does not happen while the tab is frozen. */
  protected defer(action: () => void): void {
    if (typeof MessageChannel === 'undefined') {
      action();
      return;
    }

    if (!this.port) {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        for (const deferred of this.deferred.splice(0)) {
          deferred();
        }
      };
      this.port = channel.port2;
      this.closePort = () => {
        channel.port1.close();
        channel.port2.close();
      };
    }

    this.deferred.push(action);
    this.port.postMessage(null);
  }

  protected forget(tab: string): void {
    if (this.tabs.delete(tab)) {
      for (const relay of this.relays.values()) {
        relay.onLeave(tab);
      }
    }
  }

  protected ping(locks: TabLocks, name: string): void {
    if (this.role !== 'follower' || this.leader === undefined || this.disposed) {
      return;
    }

    const now = Date.now();
    const timeout = calcDuration(this.options.timeout ?? { seconds: 10 });
    const isVisible =
      (globalThis as { document?: { visibilityState?: string } }).document?.visibilityState !==
      'hidden';

    if (this.waitingSince !== undefined && now - this.waitingSince >= timeout && isVisible) {
      // The tab in charge does not answer - the browser might have frozen it. It still holds the lock, so we have to take it.
      this.waitingSince = undefined;
      this.setConnected(false);
      this.leader = undefined;
      this.acquire(locks, name, true);
      return;
    }

    this.waitingSince ??= now;
    this.post({ type: 'ping', from: this.id, to: this.leader });
  }
}

function unrefTimer(timer: unknown): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as { unref: () => void }).unref();
  }
}
