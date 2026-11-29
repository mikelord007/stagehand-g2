import { randomId, type ActiveWorkshopResponse, type GlassesStatus, type SessionAction, type Snapshot } from '@stagehand/shared';
import { ApiClient, ApiRequestError, describeError, type ActionResponse, type MeResponse } from '../api/client';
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
   * Whether the active workshop has a run going (running/paused). Only looked up
   * when it differs from the workshop open here; null = unknown.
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
  /** The account has no workshop yet, so there is nothing to follow. */
  noWorkshop: boolean;
  /**
   * True while this device shows the account's active workshop and switches with it (the default).
   * False only after the user opened a workshop here while another one is running live.
   */
  following: boolean;
  /** The account's active workshop: the one every following device shows (null = not loaded yet). */
  activeWorkshop: ActiveWorkshop | null;
  /** What the server says about this device's token (null until /api/me answered). */
  me: MeResponse | null;
  bridgeMode: BridgeMode;
  /** What this device's glasses renderer last reported. */
  glasses: GlassesStatus | null;
  glassesError: string | null;
  notice: Notice | null;
}

const LIVE_STATUSES = new Set(['running', 'paused']);

/** State that belongs to one workshop's run; dropped whenever the workshop shown here changes. */
const CLEARED = { snapshot: null, lastSnapshotAt: null, loadError: null, noSession: false, noWorkshop: false } as const;

/** Distributive omit so each SessionAction variant keeps its own fields. */
export type ActionInput = SessionAction extends infer A ? (A extends SessionAction ? Omit<A, 'clientActionId'> : never) : never;

export interface HubDeps {
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  config?: HubConfig;
  persist?: (cfg: HubConfig) => void;
}

