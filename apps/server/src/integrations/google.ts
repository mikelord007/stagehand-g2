import { createHash, randomBytes } from 'node:crypto';
import { redirectReachable, type GoogleStatus } from '@stagehand/shared';
import type { DB } from '../db.js';
import { HttpError } from '../auth.js';
import type { SecretBox } from './secrets.js';

/**
 * Google OAuth (authorization code + PKCE, offline access) and the few read-only Calendar/Drive
 * calls Stagehand needs. Tokens never leave the server and are encrypted at rest.
 */

export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
];

export interface GoogleEndpoints {
  auth: string;
  token: string;
  revoke: string;
  userinfo: string;
  api: string;
}
export const GOOGLE_ENDPOINTS: GoogleEndpoints = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
  api: 'https://www.googleapis.com',
};

export interface GoogleDeps {
  db: DB;
  box: SecretBox;
  now: () => number;
  client: { clientId: string; clientSecret: string } | null;
  redirectUri: string;
  fetch?: typeof fetch;
  endpoints?: GoogleEndpoints;
}

/** Subset of a Calendar API event that Stagehand reads. */
export interface GEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  updated?: string;
  hangoutLink?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: { email?: string; self?: boolean; responseStatus?: string; organizer?: boolean; resource?: boolean }[];
  organizer?: { email?: string; self?: boolean };
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
  attachments?: { fileUrl?: string; title?: string; mimeType?: string; fileId?: string }[];
  eventType?: string;
}

export interface DriveFileMeta {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  webViewLink?: string;
}

interface AccountRow {
  owner_id: string;
  email: string | null;
  scopes: string;
  refresh_token_enc: string;
  access_token_enc: string | null;
  access_expires_at: number | null;
  last_sync_at: number | null;
  last_error: string | null;
}

/** A consumed OAuth state. The flow is fixed when the state is created and cannot be changed by the caller. */
export type OAuthState =
  | { flow: 'connect'; ownerId: string; codeVerifier: string }
  | { flow: 'login'; loginRequestId: string; codeVerifier: string };

/** What Google returned for one authorization code. */
export interface GoogleGrant {
  accessToken: string;
  refreshToken: string | null;
  expiresInSec: number;
  scopes: string[];
  /** Stable Google subject id (null if userinfo could not be read). */
  sub: string | null;
  email: string | null;
  emailVerified: boolean;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export class GoogleError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

export class GoogleService {
  private readonly f: typeof fetch;
  private readonly ep: GoogleEndpoints;

  constructor(private readonly d: GoogleDeps) {
    this.f = d.fetch ?? fetch;
    this.ep = d.endpoints ?? GOOGLE_ENDPOINTS;
  }

  get configured(): boolean {
    return this.d.client !== null;
  }

  private account(ownerId: string): AccountRow | null {
    return (this.d.db.prepare('SELECT * FROM google_accounts WHERE owner_id = ?').get(ownerId) as AccountRow | undefined) ?? null;
  }

  isConnected(ownerId: string): boolean {
    return this.account(ownerId) !== null;
  }

  status(ownerId: string): GoogleStatus {
    const a = this.account(ownerId);
    return {
      configured: this.configured,
      connected: a !== null,
      email: a?.email ?? null,
      scopes: a ? a.scopes.split(' ').filter(Boolean) : [],
      lastSyncAt: a?.last_sync_at ?? null,
      lastError: a?.last_error ?? null,
      redirectUri: this.d.redirectUri,
      redirectReachable: redirectReachable(this.d.redirectUri),
    };
  }

  /** Consent URL that connects Calendar/Drive to an already signed-in account. */
  connectUrl(ownerId: string): string {
    return this.authUrl({ flow: 'connect', ownerId });
  }

  /** Consent URL for "Sign in with Google": the identity that consents decides the account. */
  loginUrl(loginRequestId: string, ttlMs = 10 * 60_000): string {
    return this.authUrl({ flow: 'login', loginRequestId }, ttlMs);
  }

