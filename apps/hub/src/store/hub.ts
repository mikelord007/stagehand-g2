import { randomId, type ActiveWorkshopResponse, type GlassesStatus, type SessionAction, type Snapshot } from '@stagehand/shared';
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

export interface ActiveWorkshop extends ActiveWorkshopResponse {
  /**
   * Whether the followed workshop has a run going (running/paused). Only looked up
   * when it differs from the workshop open in this dashboard; null = unknown.
   */
  otherIsLive: boolean | null;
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
  /** Plugin only: the owner has no workshop yet, so there is nothing to follow. */
  noWorkshop: boolean;
  /** Owner only: the workshop paired devices follow right now (null = not loaded yet). */
  activeWorkshop: ActiveWorkshop | null;
  bridgeMode: BridgeMode;
  /** What this device's glasses renderer last reported. */
  glasses: GlassesStatus | null;
  glassesError: string | null;
  notice: Notice | null;
}

const LIVE_STATUSES = new Set(['running', 'paused']);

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
 *
 * Devices (phone plugin, extension) are paired to the owner's account and
 * follow the owner's active workshop. A plugin therefore adopts whatever
 * workshop the server sends; the owner dashboard tells the server which
 * workshop to make active when the owner switches.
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
      noWorkshop: false,
      activeWorkshop: null,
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

  /** Plugins follow the owner's active workshop, so they need no workshop of their own. */
  isReady(cfg: HubConfig = this.state.config): boolean {
    return Boolean(cfg.serverUrl && cfg.token && cfg.role && (cfg.role === 'plugin' || cfg.workshopId));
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
      this.store.set({ snapshot: null, lastSnapshotAt: null, authProblem: null, loadError: null, noSession: false, noWorkshop: false });
      if (this.isReady(next)) this.start();
    }
    // The owner switched workshops in the dashboard: paired devices follow it.
    if (next.role === 'owner' && next.token && next.workshopId && next.workshopId !== prev.workshopId) {
      this.followWorkshop(next.workshopId, next.workshopTitle);
    }
  }

  /** Forget token + workshop (sign out / re-pair). Keeps the server URL. */
  forgetDevice(): void {
    this.updateConfig({ token: null, role: null, workshopId: null, workshopTitle: null, onboarded: false });
  }

  /** Owner: make this the workshop the extension and phone follow (fire-and-forget). */
  private followWorkshop(workshopId: string, title: string | null): void {
    this.api
      .setActiveWorkshop(workshopId)
      .then((a) => this.storeActive(a))
      .catch((e: unknown) => {
        this.notify('error', `Your extension and phone could not be switched to “${title ?? 'this workshop'}”: ${describeError(e)}`);
      });
  }

  /** Owner: fetch which workshop paired devices follow (quiet on failure; informational only). */
  async loadActiveWorkshop(): Promise<void> {
    const cfg = this.state.config;
    if (cfg.role !== 'owner' || !cfg.token) return;
    try {
      await this.storeActive(await this.api.activeWorkshop());
    } catch {
      /* informational only */
    }
  }

  private async storeActive(a: ActiveWorkshopResponse): Promise<void> {
    let otherIsLive: boolean | null = null;
    if (a.workshopId && a.workshopId !== this.state.config.workshopId) {
      try {
        const sum = await this.api.getWorkshop(a.workshopId);
        otherIsLive = LIVE_STATUSES.has(sum.currentSession?.status ?? '');
      } catch {
        otherIsLive = null;
      }
    }
    this.store.set({ activeWorkshop: { workshopId: a.workshopId, workshopTitle: a.workshopTitle, otherIsLive } });
  }

  /** Plugin: the server now serves another workshop; follow it on the same socket. */
  private adoptWorkshop(workshopId: string, title: string | null): void {
    const cfg = this.state.config;
    if (cfg.workshopId !== workshopId || (title !== null && cfg.workshopTitle !== title)) {
      this.updateConfigQuiet({ workshopId, workshopTitle: title ?? (cfg.workshopId === workshopId ? cfg.workshopTitle : null) });
    }
    if (this.state.noWorkshop) this.store.set({ noWorkshop: false });
  }

  /** Plugin: the owner has no workshop yet. */
  private enterNoWorkshop(): void {
    const cfg = this.state.config;
    if (cfg.workshopId || cfg.workshopTitle) this.updateConfigQuiet({ workshopId: null, workshopTitle: null });
    this.store.set({ noWorkshop: true, snapshot: null, lastSnapshotAt: null, noSession: false, loadError: null });
  }

  start(): void {
    if (!this.isReady()) return;
    const cfg = this.state.config;
    this.stopLive();
    this.live = new LiveConnection({
      baseUrl: cfg.serverUrl,
      token: cfg.token!,
      // Plugins: the server ignores this and serves the owner's active workshop.
      workshopId: cfg.workshopId ?? '',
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
        onNoWorkshop: () => {
          if (this.state.config.role === 'plugin') this.enterNoWorkshop();
        },
      },
    });
    // Re-send the latest glasses report on every new connection: renders that
    // happened before pairing/connecting would otherwise never reach the server.
    if (cfg.role === 'plugin' && this.state.glasses) this.live.sendClientStatus(this.state.glasses);
    this.live.start();
    void this.refresh();
    void this.loadActiveWorkshop();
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
    void this.loadActiveWorkshop();
  }

  /** HTTP snapshot fetch (independent of the socket). Concurrent calls are coalesced. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (!this.isReady(this.state.config)) return Promise.resolve();
    this.refreshing = this.load(true).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async load(allowRetry: boolean): Promise<void> {
    const cfg = this.state.config;
    const plugin = cfg.role === 'plugin';
    try {
      let sid = this.state.snapshot?.session.id ?? null;
      if (!sid || this.state.snapshot?.session.status === 'ended') {
        let wid = cfg.workshopId;
        if (plugin) {
          // Devices follow the owner's active workshop, which may have changed while we were away.
          const a = await this.api.activeWorkshop();
          if (!a.workshopId) {
            this.enterNoWorkshop();
            return;
          }
          this.adoptWorkshop(a.workshopId, a.workshopTitle);
          wid = a.workshopId;
        }
        if (!wid) return;
        const summary = await this.api.getWorkshop(wid);
        if (summary.workshop.title !== this.state.config.workshopTitle) this.updateConfigQuiet({ workshopTitle: summary.workshop.title });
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
        if (plugin && allowRetry) {
          // The workshop we knew is no longer the active one: look it up again.
          this.store.set({ snapshot: null, lastSnapshotAt: null });
          return this.load(false);
        }
        this.store.set({ loadError: 'This workshop no longer exists on the server.', noSession: false });
      } else {
        this.store.set({ loadError: describeError(e) });
      }
    }
  }

  private updateConfigQuiet(patch: Partial<HubConfig>): void {
    const next = { ...this.state.config, ...patch };
    this.persist(next);
    this.store.set({ config: next });
  }

  applySnapshot(s: Snapshot): void {
    const cur = this.state.snapshot;
    if (cur && cur.session.id === s.session.id && s.seq < cur.seq) return; // stale frame
    const role = this.state.config.role;
    // A plugin follows the owner's active workshop: a snapshot of another workshop means it switched.
    if (role === 'plugin') this.adoptWorkshop(s.workshop.id, s.workshop.title);
    // Starting or ending a run can change which workshop devices follow.
    const statusChanged = cur !== null && (cur.session.id !== s.session.id || cur.session.status !== s.session.status);
    if (role === 'owner' && statusChanged && this.live) void this.loadActiveWorkshop();
    const patch: Partial<HubState> = { snapshot: s, lastSnapshotAt: Date.now(), noSession: false, noWorkshop: false };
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
