import { DEFAULT_SETTINGS, initialTimer, type Alert, type AnswerDraft, type PairedClient, type PairResponse, type SavedQuestion, type Snapshot, type WorkshopContext } from '@stagehand/shared';
import type { EvenHubEvent } from '@evenrealities/even_hub_sdk';
import type { HubConfig } from '../src/config';
import { Hub } from '../src/store/hub';
import type { BridgeLike } from '../src/glasses/sdkRenderer';

export const T0 = 1_700_000_000_000;

export function makeSnapshot(over: Partial<Snapshot> = {}, sessionOver: Partial<Snapshot['session']> = {}): Snapshot {
  const base: Snapshot = {
    serverNow: T0,
    seq: 1,
    workshop: {
      id: 'w1',
      ownerId: 'o1',
      title: 'Intro to Web Deploys',
      totalDurationSec: 3600,
      sections: [
        { id: 's1', title: 'Welcome', plannedSec: 600, cue: 'Check audio' },
        { id: 's2', title: 'Deploy', plannedSec: 2400, cue: '' },
        { id: 's3', title: 'Q&A', plannedSec: 600, cue: '' },
      ],
      settings: { ...DEFAULT_SETTINGS },
      calendar: null,
      createdAt: T0,
      updatedAt: T0,
      revision: 3,
    },
    session: {
      id: 'sess1',
      workshopId: 'w1',
      ownerId: 'o1',
      status: 'ready',
      timer: initialTimer(),
      createdAt: T0,
      updatedAt: T0,
      revision: 1,
      ...sessionOver,
    },
    alerts: [],
    focusAlertId: null,
    savedQuestions: [],
    milestone: null,
    status: {
      capture: [],
      ai: { mode: 'ai', provider: 'anthropic', model: 'claude', reason: null, lastSuccessAt: null, lastErrorAt: null, tokensUsed: 0, tokenBudget: 1000 },
      plugins: [],
    },
    messageCount: 0,
    context: { status: 'empty', sourceCount: 0, updatedAt: null },
  };
  return { ...base, ...over };
}

export function makeAlert(over: Partial<Alert> = {}): Alert {
  return {
    id: 'a1',
    sessionId: 'sess1',
    clusterId: 'c1',
    category: 'session_problem',
    topic: 'audio',
    severity: 2,
    title: 'Audio issue',
    body: 'Several people cannot hear you',
    supportingMessageIds: ['m1', 'm2', 'm3'],
    evidence: [
      { id: 'm1', authorName: 'Ana', text: "can't hear you", observedAt: T0 - 5000, isRecovery: false },
      { id: 'm2', authorName: 'Bo', text: 'no audio here', observedAt: T0 - 3000, isRecovery: false },
    ],
    distinctAuthorCount: 3,
    identityNote: null,
    recoveredAuthorCount: 0,
    firstObservedAt: T0 - 5000,
    lastObservedAt: T0 - 3000,
    raisedAt: T0 - 2000,
    status: 'open',
    statusChangedAt: null,
    recurrence: 0,
    classifiedBy: 'rules',
    answer: null,
    latencyMs: 120,
    revision: 1,
    ...over,
  };
}

export function makeAnswer(over: Partial<AnswerDraft> = {}): AnswerDraft {
  return {
    status: 'ready',
    text: 'Run `npm run deploy -- --prod` from the repo root; the slides (step 4) show the env vars it needs.',
    glassesText: 'npm run deploy -- --prod (slide step 4)',
    sources: ['Deploy slides'],
    reason: null,
    edited: false,
    outboxId: null,
    updatedAt: T0,
    ...over,
  };
}

export function makeContext(over: Partial<WorkshopContext> = {}): WorkshopContext {
  return {
    workshopId: 'w1',
    status: 'ready',
    sources: [
      { id: 'src1', kind: 'google_slides', title: 'Deploy slides', url: 'https://docs.google.com/presentation/d/abc', chars: 4200, status: 'ok', error: null, manual: false, fetchedAt: T0 },
      { id: 'src2', kind: 'web_page', title: 'Host docs', url: 'https://host.example/docs', chars: 0, status: 'failed', error: 'HTTP 403', manual: true, fetchedAt: T0 },
    ],
    brief: 'Workshop on deploying a web app with env vars.',
    error: null,
    updatedAt: T0,
    ...over,
  };
}

export function makeQuestion(over: Partial<SavedQuestion> = {}): SavedQuestion {
  return {
    id: 'q1',
    sessionId: 'sess1',
    text: 'How do I set env vars on the host?',
    sourceAlertId: null,
    evidence: [{ id: 'm9', authorName: 'Cy', text: 'how do env vars work?', observedAt: T0, isRecovery: false }],
    status: 'open',
    createdAt: T0,
    updatedAt: T0,
    revision: 1,
    ...over,
  };
}

/** A device of the account (not of one workshop). */
export function makeClient(over: Partial<PairedClient> = {}): PairedClient {
  return {
    id: 'cl1',
    ownerId: 'o1',
    kind: 'extension',
    label: 'Chrome on laptop',
    createdAt: T0,
    lastSeenAt: T0,
    revokedAt: null,
    expiresAt: Date.now() + 30 * 86_400_000,
    ...over,
  };
}

