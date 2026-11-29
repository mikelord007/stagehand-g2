import { ClockSync, sampleOffset, type ClientToServer, type GlassesStatus, type ServerToClient, type Snapshot } from '@stagehand/shared';

export type LiveState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'auth_failed' | 'closed';

export interface LiveEvents {
  onSnapshot(s: Snapshot): void;
  onState(state: LiveState, info: { attempt: number; nextRetryAt: number | null; error: string | null }): void;
  onOffset(offsetMs: number): void;
  /** `code` is the socket close code when there was one: 4401 = not signed in, 4403 = not this account's workshop. */
  onAuthFailed(message: string, code?: number): void;
  /** Following sockets only: the account has no workshop yet (a snapshot follows once one exists). */
  onNoWorkshop?(message: string): void;
}

export interface LiveOptions {
  baseUrl: string;
  token: string;
  /** '' follows the account's active workshop (the default); an id shows that workshop and only that one. */
  workshopId: string;
  events: LiveEvents;
  /** Injectable for tests. */
  WebSocketImpl?: typeof WebSocket;
  pingIntervalMs?: number;
  /** No frame within this window ⇒ treat socket as dead (server pushes every 15 s). */
  staleAfterMs?: number;
  maxBackoffMs?: number;
}

export function wsUrlFor(baseUrl: string): string {
  const u = new URL(baseUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/ws`;
  u.search = '';
  u.hash = '';
  return u.toString();
}

/**
 * WebSocket live stream: hello → ready → snapshots. Snapshots are authoritative
 * and replace local state wholesale, so reconnecting simply means "wait for the
 * next snapshot". Reconnects with exponential backoff + jitter.
 */
export class LiveConnection {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastFrameAt = 0;
  private stopped = false;
  private state: LiveState = 'idle';
  private pendingStatus: GlassesStatus | null = null;
  readonly clock = new ClockSync(5);
  private readonly WS: typeof WebSocket;
  private readonly pingMs: number;
  private readonly staleMs: number;
  private readonly maxBackoff: number;

  constructor(private readonly opts: LiveOptions) {
    this.WS = opts.WebSocketImpl ?? globalThis.WebSocket;
    this.pingMs = opts.pingIntervalMs ?? 10_000;
    this.staleMs = opts.staleAfterMs ?? 35_000;
    this.maxBackoff = opts.maxBackoffMs ?? 15_000;
  }

  get currentState(): LiveState {
    return this.state;
  }

  start(): void {
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close(1000, 'client stop');
      } catch {
        /* ignore */
      }
    }
    this.setState('closed', null);
  }

  /** Close and reconnect immediately (e.g. app returned to foreground). */
  reconnectNow(): void {
    if (this.stopped || this.state === 'auth_failed') return;
    if (this.state === 'open' && Date.now() - this.lastFrameAt < this.staleMs) return;
    this.attempt = 0;
    this.dropSocket();
    this.open();
  }

  sendClientStatus(glasses: GlassesStatus): void {
    this.pendingStatus = glasses;
    if (this.state === 'open') this.send({ type: 'client_status', glasses });
  }

  private send(msg: ClientToServer): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  private open(): void {
    if (this.stopped) return;
    this.clearRetry();
    this.setState(this.attempt === 0 ? 'connecting' : 'reconnecting', null);
    let ws: WebSocket;
    try {
      ws = new this.WS(wsUrlFor(this.opts.baseUrl));
    } catch (e) {
      this.scheduleReconnect(e instanceof Error ? e.message : 'Cannot open socket');
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.lastFrameAt = Date.now();
      this.send({ type: 'hello', token: this.opts.token, workshopId: this.opts.workshopId, clientTime: Date.now() });
    };
    ws.onmessage = (ev: MessageEvent) => this.handleFrame(ev.data);
    ws.onerror = () => {
      /* onclose follows */
    };
    ws.onclose = (ev: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopPing();
      if (ev.code === 4401 || ev.code === 4403) {
        this.authFailed(ev.reason || 'The server rejected this device. Sign in again.', ev.code);
        return;
      }
      this.scheduleReconnect(ev.reason || `Connection closed (${ev.code})`);
    };
  }

  private handleFrame(data: unknown): void {
    this.lastFrameAt = Date.now();
    let msg: ServerToClient;
    try {
      msg = JSON.parse(String(data)) as ServerToClient;
    } catch {
      return;
    }
    switch (msg.type) {
      case 'ready': {
        this.attempt = 0;
        this.clock.add(sampleOffset(msg.clientTime, msg.serverTime, Date.now()));
        this.opts.events.onOffset(this.clock.offset);
        this.setState('open', null);
        this.startPing();
        if (this.pendingStatus) this.send({ type: 'client_status', glasses: this.pendingStatus });
        break;
      }
      case 'snapshot':
        if (this.state !== 'open') this.setState('open', null);
        this.opts.events.onSnapshot(msg.snapshot);
        break;
      case 'no_workshop':
        if (this.state !== 'open') this.setState('open', null);
        this.opts.events.onNoWorkshop?.(msg.message);
        break;
      case 'pong':
        this.clock.add(sampleOffset(msg.clientTime, msg.serverTime, Date.now()));
        this.opts.events.onOffset(this.clock.offset);
        break;
      case 'error': {
        const code = msg.code ?? '';
        if (/unauth|forbidden|revoked|invalid_token|401|403/i.test(code)) {
          this.authFailed(msg.message || 'The server rejected this device.');
        }
        break;
      }
    }
  }

  private authFailed(message: string, code?: number): void {
    this.stopped = true;
    this.clearTimers();
    this.dropSocket();
    this.setState('auth_failed', message);
    this.opts.events.onAuthFailed(message, code);
  }

  private scheduleReconnect(error: string | null): void {
    if (this.stopped) return;
    this.attempt += 1;
    const base = Math.min(this.maxBackoff, 500 * 2 ** Math.min(this.attempt - 1, 6));
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    const nextRetryAt = Date.now() + delay;
    this.setState('reconnecting', error, nextRetryAt);
    this.clearRetry();
    this.retryTimer = setTimeout(() => this.open(), delay);
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastFrameAt > this.staleMs) {
        // Half-open socket (common after the phone slept): force a reconnect.
        this.dropSocket();
        this.scheduleReconnect('No data from server');
        return;
      }
      this.send({ type: 'ping', clientTime: Date.now() });
    }, this.pingMs);
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private clearTimers(): void {
    this.clearRetry();
    this.stopPing();
  }

  private dropSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.stopPing();
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  private setState(state: LiveState, error: string | null, nextRetryAt: number | null = null): void {
    this.state = state;
    this.opts.events.onState(state, { attempt: this.attempt, nextRetryAt, error });
  }
}
