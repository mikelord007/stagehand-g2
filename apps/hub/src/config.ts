/**
 * Persistent client configuration: which server, which token, which workshop.
 * Stored in window.localStorage and (inside the Even app) mirrored to the
 * bridge's local storage, because the WebView's storage may be cleared.
 *
 * Every signed-in app instance has full account rights, so there is no role.
 * Configs stored by older versions carried `role: 'owner' | 'plugin'`; the field
 * is ignored and their tokens keep working.
 */

export interface HubConfig {
  serverUrl: string;
  token: string | null;
  /** This device in the account's device list. Null for tokens issued without a device (older sign-ins) or until /api/me answered. */
  clientId: string | null;
  /** Google account email, when the account signs in with Google. */
  email: string | null;
  /** The workshop shown here: the account's active one unless the user opened another while a run is live. */
  workshopId: string | null;
  workshopTitle: string | null;
  /** True once the onboarding wizard has been completed (or skipped). */
  onboarded: boolean;
}

export const STORAGE_KEY = 'stagehand.hub.config.v1';

/** Minimal slice of the bridge used for persistence (lets tests inject a fake). */
export interface KeyValueStore {
  setLocalStorage(key: string, value: string): Promise<boolean>;
  getLocalStorage(key: string): Promise<string>;
}

/** The server address built into this package (scripts/pack.mjs), if any. */
export function bakedServerUrl(): string {
  const baked = import.meta.env.VITE_DEFAULT_SERVER_URL as string | undefined;
  return baked ? (normalizeServerUrl(baked) ?? '') : '';
}

export function defaultServerUrl(): string {
  const baked = bakedServerUrl();
  if (baked) return baked;
  const fromEnv = import.meta.env.VITE_SERVER_URL as string | undefined;
  if (fromEnv) return normalizeServerUrl(fromEnv) ?? '';
  if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol) && !import.meta.env.DEV) {
    // Production build served by the Stagehand server itself: same origin.
    return location.origin;
  }
  return '';
}

export function emptyConfig(): HubConfig {
  return { serverUrl: defaultServerUrl(), token: null, clientId: null, email: null, workshopId: null, workshopTitle: null, onboarded: false };
}

/** Returns a canonical `http(s)://host[:port]` (no trailing slash), or null if invalid. */
export function normalizeServerUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (!u.hostname) return null;
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${u.host}${path}`;
}

function parseConfig(raw: string | null | undefined): HubConfig | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<HubConfig>;
    if (typeof v !== 'object' || v === null) return null;
    return {
      serverUrl: typeof v.serverUrl === 'string' ? v.serverUrl : defaultServerUrl(),
      token: typeof v.token === 'string' ? v.token : null,
      clientId: typeof v.clientId === 'string' ? v.clientId : null,
      email: typeof v.email === 'string' ? v.email : null,
      workshopId: typeof v.workshopId === 'string' ? v.workshopId : null,
      workshopTitle: typeof v.workshopTitle === 'string' ? v.workshopTitle : null,
      onboarded: v.onboarded === true,
    };
  } catch {
    return null;
  }
}

export function loadConfig(): HubConfig {
  try {
    return parseConfig(globalThis.localStorage?.getItem(STORAGE_KEY)) ?? emptyConfig();
  } catch {
    return emptyConfig();
  }
}

let bridgeStore: KeyValueStore | null = null;

export function attachBridgeStorage(store: KeyValueStore | null): void {
  bridgeStore = store;
}

/** Used at startup inside the Even app: the bridge copy wins when the WebView storage was wiped. */
export async function loadConfigFromBridge(store: KeyValueStore): Promise<HubConfig | null> {
  try {
    return parseConfig(await store.getLocalStorage(STORAGE_KEY));
  } catch {
    return null;
  }
}

export function saveConfig(cfg: HubConfig): void {
  const raw = JSON.stringify(cfg);
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, raw);
  } catch {
    /* storage unavailable (private mode) — keep in memory only */
  }
  if (bridgeStore) void bridgeStore.setLocalStorage(STORAGE_KEY, raw).catch(() => undefined);
}