  private authUrl(bind: { flow: 'connect'; ownerId: string } | { flow: 'login'; loginRequestId: string }, ttlMs = 10 * 60_000): string {
    if (!this.d.client) throw new HttpError(503, 'google_not_configured', 'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the server first');
    const state = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const now = this.d.now();
    this.d.db.prepare('DELETE FROM oauth_states WHERE expires_at < ?').run(now);
    this.d.db
      .prepare('INSERT INTO oauth_states (state_hash, flow, owner_id, login_request_id, code_verifier, expires_at) VALUES (?,?,?,?,?,?)')
      .run(sha(state), bind.flow, bind.flow === 'connect' ? bind.ownerId : null, bind.flow === 'login' ? bind.loginRequestId : null, verifier, now + ttlMs);
    const q = new URLSearchParams({
      client_id: this.d.client.clientId,
      redirect_uri: this.d.redirectUri,
      response_type: 'code',
      scope: GOOGLE_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    return `${this.ep.auth}?${q.toString()}`;
  }

  /**
   * Looks up and deletes an OAuth state (single use, even when the rest of the callback fails).
   * Returns null for unknown, already used or expired states.
   */
  takeState(state: string): OAuthState | null {
    const row = this.d.db.prepare('SELECT * FROM oauth_states WHERE state_hash = ?').get(sha(state)) as
      | { flow: string; owner_id: string | null; login_request_id: string | null; code_verifier: string; expires_at: number }
      | undefined;
    this.d.db.prepare('DELETE FROM oauth_states WHERE state_hash = ?').run(sha(state));
    if (!row || row.expires_at < this.d.now()) return null;
    if (row.flow === 'connect' && row.owner_id) return { flow: 'connect', ownerId: row.owner_id, codeVerifier: row.code_verifier };
    if (row.flow === 'login' && row.login_request_id) return { flow: 'login', loginRequestId: row.login_request_id, codeVerifier: row.code_verifier };
    return null;
  }

  /** Exchanges the authorization code (PKCE) and reads who consented. Stores nothing. */
  async exchange(st: OAuthState, code: string): Promise<GoogleGrant> {
    if (!this.d.client) throw new GoogleError('not_configured', 'Google is not configured on this server');
    const tok = await this.tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.d.redirectUri,
      code_verifier: st.codeVerifier,
    });
    let sub: string | null = null;
    let email: string | null = null;
    let emailVerified = false;
    try {
      const r = await this.f(this.ep.userinfo, { headers: { authorization: `Bearer ${tok.access_token}` } });
      if (r.ok) {
        const u = (await r.json()) as { sub?: unknown; email?: unknown; email_verified?: unknown };
        if (typeof u.sub === 'string' && u.sub.length > 0 && u.sub.length <= 255) sub = u.sub;
        if (typeof u.email === 'string' && u.email.length <= 320) email = u.email;
        emailVerified = u.email_verified === true || u.email_verified === 'true';
      }
    } catch {
      /* the connect flow only shows the email; the login flow refuses a grant without a subject id */
    }
    return {
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token ?? null,
      expiresInSec: tok.expires_in ?? 3600,
      scopes: (tok.scope ?? '').split(' ').filter(Boolean),
      sub,
      email,
      emailVerified,
    };
  }

  /** Stores a grant as the account's Calendar/Drive connection (tokens encrypted). */
  storeGrant(ownerId: string, grant: GoogleGrant): void {
    const prev = this.account(ownerId);
    const refresh = grant.refreshToken ?? (prev ? this.d.box.open(prev.refresh_token_enc) : null);
    if (!refresh) throw new GoogleError('no_refresh_token', 'Google did not return offline access. Remove Stagehand from your Google account permissions and connect again.');
    const granted = grant.scopes;
    for (const need of GOOGLE_SCOPES.slice(2)) {
      if (!granted.includes(need)) throw new GoogleError('scope_missing', 'Please allow read-only access to Calendar and Drive when connecting.');
    }
    const email = grant.email;
    const tok = { access_token: grant.accessToken, expires_in: grant.expiresInSec };
    const row = { owner_id: ownerId };
    const now = this.d.now();
    this.d.db
      .prepare(
        `INSERT INTO google_accounts (owner_id, email, scopes, refresh_token_enc, access_token_enc, access_expires_at, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(owner_id) DO UPDATE SET email=excluded.email, scopes=excluded.scopes, refresh_token_enc=excluded.refresh_token_enc,
           access_token_enc=excluded.access_token_enc, access_expires_at=excluded.access_expires_at, last_error=NULL, updated_at=excluded.updated_at`,
      )
      .run(row.owner_id, email, granted.join(' '), this.d.box.seal(refresh), this.d.box.seal(tok.access_token), now + tok.expires_in * 1000, now, now);
  }

  /** The "connect calendar" flow in one call: consume the state, exchange, store. Returns the account. */
  async handleCallback(state: string, code: string): Promise<string> {
    const st = this.takeState(state);
    if (!st || st.flow !== 'connect') throw new GoogleError('bad_state', 'This sign-in link expired. Start again from the app.');
    this.storeGrant(st.ownerId, await this.exchange(st, code));
    return st.ownerId;
  }

