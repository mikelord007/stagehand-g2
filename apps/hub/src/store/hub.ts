import { randomId, type GlassesStatus, type SessionAction, type Snapshot } from '@stagehand/shared';
import { ApiClient, ApiRequestError, describeError, type ActionResponse } from '../api/client';
import { LiveConnection, type LiveState } from '../api/live';
import { loadConfig, saveConfig, type HubConfig } from '../config';
import { Store } from './store';

export type BridgeMode = 'detecting' | 'sdk' | 'none';

export interface Notice {
  id: number;
  tone: 'ok' | 'error';
  text: string;
}

export interface HubState {
  config: HubConfig;
  snapshot: Snapshot | null;
  /** Local clock time of the last authoritative snapshot (WS or HTTP). */
  lastSnapshotAt: number | null;
  live: LiveState;
  liveError: string | null;
  nextRetryAt: number | null;
  /** Local time the backend connection was lost (null while online). */
  offlineSince: number | null;
  clockOffset: number;
  authProblem: string | null;
  loadError: string | null;
  /** The workshop exists but has no current (non-ended) session. */
  noSession: boolean;
  bridgeMode: BridgeMode;
  /** What this device's glasses renderer last reported. */
  glasses: GlassesStatus | null;
  glassesError: string | null;
  notice: Notice | null;
}

/** Distributive omit so each SessionAction variant keeps its own fields. */
export type ActionInput = SessionAction extends infer A ? (A extends SessionAction ? Omit<A, 'clientActionId'> : never) : never;

export interface HubDeps {
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  config?: HubConfig;
  persist?: (cfg: HubConfig) => void;
}

/**
 * Application core shared by the desktop dashboard, the phone plugin UI and
 * the glasses renderer: config, HTTP client, live socket and snapshot state.
 */
