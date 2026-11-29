import type { DB } from './db.js';

/**
 * Per-account daily AI budget: tokens (input + output) per account per UTC day across chat classification,
 * calendar detection / agenda proposals, briefs and answer drafts. A limit of 0 means unlimited.
 * The per-session budget (sessions.ai_tokens_used) is separate and still applies.
 */

export const ACCOUNT_BUDGET_REASON = 'Daily AI budget for this account reached';

export const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);

export function accountTokensToday(db: DB, ownerId: string, now: number): number {
  const r = db.prepare('SELECT tokens FROM ai_usage WHERE owner_id = ? AND day = ?').get(ownerId, utcDay(now)) as { tokens: number } | undefined;
  return r?.tokens ?? 0;
}

export function addAccountTokens(db: DB, ownerId: string, tokens: number, now: number): void {
  if (!(tokens > 0)) return;
  // The account may have been deleted while a request was in flight; never fail the caller over bookkeeping.
  db.prepare(
    `INSERT INTO ai_usage (owner_id, day, tokens) SELECT id, ?, ? FROM owners WHERE id = ?
     ON CONFLICT(owner_id, day) DO UPDATE SET tokens = tokens + excluded.tokens`,
  ).run(utcDay(now), Math.round(tokens), ownerId);
}

export class AiBudget {
  constructor(
    private readonly db: DB,
    private readonly now: () => number,
    /** Tokens per account per UTC day; 0 = unlimited. */
    readonly limit: number,
  ) {}

  used(ownerId: string): number {
    return accountTokensToday(this.db, ownerId, this.now());
  }

  left(ownerId: string): boolean {
    return this.limit <= 0 || this.used(ownerId) < this.limit;
  }

  add(ownerId: string, tokens: number): void {
    addAccountTokens(this.db, ownerId, tokens, this.now());
  }

  /** Records the usage a failed LLM call still reports (refusals, truncated output). */
  addFromError(ownerId: string, e: unknown): void {
    const usage = (e as { usage?: { inputTokens: number; outputTokens: number } } | null)?.usage;
    if (usage) this.add(ownerId, usage.inputTokens + usage.outputTokens);
  }
}
