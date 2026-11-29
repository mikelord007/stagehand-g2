import type { GEvent } from '../src/integrations/google.js';

export interface FakeUser {
  sub: string;
  email: string;
  email_verified: boolean;
}

/**
 * In-memory stand-in for Google's OAuth token/userinfo endpoints and the Calendar/Drive APIs.
 *
 * Authorization codes: `good-code` signs in the default teacher; `code:<name>` signs in `users[name]`.
 * Every access token remembers who it belongs to, so userinfo returns that identity (`sub`, `email`).
 */
export class FakeGoogle {
  events: GEvent[] = [];
  calls: string[] = [];
  refreshes = 0;
  accessToken = 'at-1';
  files: Record<string, { name: string; mimeType: string; text?: string; bytes?: Buffer }> = {};
  users: Record<string, FakeUser> = {};
  defaultUser: FakeUser = { sub: 'sub-teacher', email: 'teacher@example.com', email_verified: true };
  /** Scopes returned by the token endpoint (tests remove one to simulate a partial grant). */
  scope = 'openid email https://www.googleapis.com/auth/calendar.events.readonly https://www.googleapis.com/auth/drive.readonly';
  private tokenUser = new Map<string, FakeUser>();
  private issued = 0;

  fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    this.calls.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const form = new URLSearchParams(String(init?.body));
      if (form.get('grant_type') === 'authorization_code') {
        const code = form.get('code') ?? '';
        const user = code === 'good-code' ? this.defaultUser : code.startsWith('code:') ? this.users[code.slice(5)] : undefined;
        if (!user || !form.get('code_verifier')) return json({ error: 'invalid_grant' }, 400);
        let token = this.accessToken;
        if (user !== this.defaultUser) token = `at-user-${++this.issued}`;
        this.tokenUser.set(token, user);
        return json({ access_token: token, expires_in: 3600, refresh_token: 'rt-secret-123', scope: this.scope });
      }
      this.refreshes++;
      const owner = this.tokenUser.get(this.accessToken) ?? this.defaultUser;
      this.accessToken = `at-${this.refreshes + 1}`;
      this.tokenUser.set(this.accessToken, owner);
      return json({ access_token: this.accessToken, expires_in: 3600 });
    }
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) return json({});
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const bearer = auth.replace(/^Bearer /, '');
    if (url.startsWith('https://openidconnect.googleapis.com/v1/userinfo')) {
      const user = this.tokenUser.get(bearer);
      return user ? json(user) : json({ error: 'invalid_token' }, 401);
    }
    if (bearer !== this.accessToken && !bearer.startsWith('at-user-')) return json({ error: 'unauthorized' }, 401);
    if (url.includes('/calendar/v3/calendars/primary/events')) return json({ items: this.events });
    const m = /\/drive\/v3\/files\/([^/?]+)(\/export)?/.exec(url);
    if (m) {
      const f = this.files[m[1]!];
      if (!f) return json({ error: 'not found' }, 404);
      if (m[2]) return new Response(f.text ?? '', { status: 200 });
      if (url.includes('alt=media')) return new Response(f.bytes ?? Buffer.from(f.text ?? ''), { status: 200 });
      return json({ id: m[1], name: f.name, mimeType: f.mimeType, webViewLink: `https://docs.google.com/presentation/d/${m[1]}/edit` });
    }
    return json({ error: 'unexpected' }, 500);
  };
}
