import { z } from 'zod';

const Env = z.object({
  STAGEHAND_HOST: z.string().default('0.0.0.0'),
  STAGEHAND_PORT: z.coerce.number().int().default(8787),
  STAGEHAND_DB_FILE: z.string().default('./data/stagehand.sqlite'),
  /** Comma-separated allowed CORS origins, or "*" (bearer-token auth, no cookies). */
  STAGEHAND_CORS_ORIGINS: z.string().default('*'),
  STAGEHAND_HUB_DIST: z.string().optional(),
  STAGEHAND_AI_PROVIDER: z.enum(['anthropic', 'none']).default('anthropic'),
  STAGEHAND_AI_MODEL: z.string().default('claude-opus-5-5'),
  STAGEHAND_AI_EFFORT: z.enum(['low', 'medium', 'high']).default('low'),
  STAGEHAND_AI_TIMEOUT_MS: z.coerce.number().int().min(500).max(60000).default(8000),
  STAGEHAND_AI_MAX_RETRIES: z.coerce.number().int().min(0).max(3).default(1),
  STAGEHAND_AI_SESSION_TOKEN_BUDGET: z.coerce.number().int().min(0).default(300000),
  /** AI tokens one account may use per UTC day across all AI features (0 = unlimited). */
  STAGEHAND_AI_ACCOUNT_DAILY_TOKEN_BUDGET: z.coerce.number().int().min(0).default(2000000),
  STAGEHAND_AI_BATCH_DEBOUNCE_MS: z.coerce.number().int().min(0).max(10000).default(1200),
  STAGEHAND_AI_MAX_BATCH: z.coerce.number().int().min(1).max(50).default(20),
  STAGEHAND_AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(256).max(16000).default(4000),
  ANTHROPIC_API_KEY: z.string().optional(),
  STAGEHAND_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /**
   * Public base URL of this server as phones and browsers reach it (Google OAuth redirect, links in logs).
   * Defaults to http://localhost:<port>, which only works on the computer that runs the server.
   */
  STAGEHAND_PUBLIC_URL: z.string().url().optional(),
  /** 32-byte key (base64 or hex) that encrypts Google tokens at rest. Generated into <db dir>/secret.key if unset. */
  STAGEHAND_SECRET_KEY: z.string().optional(),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /** Comma-separated Google emails that may sign in / sign up (case-insensitive). Empty = any Google account. */
  STAGEHAND_ALLOWED_EMAILS: z.string().default(''),
  /** How far ahead to look for workshops. */
  STAGEHAND_CALENDAR_DAYS: z.coerce.number().int().min(1).max(180).default(30),
  /** Minutes between automatic calendar scans while Google is connected (0 = manual only). */
  STAGEHAND_CALENDAR_SCAN_MINUTES: z.coerce.number().int().min(0).max(1440).default(60),
  /** Fetch public web pages linked from events / added as materials. */
  STAGEHAND_FETCH_WEB_LINKS: z.enum(['true', 'false']).default('true'),
  STAGEHAND_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export interface Config {
  host: string;
  port: number;
  dbFile: string;
  corsOrigins: '*' | string[];
  hubDist: string | null;
  ai: {
    provider: 'anthropic' | 'none';
    model: string;
    effort: 'low' | 'medium' | 'high';
    timeoutMs: number;
    maxRetries: number;
    sessionTokenBudget: number;
    /** Per account per UTC day; 0 = unlimited. */
    accountDailyTokenBudget: number;
    debounceMs: number;
    maxBatch: number;
    maxOutputTokens: number;
    apiKey: string | null;
  };
  tokenTtlMs: number;
  logLevel: string;
  publicUrl: string;
  secretKey: string | null;
  google: { clientId: string; clientSecret: string } | null;
  /** Lower-cased emails allowed to sign in with Google; empty = anyone. */
  allowedEmails: string[];
  calendar: { days: number; scanMinutes: number; fetchWebLinks: boolean };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const e = Env.parse(env);
  return {
    host: e.STAGEHAND_HOST,
    port: e.STAGEHAND_PORT,
    dbFile: e.STAGEHAND_DB_FILE,
    corsOrigins:
      e.STAGEHAND_CORS_ORIGINS.trim() === '*'
        ? '*'
        : e.STAGEHAND_CORS_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean),
    hubDist: e.STAGEHAND_HUB_DIST ?? null,
    ai: {
      provider: e.STAGEHAND_AI_PROVIDER,
      model: e.STAGEHAND_AI_MODEL,
      effort: e.STAGEHAND_AI_EFFORT,
      timeoutMs: e.STAGEHAND_AI_TIMEOUT_MS,
      maxRetries: e.STAGEHAND_AI_MAX_RETRIES,
      sessionTokenBudget: e.STAGEHAND_AI_SESSION_TOKEN_BUDGET,
      accountDailyTokenBudget: e.STAGEHAND_AI_ACCOUNT_DAILY_TOKEN_BUDGET,
      debounceMs: e.STAGEHAND_AI_BATCH_DEBOUNCE_MS,
      maxBatch: e.STAGEHAND_AI_MAX_BATCH,
      maxOutputTokens: e.STAGEHAND_AI_MAX_OUTPUT_TOKENS,
      apiKey: e.ANTHROPIC_API_KEY?.trim() || null,
    },
    tokenTtlMs: e.STAGEHAND_TOKEN_TTL_DAYS * 86400_000,
    logLevel: e.STAGEHAND_LOG_LEVEL,
    publicUrl: (e.STAGEHAND_PUBLIC_URL ?? `http://localhost:${e.STAGEHAND_PORT}`).replace(/\/+$/, ''),
    secretKey: e.STAGEHAND_SECRET_KEY?.trim() || null,
    google:
      e.GOOGLE_CLIENT_ID?.trim() && e.GOOGLE_CLIENT_SECRET?.trim()
        ? { clientId: e.GOOGLE_CLIENT_ID.trim(), clientSecret: e.GOOGLE_CLIENT_SECRET.trim() }
        : null,
    allowedEmails: e.STAGEHAND_ALLOWED_EMAILS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    calendar: { days: e.STAGEHAND_CALENDAR_DAYS, scanMinutes: e.STAGEHAND_CALENDAR_SCAN_MINUTES, fetchWebLinks: e.STAGEHAND_FETCH_WEB_LINKS === 'true' },
  };
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  const base = loadConfig({ STAGEHAND_DB_FILE: ':memory:', STAGEHAND_AI_PROVIDER: 'none', STAGEHAND_LOG_LEVEL: 'silent' });
  return { ...base, ...overrides, ai: { ...base.ai, ...(overrides.ai ?? {}) } };
}