  async disconnect(ownerId: string): Promise<void> {
    const a = this.account(ownerId);
    if (!a) return;
    try {
      await this.f(this.ep.revoke, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: this.d.box.open(a.refresh_token_enc) }).toString(),
      });
    } catch {
      /* best effort: the local tokens are deleted regardless */
    }
    this.d.db.prepare('DELETE FROM google_accounts WHERE owner_id = ?').run(ownerId);
  }

  setSyncResult(ownerId: string, error: string | null): void {
    const now = this.d.now();
    if (error) this.d.db.prepare('UPDATE google_accounts SET last_error = ?, updated_at = ? WHERE owner_id = ?').run(error.slice(0, 300), now, ownerId);
    else this.d.db.prepare('UPDATE google_accounts SET last_sync_at = ?, last_error = NULL, updated_at = ? WHERE owner_id = ?').run(now, now, ownerId);
  }

  connectedOwners(): string[] {
    return (this.d.db.prepare('SELECT owner_id FROM google_accounts').all() as { owner_id: string }[]).map((r) => r.owner_id);
  }

  private async tokenRequest(params: Record<string, string>): Promise<{ access_token: string; expires_in?: number; refresh_token?: string; scope?: string }> {
    const c = this.d.client!;
    const r = await this.f(this.ep.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...params, client_id: c.clientId, client_secret: c.clientSecret }).toString(),
    });
    const body = (await r.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
    if (!r.ok || !body.access_token) {
      const code = body.error ?? `http_${r.status}`;
      throw new GoogleError(code === 'invalid_grant' ? 'reconnect_required' : 'token_error', code === 'invalid_grant' ? 'Google access was revoked or expired — reconnect Google Calendar' : `Google token error (${code})`, r.status);
    }
    return body as { access_token: string; expires_in?: number; refresh_token?: string; scope?: string };
  }

  private async accessToken(ownerId: string, forceRefresh = false): Promise<string> {
    const a = this.account(ownerId);
    if (!a) throw new GoogleError('not_connected', 'Google Calendar is not connected');
    if (!forceRefresh && a.access_token_enc && a.access_expires_at && a.access_expires_at > this.d.now() + 60_000) return this.d.box.open(a.access_token_enc);
    const tok = await this.tokenRequest({ grant_type: 'refresh_token', refresh_token: this.d.box.open(a.refresh_token_enc) });
    this.d.db
      .prepare('UPDATE google_accounts SET access_token_enc = ?, access_expires_at = ?, updated_at = ? WHERE owner_id = ?')
      .run(this.d.box.seal(tok.access_token), this.d.now() + (tok.expires_in ?? 3600) * 1000, this.d.now(), ownerId);
    return tok.access_token;
  }

  /** Authenticated GET against the Google API base (retries once after refreshing the access token). */
  private async get(ownerId: string, path: string): Promise<Response> {
    let token = await this.accessToken(ownerId);
    let r = await this.f(this.ep.api + path, { headers: { authorization: `Bearer ${token}` } });
    if (r.status === 401) {
      token = await this.accessToken(ownerId, true);
      r = await this.f(this.ep.api + path, { headers: { authorization: `Bearer ${token}` } });
    }
    return r;
  }

  async listEvents(ownerId: string, timeMin: number, timeMax: number): Promise<GEvent[]> {
    const out: GEvent[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({
        timeMin: new Date(timeMin).toISOString(),
        timeMax: new Date(timeMax).toISOString(),
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '250',
        supportsAttachments: 'true',
      });
      if (pageToken) q.set('pageToken', pageToken);
      const r = await this.get(ownerId, `/calendar/v3/calendars/primary/events?${q.toString()}`);
      if (!r.ok) throw new GoogleError('calendar_error', `Google Calendar returned HTTP ${r.status}`, r.status);
      const body = (await r.json()) as { items?: GEvent[]; nextPageToken?: string };
      out.push(...(body.items ?? []));
      pageToken = body.nextPageToken;
      if (!pageToken) break;
    }
    return out;
  }

  async driveMeta(ownerId: string, fileId: string): Promise<DriveFileMeta> {
    const r = await this.get(ownerId, `/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,webViewLink&supportsAllDrives=true`);
    if (r.status === 404 || r.status === 403) throw new GoogleError('drive_no_access', 'Your Google account cannot open this file', r.status);
    if (!r.ok) throw new GoogleError('drive_error', `Google Drive returned HTTP ${r.status}`, r.status);
    return (await r.json()) as DriveFileMeta;
  }

  async driveExportText(ownerId: string, fileId: string, mime: 'text/plain' | 'text/csv'): Promise<string> {
    const r = await this.get(ownerId, `/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(mime)}`);
    if (!r.ok) throw new GoogleError('drive_export_failed', `Could not export the file (HTTP ${r.status})`, r.status);
    return await r.text();
  }

  async driveDownload(ownerId: string, fileId: string, maxBytes: number): Promise<Buffer> {
    const r = await this.get(ownerId, `/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`);
    if (!r.ok) throw new GoogleError('drive_download_failed', `Could not download the file (HTTP ${r.status})`, r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > maxBytes) throw new GoogleError('too_large', 'File is too large to read');
    return buf;
  }
}
