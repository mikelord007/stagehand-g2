import { meetAdapter } from '../adapters/meet.js';
import { zoomAdapter } from '../adapters/zoom.js';
import type { Adapter, LocationLike } from '../adapters/types.js';
import type { ContentMessage } from '../messages.js';
import type { PostOptions } from '../adapters/post.js';
import { CONTENT_CONFIG_KEY, CONTENT_GUARD, isPostChatMessage, isStopMessage, parseContentConfig, type PostChatResult } from '../protocol.js';
import { CaptureEngine, type EngineOptions } from './engine.js';

export const ADAPTERS: readonly Adapter[] = [meetAdapter, zoomAdapter];

export interface ContentController {
  captureId: string;
  engine: CaptureEngine;
  stop(): void;
}

type Listener = (msg: unknown, sender: { id?: string; tab?: unknown }, sendResponse?: (response?: unknown) => void) => boolean | void;

/** The subset of chrome.runtime the content script uses (injectable for tests). */
export interface RuntimeLike {
  id: string;
  sendMessage(msg: ContentMessage): Promise<unknown>;
  onMessage: { addListener(l: Listener): void; removeListener(l: Listener): void };
}

export interface BootstrapEnv {
  win: object;
  doc: Document;
  getLocation: () => LocationLike;
  runtime: RuntimeLike;
  engineOptions?: Partial<EngineOptions>;
  postOptions?: PostOptions;
}

type Guarded = { [CONTENT_GUARD]?: ContentController; [CONTENT_CONFIG_KEY]?: unknown };

/**
 * Idempotent activation:
 * - reads the config the worker injected just before this script (no secrets in it);
 * - a window symbol guards against double activation; the same captureId is a no-op,
 *   a new captureId stops the old run first;
 * - frames where no adapter detects a meeting exit quietly.
 */
export function bootstrapContent(env: BootstrapEnv): ContentController | null {
  const w = env.win as Guarded;
  const config = parseContentConfig(w[CONTENT_CONFIG_KEY]);
  if (!config) return null;

  const existing = w[CONTENT_GUARD];
  if (existing) {
    if (existing.captureId === config.captureId) return existing;
    existing.stop();
  }

  const loc = env.getLocation();
  const adapter = ADAPTERS.find((a) => a.detect(loc, env.doc));
  if (!adapter) return null; // not a meeting frame (ads, auth iframes, the Zoom shell frame, ...)

  let stopped = false;
  // Posts run one at a time so two answers never interleave in the composer.
  let postChain: Promise<unknown> = Promise.resolve();
  const post = (text: string): Promise<PostChatResult> => {
    const run = postChain.then(async (): Promise<PostChatResult> => {
      if (stopped) return { ok: false, error: 'not_capturing', detail: 'Capture stopped in this tab', dispatched: false };
      // Remember the text first: even if the platform shows our post without the "You"/"Me"
      // label, the engine will not forward it as a participant message.
      engine.markOwnPost(text);
      try {
        return await adapter.postChat({ doc: env.doc, location: env.getLocation() }, text, env.postOptions);
      } catch (e) {
        return { ok: false, error: 'post_error', detail: String((e as Error)?.message ?? e).slice(0, 200), dispatched: false };
      }
    });
    postChain = run.catch(() => undefined);
    return run;
  };

  const onMessage: Listener = (msg, sender, sendResponse) => {
    if (sender.id !== env.runtime.id || sender.tab) return; // only our own service worker
    if (isStopMessage(msg) && msg.captureId === config.captureId) controller.stop();
    if (isPostChatMessage(msg) && msg.captureId === config.captureId) {
      void post(msg.text).then((r) => sendResponse?.(r));
      return true; // async response
    }
  };
  const win = env.win as Partial<Pick<Window, 'addEventListener' | 'removeEventListener'>>;
  const onPageHide = (): void => controller.stop();

  const engine = new CaptureEngine({
    adapter,
    captureId: config.captureId,
    includeExisting: config.includeExisting,
    doc: env.doc,
    getLocation: env.getLocation,
    send: (m) => env.runtime.sendMessage(m),
    ...env.engineOptions,
    onStopped: () => controller.stop(),
  });

  const controller: ContentController = {
    captureId: config.captureId,
    engine,
    stop() {
      if (stopped) return;
      stopped = true;
      engine.stop();
      env.runtime.onMessage.removeListener(onMessage);
      win.removeEventListener?.('pagehide', onPageHide);
      if (w[CONTENT_GUARD] === controller) delete w[CONTENT_GUARD];
    },
  };

  w[CONTENT_GUARD] = controller;
  env.runtime.onMessage.addListener(onMessage);
  win.addEventListener?.('pagehide', onPageHide);
  engine.start();
  return controller;
}
