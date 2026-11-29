export type HttpResult =
  | { kind: 'ok'; status: number; body: unknown }
  | { kind: 'http'; status: number; code: string | null; message: string }
  | { kind: 'network'; message: string };

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export const REQUEST_TIMEOUT_MS = 10_000;

/** JSON request with timeout; never throws. */
export async function requestJson(
  fetchFn: FetchLike,
  url: string,
  opts: { method?: string; token?: string | null; body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<HttpResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
  const onAbort = (): void => ctrl.abort();
  if (opts.signal?.aborted) ctrl.abort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    const res = await fetchFn(url, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: ctrl.signal,
      credentials: 'omit',
      cache: 'no-store',
    });
    let body: unknown = null;
    const text = await res.text().catch(() => '');
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null;
      }
    }
    if (res.ok) return { kind: 'ok', status: res.status, body };
    const err = (body ?? {}) as { error?: unknown; message?: unknown };
    return {
      kind: 'http',
      status: res.status,
      code: typeof err.error === 'string' ? err.error : null,
      message: typeof err.message === 'string' ? err.message.slice(0, 200) : `HTTP ${res.status}`,
    };
  } catch (e) {
    const aborted = (e as { name?: string })?.name === 'AbortError';
    if (aborted && opts.signal?.aborted) return { kind: 'network', message: 'request cancelled' };
    return { kind: 'network', message: aborted ? 'request timed out' : `network error: ${String((e as Error)?.message ?? e).slice(0, 160)}` };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
