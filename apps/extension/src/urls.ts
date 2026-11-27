/** URL helpers shared by the worker and the popup (zod-free). */

/** Origins the extension may capture from (must mirror manifest host_permissions). */
export const MEETING_URL_PATTERNS = ['https://meet.google.com/*', 'https://app.zoom.us/*', 'https://*.zoom.us/*'];

export function platformForUrl(url: string | undefined): 'meet' | 'zoom' | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (u.hostname === 'meet.google.com') return 'meet';
  if (u.hostname === 'zoom.us' || u.hostname.endsWith('.zoom.us')) return 'zoom';
  return null;
}

/**
 * Validate and normalise a Stagehand server base URL.
 * https is required, except plain http for localhost / 127.0.0.1 (local development).
 * Returns the base URL without trailing slash plus the permission pattern to request.
 */
export function normalizeServerUrl(input: string): { baseUrl: string; originPattern: string } | { error: string } {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return { error: 'Enter a full URL, e.g. https://stagehand.example.com' };
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    return { error: 'The server URL must use https:// (http:// is allowed only for localhost)' };
  }
  if (u.username || u.password) return { error: 'The server URL must not contain credentials' };
  const path = u.pathname.replace(/\/+$/, '');
  return {
    baseUrl: `${u.protocol}//${u.host}${path}`,
    // Chrome match patterns: no port → matches any port on that host.
    originPattern: `${u.protocol}//${u.hostname}/*`,
  };
}
