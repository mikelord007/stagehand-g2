import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { DB } from './db.js';
import { tx } from './db.js';
import { randomId } from '@stagehand/shared';

export type PrincipalKind = 'owner' | 'plugin' | 'extension';

/**
 * `plugin` = an app device (phone WebView or browser) with full rights on its account. `owner` = a legacy
 * setup-code token with the same rights but no device row. `extension` = chat capture only.
 */
export interface Principal {
  kind: PrincipalKind;
  /** The account. Every authorization decision is scoped to it. */
  ownerId: string;
  /** The account's *active* workshop, resolved on every request — devices follow whichever workshop is live. */
  workshopId: string | null;
  clientId: string | null;
  tokenHash: string;
}

/** App tokens (app devices and legacy owner tokens) have full rights on their own account. */
export function isApp(p: Principal): boolean {
  return p.kind === 'owner' || p.kind === 'plugin';
}

export const DEFAULT_LABELS = { plugin: 'Stagehand app', extension: 'Browser extension' } as const;

export class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** 256-bit random bearer token. Prefix identifies kind for humans; it carries no authority. */
export function newToken(kind: PrincipalKind): string {
  return `sh${kind[0]}_${randomBytes(32).toString('base64url')}`;
}

// Crockford-ish alphabet without ambiguous characters (no 0/O, 1/I/L).
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Human-typable short code, e.g. "K7QM-3XPA". ~40 bits; protected by expiry, single use and rate limits. */
export function newShortCode(length = 8): string {
  let s = '';
  for (let i = 0; i < length; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

export function normalizeCode(code: string): string {
  const c = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/* ------------------------------------------------------------------ owner */

export function createAccount(db: DB, now = Date.now(), google: { sub: string; email: string | null } | null = null): string {
  const id = randomId('own');
  db.prepare('INSERT INTO owners (id, created_at, google_sub, email) VALUES (?, ?, ?, ?)').run(id, now, google?.sub ?? null, google?.email ?? null);
  return id;
}

/**
 * The local (setup-code) account: the oldest account that is not bound to a Google identity, created if missing.
 * Accounts that sign in with Google are never handed out by a setup code unless the operator names them
 * (`npm run bootstrap -- --email someone@example.com`).
 */
export function ensureOwner(db: DB, now = Date.now()): string {
  const row = db.prepare('SELECT id FROM owners WHERE google_sub IS NULL ORDER BY created_at, rowid LIMIT 1').get() as { id: string } | undefined;
  return row?.id ?? createAccount(db, now);
}

export function accountByEmail(db: DB, email: string): string | null {
  const row = db.prepare('SELECT id FROM owners WHERE lower(email) = ? ORDER BY created_at LIMIT 1').get(email.trim().toLowerCase()) as { id: string } | undefined;
  return row?.id ?? null;
}

/** Email shown for the account: its Google sign-in identity, else the connected calendar's account. */
export function accountEmail(db: DB, ownerId: string): string | null {
  const row = db
    .prepare('SELECT o.email AS email, g.email AS calendar_email FROM owners o LEFT JOIN google_accounts g ON g.owner_id = o.id WHERE o.id = ?')
    .get(ownerId) as { email: string | null; calendar_email: string | null } | undefined;
  return row?.email ?? row?.calendar_email ?? null;
}

/** True once any account has a usable app token (app device or legacy owner token). */
export function hasAppSignIn(db: DB, now = Date.now()): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS x FROM tokens t LEFT JOIN paired_clients c ON c.id = t.client_id
        WHERE t.kind IN ('owner', 'plugin') AND t.revoked_at IS NULL AND t.expires_at >= ? AND c.revoked_at IS NULL LIMIT 1`,
    )
    .get(now);
  return row !== undefined;
}

/** A new device of the account with its bearer token (stored hashed). */
export function issueDevice(db: DB, ownerId: string, kind: 'extension' | 'plugin', label: string | undefined, tokenTtlMs: number, now = Date.now()) {
  const clientId = randomId('cli');
  const expiresAt = now + tokenTtlMs;
  db.prepare('INSERT INTO paired_clients (id, owner_id, kind, label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    clientId,
    ownerId,
    kind,
    (label?.trim() || DEFAULT_LABELS[kind]).slice(0, 80),
    now,
    expiresAt,
  );
  const token = newToken(kind);
  db.prepare('INSERT INTO tokens (token_hash, kind, owner_id, workshop_id, client_id, created_at, expires_at) VALUES (?, ?, ?, NULL, ?, ?, ?)').run(
    hashSecret(token),
    kind,
    ownerId,
    clientId,
    now,
    expiresAt,
  );
  return { token, clientId, expiresAt };
}

/** The body every app sign-in returns (setup code, Google login). */
export function appSignIn(db: DB, ownerId: string, label: string | undefined, tokenTtlMs: number, now = Date.now()) {
  const d = issueDevice(db, ownerId, 'plugin', label, tokenTtlMs, now);
  const wid = activeWorkshopId(db, ownerId);
  const w = wid ? (db.prepare('SELECT title FROM workshops WHERE id = ?').get(wid) as { title: string }) : null;
  return { ...d, kind: 'plugin' as const, ownerId, email: accountEmail(db, ownerId), workshopId: wid, workshopTitle: w?.title ?? null };
}

/** Mint a single-use setup code (valid 15 minutes). Only reachable via the server CLI and the startup log. */
export function createOwnerLoginCode(db: DB, ownerId: string, now = Date.now(), ttlMs = 15 * 60_000): { code: string; expiresAt: number } {
  const code = newShortCode(10);
  db.prepare('INSERT INTO owner_login_codes (code_hash, owner_id, expires_at) VALUES (?, ?, ?)').run(
    hashSecret(normalizeCode(code)),
    ownerId,
    now + ttlMs,
  );
  return { code, expiresAt: now + ttlMs };
}

/** Marks the setup code used and returns its account. Call inside a transaction. */
function consumeSetupCode(db: DB, code: string, now: number): string {
  const h = hashSecret(normalizeCode(code));
  const row = db.prepare('SELECT owner_id, expires_at, used_at FROM owner_login_codes WHERE code_hash = ?').get(h) as
    | { owner_id: string; expires_at: number; used_at: number | null }
    | undefined;
  if (!row) throw new HttpError(401, 'invalid_code', 'Login code is invalid');
  if (row.used_at !== null) throw new HttpError(401, 'code_used', 'Login code was already used');
  if (row.expires_at < now) throw new HttpError(401, 'code_expired', 'Login code has expired');
  db.prepare('UPDATE owner_login_codes SET used_at = ? WHERE code_hash = ?').run(now, h);
  return row.owner_id;
}

/** Setup code → app-device token (full rights, has a device row so it can report glasses status). */
export function redeemSetupCode(db: DB, code: string, label: string | undefined, ttlMs: number, now = Date.now()) {
  return tx(db, () => appSignIn(db, consumeSetupCode(db, code, now), label, ttlMs, now));
}

/** Legacy: setup code → owner token without a device row. */
export function redeemOwnerLoginCode(db: DB, code: string, ttlMs: number, now = Date.now()) {
  return tx(db, () => {
    const row = { owner_id: consumeSetupCode(db, code, now) };
    const token = newToken('owner');
    const expiresAt = now + ttlMs;
    db.prepare(
      'INSERT INTO tokens (token_hash, kind, owner_id, workshop_id, client_id, created_at, expires_at) VALUES (?, ?, ?, NULL, NULL, ?, ?)',
    ).run(hashSecret(token), 'owner', row.owner_id, now, expiresAt);
    return { token, ownerId: row.owner_id, expiresAt };
  });
}

/* ---------------------------------------------------------------- pairing */

/* ------------------------------------------------------- active workshop */

/**
 * The workshop paired devices follow: the most recently started run that is still running or paused; otherwise the
 * workshop the owner last created, imported or selected; otherwise their newest workshop. Null if they have none.
 */
export function activeWorkshopId(db: DB, ownerId: string): string | null {
  const live = db
    .prepare(
      `SELECT s.workshop_id AS id FROM sessions s
        WHERE s.owner_id = ? AND s.status IN ('running', 'paused')
        ORDER BY COALESCE(json_extract(s.timer_json, '$.startedAt'), 0) DESC, s.updated_at DESC LIMIT 1`,
    )
    .get(ownerId) as { id: string } | undefined;
  if (live) return live.id;
  const chosen = db
    .prepare('SELECT w.id FROM owners o JOIN workshops w ON w.id = o.active_workshop_id AND w.owner_id = o.id WHERE o.id = ?')
    .get(ownerId) as { id: string } | undefined;
  if (chosen) return chosen.id;
  const newest = db.prepare('SELECT id FROM workshops WHERE owner_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(ownerId) as { id: string } | undefined;
  return newest?.id ?? null;
}

export function setActiveWorkshop(db: DB, ownerId: string, workshopId: string): void {
  db.prepare('UPDATE owners SET active_workshop_id = ? WHERE id = ?').run(workshopId, ownerId);
}

export function createPairingCode(db: DB, ownerId: string, kind: 'extension' | 'plugin', now = Date.now(), ttlMs = 10 * 60_000) {
  const code = newShortCode(8);
  db.prepare('INSERT INTO pairing_codes (code_hash, owner_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
    hashSecret(normalizeCode(code)),
    ownerId,
    kind,
    now,
    now + ttlMs,
  );
  return { code, kind, expiresAt: now + ttlMs };
}

export function redeemPairingCode(
  db: DB,
  input: { code: string; label?: string; kind: 'extension' | 'plugin' },
  tokenTtlMs: number,
  now = Date.now(),
) {
  const h = hashSecret(normalizeCode(input.code));
  return tx(db, () => {
    const row = db
      .prepare('SELECT owner_id, kind, expires_at, used_at FROM pairing_codes WHERE code_hash = ?')
      .get(h) as { owner_id: string; kind: string; expires_at: number; used_at: number | null } | undefined;
    if (!row) throw new HttpError(401, 'invalid_code', 'Pairing code is invalid');
    if (row.used_at !== null) throw new HttpError(401, 'code_used', 'Pairing code was already used');
    if (row.expires_at < now) throw new HttpError(401, 'code_expired', 'Pairing code has expired');
    if (row.kind !== input.kind) throw new HttpError(401, 'wrong_kind', `This code is for a ${row.kind}, not a ${input.kind}`);
    db.prepare('UPDATE pairing_codes SET used_at = ? WHERE code_hash = ?').run(now, h);
    const { token, clientId, expiresAt } = issueDevice(db, row.owner_id, input.kind, input.label, tokenTtlMs, now);
    const wid = activeWorkshopId(db, row.owner_id);
    const w = wid ? (db.prepare('SELECT title FROM workshops WHERE id = ?').get(wid) as { title: string }) : null;
    return { token, clientId, kind: input.kind, workshopId: wid, workshopTitle: w?.title ?? null, expiresAt };
  });
}

/* ------------------------------------------------------------- principal */

export function resolveToken(db: DB, token: string | null | undefined, now = Date.now()): Principal | null {
  if (!token || token.length < 20 || token.length > 200) return null;
  const h = hashSecret(token);
  const row = db
    .prepare(
      `SELECT t.kind, t.owner_id, t.workshop_id, t.client_id, t.expires_at, t.revoked_at,
              c.revoked_at AS client_revoked
         FROM tokens t LEFT JOIN paired_clients c ON c.id = t.client_id
        WHERE t.token_hash = ?`,
    )
    .get(h) as
    | { kind: PrincipalKind; owner_id: string; workshop_id: string | null; client_id: string | null; expires_at: number; revoked_at: number | null; client_revoked: number | null }
    | undefined;
  if (!row) return null;
  if (row.revoked_at !== null || row.client_revoked !== null || row.expires_at < now) return null;
  return { kind: row.kind, ownerId: row.owner_id, workshopId: activeWorkshopId(db, row.owner_id), clientId: row.client_id, tokenHash: h };
}

export function bearerFrom(header: string | undefined): string | null {
  if (!header) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return m ? m[1]! : null;
}

export function revokeClient(db: DB, ownerId: string, clientId: string, now = Date.now()): void {
  const r = db.prepare('UPDATE paired_clients SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND owner_id = ?').run(now, clientId, ownerId);
  if (r.changes === 0) throw new HttpError(404, 'client_not_found', 'Client not found');
  db.prepare('UPDATE tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE client_id = ?').run(now, clientId);
}

export function revokeToken(db: DB, tokenHash: string, now = Date.now()): void {
  db.prepare('UPDATE tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE token_hash = ?').run(now, tokenHash);
}

/**
 * Authorization: may this principal read/control/manage the given workshop? Only app tokens of the account that
 * owns it; extension tokens never read workshop state, and no token reaches another account's workshop.
 */
export function canAccessWorkshop(db: DB, p: Principal, workshopId: string, _need: 'read' | 'control' | 'manage'): boolean {
  const w = db.prepare('SELECT owner_id FROM workshops WHERE id = ?').get(workshopId) as { owner_id: string } | undefined;
  if (!w || w.owner_id !== p.ownerId) return false;
  return isApp(p);
}

/* ----------------------------------------------------------- rate limit */

/** Fixed-window in-memory limiter (single-instance deployment assumption). */
export class RateLimiter {
  private hits = new Map<string, { windowStart: number; count: number }>();
  constructor(private readonly limit: number, private readonly windowMs: number) {}
  check(key: string, now = Date.now()): boolean {
    const h = this.hits.get(key);
    if (!h || now - h.windowStart >= this.windowMs) {
      this.hits.set(key, { windowStart: now, count: 1 });
      if (this.hits.size > 10_000) this.gc(now);
      return true;
    }
    h.count++;
    return h.count <= this.limit;
  }
  private gc(now: number) {
    for (const [k, v] of this.hits) if (now - v.windowStart >= this.windowMs) this.hits.delete(k);
  }
}