/**
 * Application core shared by the app screens and the glasses renderer: config,
 * HTTP client, live socket and snapshot state.
 *
 * Every signed-in app instance (the phone WebView in the Even app, or a browser)
 * has full account rights. By default it follows the account's active workshop:
 * the socket says hello with an empty workshop id and the app adopts whatever
 * workshop the snapshots are for. Picking a workshop makes it the active one for
 * every device; only when another workshop is running live (so the server keeps
 * that one active) does this device show the picked one on its own.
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
      following: true,
      activeWorkshop: null,
      me: null,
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

  /** Signed in to a server. No workshop is needed: the app follows the account's active one. */
  isReady(cfg: HubConfig = this.state.config): boolean {
    return Boolean(cfg.serverUrl && cfg.token);
  }

  updateConfig(patch: Partial<HubConfig>): void {
    const prev = this.state.config;
    const next = { ...prev, ...patch };
    this.persist(next);
    this.store.set({ config: next });
    if (next.serverUrl !== prev.serverUrl || next.token !== prev.token) {
      // Another server or another sign-in: start over, following the account's active workshop.
      this.apiClient = this.makeApi(next);
      this.stopLive();
      this.store.set({ ...CLEARED, authProblem: null, following: true, activeWorkshop: null, me: null });
      if (this.isReady(next)) this.start();
      return;
    }
    if (next.workshopId === prev.workshopId || !this.isReady(next)) return;
    if (next.workshopId) {
      void this.openWorkshop(next.workshopId, next.workshopTitle);
    } else {
      // No workshop chosen any more (it was deleted, or a new one is being set up): follow the account again.
      this.stopLive();
      this.store.set({ ...CLEARED, following: true });
      this.start();
    }
  }

  /** Forget the sign-in and the workshop (sign out). Keeps the server URL. */
  forgetDevice(): void {
    this.updateConfig({ token: null, clientId: null, email: null, workshopId: null, workshopTitle: null, onboarded: false });
  }

  /** Sign out this device only; other devices of the account stay signed in. */
  signOut(): void {
    void this.api.logout().catch(() => undefined);
    this.forgetDevice();
  }

  /**
   * The user picked a workshop: show it now and make it the account's active one, so every
   * device follows. If another workshop is running live the server keeps that one active;
   * then only this device shows the picked workshop, on a socket of its own.
   */
  private async openWorkshop(workshopId: string, title: string | null): Promise<void> {
    this.stopLive();
    this.store.set({ ...CLEARED, following: false });
    void this.refresh();
    const still = () => this.state.config.workshopId === workshopId && this.isReady();
    let following = false;
    try {
      const a = await this.api.setActiveWorkshop(workshopId);
      if (!still()) return;
      following = a.workshopId === workshopId;
      await this.storeActive(a);
    } catch (e) {
      this.notify('error', `Your other devices could not be switched to “${title ?? 'this workshop'}”: ${describeError(e)}`);
    }
    if (!still()) return;
    this.store.set({ following });
    this.start();
  }

  /** Fetch the account's active workshop (quiet on failure; informational only). */
  async loadActiveWorkshop(): Promise<void> {
    if (!this.isReady()) return;
    try {
      const a = await this.api.activeWorkshop();
      await this.storeActive(a);
      // The workshop opened here became the active one (the other run ended): follow again.
      if (!this.state.following && a.workshopId && a.workshopId === this.state.config.workshopId && this.live) {
        this.store.set({ following: true });
        this.start();
      }
    } catch {
      /* informational only */
    }
  }

  /** Ask the server who this device is: its id in the device list and the account email. */
  async loadMe(): Promise<void> {
    const token = this.state.config.token;
    if (!token) return;
    try {
      const me = await this.api.me();
      if (this.state.config.token !== token) return;
      this.store.set({ me });
      const cfg = this.state.config;
      const email = me.email ?? null;
      const clientId = me.clientId ?? null;
      if (cfg.clientId !== clientId || cfg.email !== email) this.updateConfigQuiet({ clientId, email });
      // A sign-in stored by an older version learns its device id here; report the glasses now.
      if (this.state.glasses && this.canReport(this.state.glasses)) this.live?.sendClientStatus(this.state.glasses);
    } catch {
      /* informational only; a rejected token is reported through onAuthError */
    }
  }

  /** Only a device with a row in the device list, running inside the Even app, reports its glasses. */
  private canReport(status: GlassesStatus): boolean {
    return Boolean(this.state.config.clientId) && (status.bridge || this.state.bridgeMode === 'sdk');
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

  /** The server now serves another workshop; follow it on the same socket. */
  private adoptWorkshop(workshopId: string, title: string | null): void {
    const cfg = this.state.config;
    if (cfg.workshopId !== workshopId || (title !== null && cfg.workshopTitle !== title)) {
      this.updateConfigQuiet({ workshopId, workshopTitle: title ?? (cfg.workshopId === workshopId ? cfg.workshopTitle : null) });
    }
    if (this.state.noWorkshop) this.store.set({ noWorkshop: false });
  }

  /** The account has no workshop yet. */
  private enterNoWorkshop(): void {
    const cfg = this.state.config;
    if (cfg.workshopId || cfg.workshopTitle) this.updateConfigQuiet({ workshopId: null, workshopTitle: null });
    this.store.set({ noWorkshop: true, snapshot: null, lastSnapshotAt: null, noSession: false, loadError: null });
  }

  start(): void {
    if (!this.isReady()) return;
    const cfg = this.state.config;
    this.stopLive();
    // A stored workshop id is only a hint for the first paint; it never pins the socket.
    if (!this.state.following && !cfg.workshopId) this.store.set({ following: true });
    const following = this.state.following;
    this.live = new LiveConnection({
      baseUrl: cfg.serverUrl,
      token: cfg.token!,
      workshopId: following ? '' : cfg.workshopId!,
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
        onAuthFailed: (message, code) => {
          if (code === 4403 && !this.state.following) {
            // The workshop opened here is gone (or not this account's): go back to following.
            this.updateConfigQuiet({ workshopId: null, workshopTitle: null });
            this.stopLive();
            this.store.set({ ...CLEARED, following: true });
            this.start();
            return;
          }
          this.store.set({ authProblem: message });
        },
        onNoWorkshop: () => {
          if (this.state.following) this.enterNoWorkshop();
        },
      },
    });
    // Re-send the latest glasses report on every new connection: renders that
    // happened before signing in/connecting would otherwise never reach the server.
    if (this.state.glasses && this.canReport(this.state.glasses)) this.live.sendClientStatus(this.state.glasses);
    this.live.start();
    void this.refresh();
    void this.loadActiveWorkshop();
    if (!this.state.me) void this.loadMe();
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
    const following = this.state.following;
    try {
      let sid = this.state.snapshot?.session.id ?? null;
      if (!sid || this.state.snapshot?.session.status === 'ended') {
        let wid = cfg.workshopId;
        if (following) {
          // The account's active workshop may have changed while we were away.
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
        if (allowRetry) {
          // The workshop we knew is gone or no longer the active one: look the active one up again.
          this.store.set({ snapshot: null, lastSnapshotAt: null });
          if (!following) {
            this.updateConfigQuiet({ workshopId: null, workshopTitle: null });
            this.stopLive();
            this.store.set({ following: true });
            this.start();
            return;
          }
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
    if (this.state.following) {
      // Following the active workshop: a snapshot of another workshop means it switched.
      this.adoptWorkshop(s.workshop.id, s.workshop.title);
    } else if (this.state.config.workshopId && s.workshop.id !== this.state.config.workshopId) {
      return; // a late frame of a workshop that is not the one opened here
    }
    // Starting or ending a run can change which workshop is the active one.
    const statusChanged = cur !== null && (cur.session.id !== s.session.id || cur.session.status !== s.session.status);
    if (statusChanged && this.live) void this.loadActiveWorkshop();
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
    if (this.canReport(status)) this.live?.sendClientStatus(status);
  }

  notify(tone: Notice['tone'], text: string): void {
    this.store.set({ notice: { id: ++this.noticeSeq, tone, text } });
  }

  clearNotice(id: number): void {
    if (this.state.notice?.id === id) this.store.set({ notice: null });
  }
}