export class Hub {
  readonly store: Store<HubState>;
  private live: LiveConnection | null = null;
  private apiClient: ApiClient;
  private noticeSeq = 0;
  private refreshing: Promise<void> | null = null;
  private readonly persist: (cfg: HubConfig) => void;
  private onVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') this.resume();
  };

  constructor(private readonly deps: HubDeps = {}) {
    const config = deps.config ?? loadConfig();
    this.persist = deps.persist ?? saveConfig;
    this.store = new Store<HubState>({
      config,
      snapshot: null,
      lastSnapshotAt: null,
      live: 'idle',
      liveError: null,
      nextRetryAt: null,
      offlineSince: null,
      clockOffset: 0,
      authProblem: null,
      loadError: null,
      noSession: false,
      bridgeMode: 'detecting',
      glasses: null,
      glassesError: null,
      notice: null,
    });
    this.apiClient = this.makeApi(config);
  }

  get state(): HubState {
    return this.store.get();
  }

  get api(): ApiClient {
    return this.apiClient;
  }

  /** Client for an arbitrary server URL (used by onboarding before saving). */
  apiFor(baseUrl: string, token: string | null = null): ApiClient {
    return new ApiClient({ baseUrl, token, fetchImpl: this.deps.fetchImpl });
  }

  private makeApi(cfg: HubConfig): ApiClient {
    return new ApiClient({
      baseUrl: cfg.serverUrl || 'http://invalid.local',
      token: cfg.token,
      fetchImpl: this.deps.fetchImpl,
      onAuthError: (e) => {
        if (e.status === 401) this.store.set({ authProblem: describeError(e) });
      },
    });
  }

  serverNow(): number {
    return Date.now() + this.state.clockOffset;
  }

  isReady(cfg: HubConfig = this.state.config): boolean {
    return Boolean(cfg.serverUrl && cfg.token && cfg.workshopId && cfg.role);
  }

  updateConfig(patch: Partial<HubConfig>): void {
    const prev = this.state.config;
    const next = { ...prev, ...patch };
    this.persist(next);
    const reconnect =
      next.serverUrl !== prev.serverUrl || next.token !== prev.token || next.workshopId !== prev.workshopId;
    this.store.set({ config: next });
    if (reconnect) {
      this.apiClient = this.makeApi(next);
      this.stopLive();
      this.store.set({ snapshot: null, lastSnapshotAt: null, authProblem: null, loadError: null, noSession: false });
      if (this.isReady(next)) this.start();
    }
  }

  /** Forget token + workshop (sign out / re-pair). Keeps the server URL. */
  forgetDevice(): void {
    this.updateConfig({ token: null, role: null, workshopId: null, workshopTitle: null, onboarded: false });
  }

  start(): void {
    if (!this.isReady()) return;
    const cfg = this.state.config;
    this.stopLive();
    this.live = new LiveConnection({
      baseUrl: cfg.serverUrl,
      token: cfg.token!,
      workshopId: cfg.workshopId!,
      WebSocketImpl: this.deps.WebSocketImpl,
      events: {
        onSnapshot: (s) => this.applySnapshot(s),
        onState: (live, info) => {
          const wasOnline = this.state.live === 'open';
          const online = live === 'open';
          this.store.set((st) => ({
            live,
            liveError: info.error,
            nextRetryAt: info.nextRetryAt,
            offlineSince: online ? null : wasOnline || st.offlineSince === null ? Date.now() : st.offlineSince,
          }));
        },
        onOffset: (clockOffset) => this.store.set({ clockOffset }),
        onAuthFailed: (message) => this.store.set({ authProblem: message }),
      },
    });
    // Re-send the latest glasses report on every new connection: renders that
    // happened before pairing/connecting would otherwise never reach the server.
    if (cfg.role === 'plugin' && this.state.glasses) this.live.sendClientStatus(this.state.glasses);
    this.live.start();
    void this.refresh();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility);
      document.addEventListener('visibilitychange', this.onVisibility);
    }
  }

  stop(): void {
    this.stopLive();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.onVisibility);
  }

  private stopLive(): void {
    this.live?.stop();
    this.live = null;
  }

  /** App/WebView came back to the foreground: reconnect and fetch a fresh snapshot. */
  resume(): void {
    if (!this.isReady()) return;
    if (this.state.live === 'auth_failed') return;
    if (!this.live) this.start();
    else this.live.reconnectNow();
    void this.refresh();
  }

  /** HTTP snapshot fetch (independent of the socket). Concurrent calls are coalesced. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const cfg = this.state.config;
    if (!this.isReady(cfg)) return Promise.resolve();
    this.refreshing = (async () => {
      try {
        let sid = this.state.snapshot?.session.id ?? null;
        if (!sid || this.state.snapshot?.session.status === 'ended') {
          const summary = await this.api.getWorkshop(cfg.workshopId!);
          if (summary.workshop.title !== cfg.workshopTitle) this.updateConfigQuiet({ workshopTitle: summary.workshop.title });
          sid = summary.currentSession?.id ?? null;
          if (!sid) {
            this.store.set({ noSession: true, loadError: null });
            return;
          }
        }
        const snap = await this.api.snapshot(sid);
        this.applySnapshot(snap);
        this.store.set({ loadError: null });
      } catch (e) {
        if (e instanceof ApiRequestError && e.status === 404) {
          this.store.set({ loadError: 'This workshop no longer exists on the server.', noSession: false });
        } else {
          this.store.set({ loadError: describeError(e) });
        }
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  private updateConfigQuiet(patch: Partial<HubConfig>): void {
    const next = { ...this.state.config, ...patch };
    this.persist(next);
    this.store.set({ config: next });
  }

  applySnapshot(s: Snapshot): void {
    const cur = this.state.snapshot;
    if (cur && cur.session.id === s.session.id && s.seq < cur.seq) return; // stale frame
    const patch: Partial<HubState> = { snapshot: s, lastSnapshotAt: Date.now(), noSession: false };
    if (!this.live || this.state.live !== 'open') {
      // No socket clock sample yet: estimate from the snapshot itself.
      if (!this.live?.clock.hasSample) patch.clockOffset = s.serverNow - Date.now();
    }
    this.store.set(patch);
  }

  /**
   * POST a SessionAction with a fresh clientActionId. Network failures are retried
   * with the SAME id so the server can de-duplicate.
   */
  async act(input: ActionInput, opts: { retries?: number } = {}): Promise<ActionResponse> {
    const sid = this.state.snapshot?.session.id;
    if (!sid) throw new ApiRequestError(0, 'no_session', 'No workshop session is loaded yet.');
    const action = { ...input, clientActionId: randomId('act') } as SessionAction;
    const retries = opts.retries ?? 2;
    let lastErr: unknown;
    for (let i = 0; i <= retries; i++) {
      try {
        const res = await this.api.action(sid, action);
        this.applySnapshot(res.snapshot);
        return res;
      } catch (e) {
        lastErr = e;
        if (!(e instanceof ApiRequestError) || !e.isNetwork) break;
        await new Promise((r) => setTimeout(r, 300 * (i + 1)));
      }
    }
    throw lastErr;
  }

  async newSession(): Promise<void> {
    const wid = this.state.config.workshopId;
    if (!wid) return;
    await this.api.newSession(wid);
    this.store.set({ snapshot: null, noSession: false });
    await this.refresh();
  }

  reportGlasses(status: GlassesStatus, error: string | null): void {
    this.store.set({ glasses: status, glassesError: error });
    if (this.state.config.role === 'plugin') this.live?.sendClientStatus(status);
  }

  notify(tone: Notice['tone'], text: string): void {
    this.store.set({ notice: { id: ++this.noticeSeq, tone, text } });
  }

  clearNotice(id: number): void {
    if (this.state.notice?.id === id) this.store.set({ notice: null });
  }
}
