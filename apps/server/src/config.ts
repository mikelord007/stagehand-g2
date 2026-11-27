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
  STAGEHAND_AI_BATCH_DEBOUNCE_MS: z.coerce.number().int().min(0).max(10000).default(1200),
  STAGEHAND_AI_MAX_BATCH: z.coerce.number().int().min(1).max(50).default(20),
  STAGEHAND_AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(256).max(16000).default(4000),
  ANTHROPIC_API_KEY: z.string().optional(),
  STAGEHAND_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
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
    debounceMs: number;
    maxBatch: number;
    maxOutputTokens: number;
    apiKey: string | null;
  };
  tokenTtlMs: number;
  logLevel: string;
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
      debounceMs: e.STAGEHAND_AI_BATCH_DEBOUNCE_MS,
      maxBatch: e.STAGEHAND_AI_MAX_BATCH,
      maxOutputTokens: e.STAGEHAND_AI_MAX_OUTPUT_TOKENS,
      apiKey: e.ANTHROPIC_API_KEY?.trim() || null,
    },
    tokenTtlMs: e.STAGEHAND_TOKEN_TTL_DAYS * 86400_000,
    logLevel: e.STAGEHAND_LOG_LEVEL,
  };
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  const base = loadConfig({ STAGEHAND_DB_FILE: ':memory:', STAGEHAND_AI_PROVIDER: 'none', STAGEHAND_LOG_LEVEL: 'silent' });
  return { ...base, ...overrides, ai: { ...base.ai, ...(overrides.ai ?? {}) } };
}
