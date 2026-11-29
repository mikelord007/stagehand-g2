import { ApiRequestError, describeError } from './api/client';
import { normalizeServerUrl } from './config';
import type { Hub } from './store/hub';

/**
 * Launch URL parameters (used for automated simulator runs and QR sideloads):
 *   ?server=<url>                 prefill the server URL (when not yet signed in)
 *   ?server=<url>&pair=<CODE>     redeem an "add another device" code automatically
 * A still-valid token already stored for that same server wins (`pair` is then
 * ignored, e.g. when a cached QR link is relaunched). If the stored token is
 * rejected (revoked, or the server's database was reset) the code is redeemed.
 * Params are stripped from the address bar afterwards (the code is single use).
 */
export async function applyLaunchParams(
  hub: Hub,
  loc: Pick<Location, 'search' | 'href'> = location,
  hist: Pick<History, 'replaceState' | 'state'> | null = typeof history !== 'undefined' ? history : null,
): Promise<'paired' | 'prefilled' | 'ignored' | 'none' | 'failed'> {
  const params = new URLSearchParams(loc.search);
  const rawServer = params.get('server');
  const code = params.get('pair')?.trim() ?? '';
  if (!rawServer && !code) return 'none';
  strip(loc, hist);
  const cfg = hub.state.config;
  const server = rawServer ? normalizeServerUrl(rawServer) : cfg.serverUrl || null;
  if (!server) {
    hub.notify('error', `Ignoring invalid server address in the link: ${rawServer ?? ''}`);
    return 'failed';
  }
  if (cfg.token && cfg.serverUrl === server) {
    if (!code) return 'ignored';
    try {
      const me = await hub.apiFor(server, cfg.token).me();
      if (me) return 'ignored';
    } catch (e) {
      // Only an explicit auth rejection means the stored token is dead; network errors keep it.
      if (!(e instanceof ApiRequestError && e.isAuth)) return 'ignored';
    }
  }
  if (!code) {
    if (!cfg.token) hub.updateConfig({ serverUrl: server });
    return cfg.token ? 'ignored' : 'prefilled';
  }
  try {
    const r = await hub.apiFor(server).pair(code, 'Phone (Even app)', 'plugin');
    hub.updateConfig({
      serverUrl: server,
      token: r.token,
      clientId: r.clientId,
      email: null,
      workshopId: r.workshopId,
      workshopTitle: r.workshopTitle,
      onboarded: true,
    });
    hub.notify('ok', r.workshopTitle ? `Signed in. Following “${r.workshopTitle}”.` : 'Signed in. No workshop yet: create one or import it from your calendar.');
    return 'paired';
  } catch (e) {
    if (!cfg.token) hub.updateConfig({ serverUrl: server });
    hub.notify('error', `Automatic sign-in failed: ${describeError(e)}`);
    return 'failed';
  }
}

function strip(loc: Pick<Location, 'href'>, hist: Pick<History, 'replaceState' | 'state'> | null): void {
  if (!hist) return;
  try {
    const u = new URL(loc.href);
    u.searchParams.delete('server');
    u.searchParams.delete('pair');
    hist.replaceState(hist.state, '', u.pathname + (u.search === '?' ? '' : u.search) + u.hash);
  } catch {
    /* non-standard URL scheme inside a package: leave as is */
  }
}
