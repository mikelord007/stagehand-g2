import type { z } from 'zod';
import {
  ActiveWorkshopResponse,
  ApiError,
  AppSignInResponse,
  AuthMethodsResponse,
  CalendarCandidate,
  CalendarScanResponse,
  CreatePairingCodeResponse,
  GoogleConnectResponse,
  GoogleLoginPollResponse,
  GoogleLoginStartResponse,
  GoogleStatus,
  WorkshopContext,
  type AddContextSourceRequest,
  type ImportCandidateRequest,
  MeResponse,
  PairResponse,
  PairedClient,
  SavedQuestion,
  Snapshot,
  WorkshopSummary,
  type ClientKind,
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

export type { MeResponse } from '@stagehand/shared';

export const ActionResponse = zod.object({ ok: zod.literal(true), duplicate: zod.boolean(), snapshot: Snapshot });
export type ActionResponse = z.infer<typeof ActionResponse>;

export const ExportResponse = zod.object({ unresolvedQuestions: zod.array(SavedQuestion), markdown: zod.string() });
export type ExportResponse = z.infer<typeof ExportResponse>;

const OkResponse = zod.object({ ok: zod.literal(true) }).passthrough();

export interface ApiClientOptions {
  baseUrl: string;
  token?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Called on every 401/403 so the app can prompt to sign in again. */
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

  async request<T>(method: string, path: string, body?: unknown, schema?: z.ZodType<T>, auth = true, timeoutMs = this.timeoutMs): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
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
          ? `The server at ${this.baseUrl} did not answer within ${Math.round(timeoutMs / 1000)} s.`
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
  /** Which sign-in buttons to show. */
  authMethods() {
    return this.request('GET', '/api/auth/methods', undefined, AuthMethodsResponse, false);
  }
  /** Start a Google sign-in: open `authUrl` in the system browser, then poll. */
  googleLoginStart(label?: string) {
    return this.request('POST', '/api/auth/google/start', label ? { label } : {}, GoogleLoginStartResponse, false);
  }
  googleLoginPoll(requestId: string, pollSecret: string) {
    return this.request('POST', '/api/auth/google/poll', { requestId, pollSecret }, GoogleLoginPollResponse, false);
  }
  /** Redeem a setup code printed by the server into a token for this device. */
  setupCode(code: string, label?: string) {
    return this.request('POST', '/api/auth/setup-code', { code: code.trim(), ...(label ? { label } : {}) }, AppSignInResponse, false);
  }
  /** Signs out this device only. */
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
  /** Claude writes the agenda from the workshop's materials. Slow: it reads them first. */
  generateAgenda(wid: string) {
    return this.request('POST', `/api/workshops/${enc(wid)}/agenda/generate`, {}, WorkshopSummary, true, LONG_TIMEOUT_MS);
  }
  deleteWorkshop(wid: string) {
    return this.request('DELETE', `/api/workshops/${enc(wid)}`);
  }
  newSession(wid: string) {
    return this.request('POST', `/api/workshops/${enc(wid)}/sessions`, {});
  }
  /** Account-level code: the device follows whichever workshop is active. */
  createPairingCode(kind: ClientKind) {
    return this.request('POST', '/api/pairing-codes', { kind }, CreatePairingCodeResponse);
  }
  /** Every device of the account. */
  listClients() {
    return this.request('GET', '/api/clients', undefined, zod.array(PairedClient));
  }
  /** The account's active workshop: the one every following device shows. */
  activeWorkshop() {
    return this.request('GET', '/api/active-workshop', undefined, ActiveWorkshopResponse);
  }
  setActiveWorkshop(workshopId: string) {
    return this.request('POST', '/api/active-workshop', { workshopId }, ActiveWorkshopResponse);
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

  /* ------------------------------------------------- google + calendar */

  googleStatus() {
    return this.request('GET', '/api/google/status', undefined, GoogleStatus);
  }
  googleConnect() {
    return this.request('POST', '/api/google/connect', {}, GoogleConnectResponse);
  }
  googleDisconnect() {
    return this.request('POST', '/api/google/disconnect', {}, OkResponse);
  }
  calendarCandidates() {
    return this.request('GET', '/api/calendar/candidates', undefined, zod.array(CalendarCandidate));
  }
  /** Claude reads the events and their materials: allow well over the usual timeout. */
  calendarScan() {
    return this.request('POST', '/api/calendar/scan', {}, CalendarScanResponse, true, LONG_TIMEOUT_MS);
  }
  importCandidate(eventId: string, req: ImportCandidateRequest = {}) {
    return this.request('POST', `/api/calendar/candidates/${enc(eventId)}/import`, req, WorkshopSummary, true, LONG_TIMEOUT_MS);
  }
  ignoreCandidate(eventId: string) {
    return this.request('POST', `/api/calendar/candidates/${enc(eventId)}/ignore`, {}, OkResponse);
  }

  /* ---------------------------------------------------- workshop context */

  getContext(wid: string) {
    return this.request('GET', `/api/workshops/${enc(wid)}/context`, undefined, WorkshopContext);
  }
  addContextSource(wid: string, req: AddContextSourceRequest) {
    return this.request('POST', `/api/workshops/${enc(wid)}/context/sources`, req, WorkshopContext, true, 30_000);
  }
  removeContextSource(wid: string, sourceId: string) {
    return this.request('DELETE', `/api/workshops/${enc(wid)}/context/sources/${enc(sourceId)}`, undefined, WorkshopContext);
  }
  rebuildContext(wid: string) {
    return this.request('POST', `/api/workshops/${enc(wid)}/context/rebuild`, {}, WorkshopContext);
  }
}

/** Calendar scan / import: the server asks Claude to read events and materials (up to ~60 s). */
export const LONG_TIMEOUT_MS = 90_000;

function enc(s: string): string {
  return encodeURIComponent(s);
}

export function describeError(e: unknown): string {
  if (e instanceof ApiRequestError) {
    // Token problems get a generic sign-in hint; sign-in code errors keep the server's message.
    if (e.status === 401 && /^(unauthori[sz]ed|invalid_token|token_\w+|revoked|http_401)$/.test(e.code)) {
      return 'This device is no longer signed in. Sign in again.';
    }
    if (e.status === 403) return 'This device is not allowed to do that.';
    if (e.status === 429) return 'Too many attempts. Wait a minute and try again.';
    return e.message;
  }
  if (e instanceof Error) return e.message;
  return 'Something went wrong.';
}
