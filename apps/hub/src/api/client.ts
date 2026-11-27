import type { z } from 'zod';
import {
  ApiError,
  CreatePairingCodeResponse,
  OwnerLoginResponse,
  PairResponse,
  PairedClient,
  SavedQuestion,
  Snapshot,
  WorkshopSummary,
  type ClientKind,
  type ReplayScenarioId,
  type SessionAction,
  type WorkshopInput,
  type WorkshopPatch,
} from '@stagehand/shared';
import { z as zod } from 'zod';

/** Typed failure of an API call. `status` 0 = network failure / timeout. */
export class ApiRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
  get isNetwork(): boolean {
    return this.status === 0;
  }
  get isAuth(): boolean {
    return this.status === 401 || this.status === 403;
  }
  get isConflict(): boolean {
    return this.status === 409;
  }
}

export const HealthResponse = zod.object({
  ok: zod.literal(true),
  version: zod.string(),
  time: zod.number(),
  ai: zod.object({ mode: zod.string(), provider: zod.string(), model: zod.string().nullable() }).partial().optional(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

export const MeResponse = zod.object({
  kind: zod.enum(['owner', 'plugin', 'extension']),
  ownerId: zod.string(),
  workshopId: zod.string().nullable(),
  clientId: zod.string().nullable(),
});
export type MeResponse = z.infer<typeof MeResponse>;

export const ActionResponse = zod.object({ ok: zod.literal(true), duplicate: zod.boolean(), snapshot: Snapshot });
export type ActionResponse = z.infer<typeof ActionResponse>;

export const ExportResponse = zod.object({ unresolvedQuestions: zod.array(SavedQuestion), markdown: zod.string() });
export type ExportResponse = z.infer<typeof ExportResponse>;

const OkResponse = zod.object({ ok: zod.literal(true) }).passthrough();
const ReplayResponse = zod.object({ ok: zod.literal(true), scenario: zod.string(), messageCount: zod.number() });

export interface ApiClientOptions {
  baseUrl: string;
  token?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Called on every 401/403 so the app can prompt to sign in / re-pair. */
  onAuthError?: (err: ApiRequestError) => void;
}

/**
 * Thin fetch wrapper. Responses are validated with the shared zod schemas;
 * a schema mismatch is logged and the raw payload is still used, so a minor
 * server/client drift degrades gracefully instead of blanking the UI.
 */
export class ApiClient {
  readonly baseUrl: string;
  token: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onAuthError: ((err: ApiRequestError) => void) | undefined;

  constructor(opts: ApiClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token ?? null;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.fetchImpl = opts.fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.onAuthError = opts.onAuthError;
  }

  async request<T>(method: string, path: string, body?: unknown, schema?: z.ZodType<T>, auth = true): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e) {
      const aborted = ctrl.signal.aborted;
      throw new ApiRequestError(
        0,
        aborted ? 'timeout' : 'network',
        aborted
          ? `The server at ${this.baseUrl} did not answer within ${Math.round(this.timeoutMs / 1000)} s.`
          : `Cannot reach the server at ${this.baseUrl}. Check the address and that the server is running.${e instanceof Error && e.message ? ` (${e.message})` : ''}`,
      );
    } finally {
      clearTimeout(timer);
    }
    let payload: unknown = null;
    const text = await res.text().catch(() => '');
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!res.ok) {
      const parsed = ApiError.safeParse(payload);
      const err = new ApiRequestError(
        res.status,
        parsed.success ? parsed.data.error : `http_${res.status}`,
        parsed.success ? parsed.data.message : `Request failed (${res.status} ${res.statusText || ''})`.trim(),
      );
      if (err.isAuth && auth) this.onAuthError?.(err);
      throw err;
    }
    if (!schema) return payload as T;
    const checked = schema.safeParse(payload);
    if (!checked.success) {
      console.warn(`[stagehand] response of ${method} ${path} did not match schema`, checked.error.issues.slice(0, 5));
      if (payload === null || typeof payload !== 'object') {
        throw new ApiRequestError(res.status, 'invalid_response', 'The server sent an unexpected response.');
      }
      return payload as T;
    }
    return checked.data;
  }

  /* ----------------------------------------------------------- endpoints */

  health(): Promise<HealthResponse> {
    return this.request('GET', '/api/health', undefined, HealthResponse, false);
  }
  ownerLogin(code: string) {
    return this.request('POST', '/api/auth/owner-login', { code: code.trim() }, OwnerLoginResponse, false);
  }
  logout() {
    return this.request('POST', '/api/auth/logout', {}, OkResponse);
  }
  me() {
    return this.request('GET', '/api/me', undefined, MeResponse);
  }
  pair(code: string, label: string, kind: ClientKind): Promise<PairResponse> {
    return this.request('POST', '/api/pair', { code: code.trim(), label, kind }, PairResponse, false);
  }
  listWorkshops() {
    return this.request('GET', '/api/workshops', undefined, zod.array(WorkshopSummary));
  }
  createWorkshop(input: WorkshopInput) {
    return this.request('POST', '/api/workshops', input, WorkshopSummary);
  }
  getWorkshop(wid: string) {
    return this.request('GET', `/api/workshops/${enc(wid)}`, undefined, WorkshopSummary);
  }
  patchWorkshop(wid: string, patch: WorkshopPatch) {
    return this.request('PATCH', `/api/workshops/${enc(wid)}`, patch, WorkshopSummary);
  }
  deleteWorkshop(wid: string) {
    return this.request('DELETE', `/api/workshops/${enc(wid)}`);
  }
  newSession(wid: string) {
    return this.request('POST', `/api/workshops/${enc(wid)}/sessions`, {});
  }
  createPairingCode(wid: string, kind: ClientKind) {
    return this.request('POST', `/api/workshops/${enc(wid)}/pairing-codes`, { kind }, CreatePairingCodeResponse);
  }
  listClients(wid: string) {
    return this.request('GET', `/api/workshops/${enc(wid)}/clients`, undefined, zod.array(PairedClient));
  }
  revokeClient(cid: string) {
    return this.request('POST', `/api/clients/${enc(cid)}/revoke`, {}, OkResponse);
  }
  snapshot(sid: string) {
    return this.request('GET', `/api/sessions/${enc(sid)}/snapshot`, undefined, Snapshot);
  }
  action(sid: string, action: SessionAction) {
    return this.request('POST', `/api/sessions/${enc(sid)}/actions`, action, ActionResponse);
  }
  deleteMessages(sid: string) {
    return this.request('DELETE', `/api/sessions/${enc(sid)}/messages`);
  }
  exportSession(sid: string) {
    return this.request('GET', `/api/sessions/${enc(sid)}/export`, undefined, ExportResponse);
  }
  replay(sid: string, scenario: ReplayScenarioId, speed: number) {
    return this.request('POST', `/api/sessions/${enc(sid)}/replay`, { scenario, speed }, ReplayResponse);
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

export function describeError(e: unknown): string {
  if (e instanceof ApiRequestError) {
    // Token problems get a generic re-pair hint; login/pair code errors keep the server's message.
    if (e.status === 401 && /^(unauthori[sz]ed|invalid_token|token_\w+|revoked|http_401)$/.test(e.code)) {
      return 'This device is no longer authorised. Sign in or pair again.';
    }
    if (e.status === 403) return 'This device is not allowed to do that.';
    if (e.status === 429) return 'Too many attempts. Wait a minute and try again.';
    return e.message;
  }
  if (e instanceof Error) return e.message;
  return 'Something went wrong.';
}