/** POST /api/pair answer; the followed workshop may be null (the account has none yet). */
export function makePairResponse(over: Partial<PairResponse> = {}): PairResponse {
  return { token: 'plugin_tok_123456', clientId: 'cl1', kind: 'plugin', workshopId: 'w1', workshopTitle: 'Intro', expiresAt: T0 + 1e9, ...over };
}

export const READY_CONFIG: HubConfig = {
  serverUrl: 'http://stagehand.test',
  token: 'tok_plugin_0123456789',
  clientId: 'cl1',
  email: null,
  workshopId: 'w1',
  workshopTitle: 'Intro to Web Deploys',
  onboarded: true,
};

export interface Call {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

export type Route = (call: Call) => { status?: number; body?: unknown } | Promise<{ status?: number; body?: unknown }> | 'network-error';

/** fetch mock: routes keyed by "METHOD /path" (path without origin; prefix match on longest key). */
export function mockFetch(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = new URL(url).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const call: Call = { method, url, body, headers: (init?.headers as Record<string, string>) ?? {} };
    calls.push(call);
    const key = Object.keys(routes)
      .filter((k) => {
        const [m, p] = k.split(' ');
        return m === method && (p === path || (p!.endsWith('*') && path.startsWith(p!.slice(0, -1))));
      })
      .sort((a, b) => b.length - a.length)[0];
    if (!key) return new Response(JSON.stringify({ error: 'not_found', message: `No route ${method} ${path}` }), { status: 404 });
    const r = await routes[key]!(call);
    if (r === 'network-error') throw new TypeError('Failed to fetch');
    return new Response(r.body === undefined ? '' : JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'Content-Type': 'application/json' } });
  };
  return { impl: impl as typeof fetch, calls };
}

/** Minimal WebSocket stand-in; tests drive it with serverSend()/serverClose(). */
export class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static reset() {
    FakeWebSocket.instances = [];
  }
  static get last(): FakeWebSocket {
    return FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  }
  readyState = 0;
  sent: unknown[] = [];
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  serverOpen() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  serverSend(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent);
  }
  serverClose(code = 1006, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason } as CloseEvent);
  }
  /** Open + ready + snapshot in one go. */
  accept(snapshot: Snapshot) {
    this.serverOpen();
    this.serverSend({ type: 'ready', serverTime: snapshot.serverNow, clientTime: Date.now(), kind: 'plugin' });
    this.serverSend({ type: 'snapshot', snapshot });
  }
}

export function asWsImpl(): typeof WebSocket {
  return FakeWebSocket as unknown as typeof WebSocket;
}

export function makeHub(opts: { config?: Partial<HubConfig>; routes?: Record<string, Route> } = {}) {
  const config = { ...READY_CONFIG, ...opts.config };
  const fetchMock = mockFetch({
    // Devices follow the account's active workshop; by default that is the configured one.
    'GET /api/active-workshop': () => ({ body: { workshopId: hub.state.config.workshopId, workshopTitle: hub.state.config.workshopTitle } }),
    ...opts.routes,
  });
  const saved: HubConfig[] = [];
  // The default active-workshop route reads hub lazily (only once requests are made).
  const hub: Hub = new Hub({
    config,
    fetchImpl: fetchMock.impl,
    WebSocketImpl: asWsImpl(),
    persist: (c) => saved.push(c),
  });
  return { hub, fetchMock, saved };
}

/** Recording fake of the Even bridge. */
export class FakeBridge implements BridgeLike {
  calls: { method: string; arg: unknown }[] = [];
  createResult: number = 0;
  rebuildResult = true;
  upgradeResult = true;
  private listeners = new Set<(e: EvenHubEvent) => void>();

  async createStartUpPageContainer(c: unknown) {
    this.calls.push({ method: 'createStartUpPageContainer', arg: JSON.parse(JSON.stringify(c)) });
    return this.createResult;
  }
  async rebuildPageContainer(c: unknown) {
    this.calls.push({ method: 'rebuildPageContainer', arg: JSON.parse(JSON.stringify(c)) });
    return this.rebuildResult;
  }
  async textContainerUpgrade(c: unknown) {
    this.calls.push({ method: 'textContainerUpgrade', arg: JSON.parse(JSON.stringify(c)) });
    return this.upgradeResult;
  }
  async shutDownPageContainer(mode?: number) {
    this.calls.push({ method: 'shutDownPageContainer', arg: mode });
    return true;
  }
  onEvenHubEvent(cb: (e: EvenHubEvent) => void) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  /** Raw host-style payloads (plain objects, fields may be missing like protobuf zero values). */
  emit(e: Record<string, unknown>) {
    for (const l of [...this.listeners]) l(e as EvenHubEvent);
  }
  get listenerCount() {
    return this.listeners.size;
  }
  methods(): string[] {
    return this.calls.map((c) => c.method);
  }
  clear() {
    this.calls = [];
  }
}

export async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setTimeout(r, 0));
}
