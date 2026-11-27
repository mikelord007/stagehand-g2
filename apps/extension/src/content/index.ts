import { meetAdapter } from '../adapters/meet.js';
import { zoomAdapter } from '../adapters/zoom.js';
import type { Adapter } from '../adapters/types.js';
import { CONTENT_CONFIG_KEY, CONTENT_GUARD, ContentConfig, StopContentMsg, type ContentMessage } from '../messages.js';
import { CaptureEngine } from './engine.js';

/**
 * Content-script entry. Injected programmatically (never declared in the manifest) into
 * all frames of the chosen tab when the teacher presses Start. Safe to inject repeatedly:
 * a window symbol guards against double activation; a new captureId replaces the old run.
 * Frames where no adapter detects a meeting exit quietly.
 */

export const ADAPTERS: readonly Adapter[] = [meetAdapter, zoomAdapter];

interface Controller {
  captureId: string;
  stop(): void;
}

type GuardedWindow = Window & { [CONTENT_GUARD]?: Controller; [CONTENT_CONFIG_KEY]?: unknown };

function main(): void {
  const w = window as GuardedWindow;
  const cfg = ContentConfig.safeParse(w[CONTENT_CONFIG_KEY]);
  if (!cfg.success) return;

  const existing = w[CONTENT_GUARD];
  if (existing) {
    if (existing.captureId === cfg.data.captureId) return; // injected twice for the same run
    existing.stop();
  }

  const adapter = ADAPTERS.find((a) => a.detect(window.location, document));
  if (!adapter) return; // not a meeting frame (ads, auth iframes, the Zoom shell frame, ...)

  const onMessage = (msg: unknown, sender: chrome.runtime.MessageSender): void => {
    if (sender.id !== chrome.runtime.id || sender.tab) return; // only our service worker
    const p = StopContentMsg.safeParse(msg);
    if (p.success) controller.stop();
  };

  const engine = new CaptureEngine({
    adapter,
    captureId: cfg.data.captureId,
    includeExisting: cfg.data.includeExisting,
    doc: document,
    getLocation: () => window.location,
    send: (m: ContentMessage) => chrome.runtime.sendMessage(m),
    onStopped: () => controller.stop(),
  });

  let stopped = false;
  const controller: Controller = {
    captureId: cfg.data.captureId,
    stop() {
      if (stopped) return;
      stopped = true;
      engine.stop();
      chrome.runtime.onMessage.removeListener(onMessage);
      window.removeEventListener('pagehide', onPageHide);
      if (w[CONTENT_GUARD] === controller) delete w[CONTENT_GUARD];
    },
  };
  const onPageHide = (): void => controller.stop();

  w[CONTENT_GUARD] = controller;
  chrome.runtime.onMessage.addListener(onMessage);
  window.addEventListener('pagehide', onPageHide);
  engine.start();
}

main();
