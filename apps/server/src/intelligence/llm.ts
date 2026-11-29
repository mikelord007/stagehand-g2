import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type { z } from 'zod';
import type { Config } from '../config.js';

/**
 * Minimal structured-output LLM interface for the calendar / materials / answer features.
 * Every call returns zod-validated JSON; the model has no tools and cannot act on its own.
 */

export type LlmBlock =
  | { type: 'text'; text: string; cache?: boolean }
  | { type: 'pdf'; base64: string; title: string; cache?: boolean };

export interface LlmRequest<S extends z.ZodType> {
  /** Name used by test doubles and logs. */
  task: 'detect_workshops' | 'propose_agenda' | 'write_brief' | 'draft_answer';
  system: string;
  content: LlmBlock[];
  schema: S;
  maxTokens: number;
  timeoutMs: number;
  effort?: 'low' | 'medium' | 'high';
}

export interface LlmResult<T> {
  data: T;
  usage: { inputTokens: number; outputTokens: number };
}

export interface Llm {
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly model: string | null;
  run<S extends z.ZodType>(req: LlmRequest<S>): Promise<LlmResult<z.infer<S>>>;
}

export class AnthropicLlm implements Llm {
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly model: string | null;
  private readonly client: Anthropic | null;

  constructor(private readonly cfg: Config['ai']) {
    this.model = cfg.model;
    if (cfg.provider === 'none' || !cfg.apiKey) {
      this.client = null;
      this.available = false;
      this.unavailableReason = cfg.provider === 'none' ? 'AI disabled on this server' : 'No ANTHROPIC_API_KEY configured';
    } else {
      this.client = new Anthropic({ apiKey: cfg.apiKey, maxRetries: cfg.maxRetries });
      this.available = true;
      this.unavailableReason = null;
    }
  }

  async run<S extends z.ZodType>(req: LlmRequest<S>): Promise<LlmResult<z.infer<S>>> {
    if (!this.client) throw new Error(this.unavailableReason ?? 'AI unavailable');
    const content = req.content.map((b) => {
      const cache = b.cache ? { cache_control: { type: 'ephemeral' as const } } : {};
      return b.type === 'text'
        ? { type: 'text' as const, text: b.text, ...cache }
        : { type: 'document' as const, title: b.title.slice(0, 200), source: { type: 'base64' as const, media_type: 'application/pdf' as const, data: b.base64 }, ...cache };
    });
    const response = await this.client.messages.parse(
      {
        model: this.cfg.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: [{ role: 'user', content }],
        output_config: { format: zodOutputFormat(req.schema), effort: req.effort ?? 'medium' },
      },
      { timeout: req.timeoutMs },
    );
    const usage = { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens };
    if (response.stop_reason === 'refusal') throw Object.assign(new Error('AI declined the request'), { usage });
    if (response.stop_reason === 'max_tokens') throw Object.assign(new Error('AI output truncated'), { usage });
    if (!response.parsed_output) throw Object.assign(new Error('AI returned no parsable output'), { usage });
    return { data: req.schema.parse(response.parsed_output) as z.infer<S>, usage };
  }
}

/** Test double: answers each task with a scripted function; records requests. */
export class ScriptedLlm implements Llm {
  readonly available = true;
  readonly unavailableReason = null;
  readonly model = 'scripted-test';
  calls: LlmRequest<z.ZodType>[] = [];
  constructor(private readonly impl: (req: LlmRequest<z.ZodType>) => unknown) {}
  async run<S extends z.ZodType>(req: LlmRequest<S>): Promise<LlmResult<z.infer<S>>> {
    this.calls.push(req as unknown as LlmRequest<z.ZodType>);
    const raw = await this.impl(req as unknown as LlmRequest<z.ZodType>);
    return { data: req.schema.parse(raw) as z.infer<S>, usage: { inputTokens: 1000, outputTokens: 100 } };
  }
}

export class NoLlm implements Llm {
  readonly available = false;
  readonly model = null;
  constructor(readonly unavailableReason: string = 'AI unavailable') {}
  run<S extends z.ZodType>(): Promise<LlmResult<z.infer<S>>> {
    return Promise.reject(new Error(this.unavailableReason));
  }
}
