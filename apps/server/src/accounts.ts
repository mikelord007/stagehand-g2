import { randomBytes } from 'node:crypto';
import { randomId } from '@stagehand/shared';
import type { DB } from './db.js';
import { tx } from './db.js';
import { HttpError, appSignIn, createAccount, hashSecret, safeEqual } from './auth.js';

/**
 * Accounts and "Sign in with Google".
 *
 * Each Google identity (the stable subject id `sub`) is its own, fully isolated account (a row in `owners`).
 * A sign-in is started inside the app (`createLoginRequest`), approved by the OAuth callback in the system
 * browser (`approveLoginRequest`), and collected by the app by polling with a secret only it knows
 * (`pollLoginRequest`). The bearer token is minted when the approved request is collected, exactly once.
 */

export const LOGIN_REQUEST_TTL_MS = 10 * 60_000;

export interface GoogleIdentity {
  sub: string;
  email: string | null;
  emailVerified: boolean;
}

export type AccountResolution =
  | { ok: true; ownerId: string; how: 'existing' | 'claimed' | 'created' }
  | { ok: false; message: string };

/**
 * Finds or creates the account of a Google identity.
 *
 * - `allowedEmails` (lower-cased; empty = anyone) gates every sign-in, including existing accounts.
 * - A known `sub` signs in to its account.
 * - Otherwise, if exactly one account without a Google identity has a connected Google Calendar whose email is the
 *   (verified) email signing in, that account is claimed: it keeps its workshops and devices. This is how data
 *   created before Google sign-in existed moves to the person it belongs to.
 * - Otherwise a new, empty account is created.
 */
export function resolveGoogleAccount(db: DB, id: GoogleIdentity, allowedEmails: string[], now: number): AccountResolution {
  const email = id.email?.trim().toLowerCase() || null;
  if (allowedEmails.length > 0 && (!email || !id.emailVerified || !allowedEmails.includes(email))) {
    return { ok: false, message: 'This Google account is not allowed to use this Stagehand server. Ask whoever runs it to add your email.' };
  }
  return tx(db, () => {
    const existing = db.prepare('SELECT id FROM owners WHERE google_sub = ?').get(id.sub) as { id: string } | undefined;
    if (existing) {
      if (id.email) db.prepare('UPDATE owners SET email = ? WHERE id = ?').run(id.email, existing.id);
      return { ok: true as const, ownerId: existing.id, how: 'existing' as const };
    }
    if (email && id.emailVerified) {
      const legacy = db
        .prepare('SELECT o.id FROM owners o JOIN google_accounts g ON g.owner_id = o.id WHERE o.google_sub IS NULL AND lower(g.email) = ?')
        .all(email) as { id: string }[];
      if (legacy.length === 1) {
        db.prepare('UPDATE owners SET google_sub = ?, email = ? WHERE id = ? AND google_sub IS NULL').run(id.sub, id.email, legacy[0]!.id);
        return { ok: true as const, ownerId: legacy[0]!.id, how: 'claimed' as const };
      }
    }
    return { ok: true as const, ownerId: createAccount(db, now, { sub: id.sub, email: id.email }), how: 'created' as const };
  });
}

/* --------------------------------------------------------- login requests */

interface RequestRow {
  id: string;
  poll_secret_hash: string;
  label: string;
  status: 'pending' | 'approved' | 'denied' | 'consumed';
  message: string | null;
  owner_id: string | null;
  email: string | null;
  expires_at: number;
}

export function createLoginRequest(db: DB, label: string | undefined, now: number): { requestId: string; pollSecret: string; expiresAt: number } {
  const requestId = randomId('lrq');
  const pollSecret = randomBytes(32).toString('base64url');
  const expiresAt = now + LOGIN_REQUEST_TTL_MS;
  db.prepare('DELETE FROM login_requests WHERE expires_at < ?').run(now - 24 * 3600_000);
  db.prepare("INSERT INTO login_requests (id, poll_secret_hash, label, status, created_at, expires_at) VALUES (?, ?, ?, 'pending', ?, ?)").run(
    requestId,
    hashSecret(pollSecret),
    (label ?? '').slice(0, 80),
    now,
    expiresAt,
  );
  return { requestId, pollSecret, expiresAt };
}

/** Callback side: the consent finished for this account. False if the request is no longer pending. */
export function approveLoginRequest(db: DB, requestId: string, ownerId: string, email: string | null, now: number): boolean {
  const r = db
    .prepare("UPDATE login_requests SET status = 'approved', owner_id = ?, email = ? WHERE id = ? AND status = 'pending' AND expires_at >= ?")
    .run(ownerId, email, requestId, now);
  return Number(r.changes) > 0;
}

export function denyLoginRequest(db: DB, requestId: string, message: string, now: number): void {
  db.prepare("UPDATE login_requests SET status = 'denied', message = ? WHERE id = ? AND status = 'pending' AND expires_at >= ?").run(message.slice(0, 300), requestId, now);
}

export type PollResult =
  | { status: 'pending' }
  | ({ status: 'approved' } & ReturnType<typeof appSignIn>)
  | { status: 'denied'; message: string }
  | { status: 'expired'; message: string };

/**
 * App side. Unknown ids and wrong secrets get the same 401 (no state is revealed without the secret); a collected
 * request answers 410. The token only ever exists in the response that collects it.
 */
export function pollLoginRequest(db: DB, requestId: string, pollSecret: string, tokenTtlMs: number, now: number): PollResult {
  return tx(db, () => {
    const row = db.prepare('SELECT * FROM login_requests WHERE id = ?').get(requestId) as RequestRow | undefined;
    // Compare against a dummy hash for unknown ids so both failures take the same path.
    const ok = safeEqual(hashSecret(pollSecret), row?.poll_secret_hash ?? hashSecret(`missing:${requestId}`));
    if (!row || !ok) throw new HttpError(401, 'invalid_login_request', 'Unknown sign-in request');
    if (row.status === 'consumed') throw new HttpError(410, 'consumed', 'This sign-in was already completed. Start again.');
    if (row.status === 'denied') return { status: 'denied', message: row.message ?? 'Sign-in was not completed.' };
    if (row.expires_at < now) return { status: 'expired', message: 'This sign-in took too long. Start again.' };
    if (row.status === 'pending' || !row.owner_id) return { status: 'pending' };
    db.prepare("UPDATE login_requests SET status = 'consumed', consumed_at = ? WHERE id = ?").run(now, row.id);
    return { status: 'approved', ...appSignIn(db, row.owner_id, row.label || undefined, tokenTtlMs, now) };
  });
}
