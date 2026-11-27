import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadFixture } from './helpers.js';

/**
 * Smoke test of the BUILT content.js (skipped until `npm run build -w apps/extension` ran).
 * Runs the bundle in this jsdom window with a fake `chrome.runtime`; jsdom's URL is
 * http://localhost:3000, so the bundle must exit quietly (no adapter detects that origin),
 * proving it does not throw, does not register listeners and does not send anything.
 */
function findBuild(): string | null {
  for (const base of [process.cwd(), join(process.cwd(), 'apps', 'extension')]) {
    const p = join(base, 'build', 'content.js');
    if (existsSync(p)) return p;
  }
  return null;
}
const built = findBuild();

describe.skipIf(!built)('built content.js', () => {
  it('evaluates without errors and stays inert on a non-meeting origin', () => {
    loadFixture('meet-chat-basic.html');
    const sent: unknown[] = [];
    let listeners = 0;
    const g = globalThis as Record<string, unknown>;
    g.chrome = {
      runtime: {
        id: 'ext',
        sendMessage: async (m: unknown) => sent.push(m),
        onMessage: { addListener: () => listeners++, removeListener: () => listeners-- },
      },
    };
    g.__stagehandCaptureConfig = { captureId: 'cap_built_01', includeExisting: true };
    try {
      new Function(readFileSync(built!, 'utf8'))();
      expect(sent).toEqual([]);
      expect(listeners).toBe(0);
    } finally {
      delete g.chrome;
      delete g.__stagehandCaptureConfig;
    }
  });

  it('activates on a Meet URL, forwards chat, and stops on the worker stop message', () => {
    const dom = (globalThis as { jsdom?: { reconfigure(o: { url: string }): void } }).jsdom!;
    dom.reconfigure({ url: 'https://meet.google.com/abc-defg-hij' });
    loadFixture('meet-chat-basic.html');
    const sent: { type: string; messages?: { text: string }[] }[] = [];
    const ls: ((m: unknown, s: unknown) => void)[] = [];
    const g = globalThis as Record<string, unknown>;
    g.chrome = {
      runtime: {
        id: 'ext',
        sendMessage: async (m: { type: string }) => sent.push(m),
        onMessage: { addListener: (l: (m: unknown, s: unknown) => void) => ls.push(l), removeListener: (l: unknown) => ls.splice(ls.indexOf(l as never), 1) },
      },
    };
    g.__stagehandCaptureConfig = { captureId: 'cap_built_02', includeExisting: true };
    try {
      const code = readFileSync(built!, 'utf8');
      new Function(code)();
      new Function(code)(); // injected twice → still one listener
      expect(ls).toHaveLength(1);
      const texts = sent.flatMap((m) => (m.type === 'capture_batch' ? m.messages!.map((x) => x.text) : []));
      expect(texts).toEqual(['Hi everyone, ready when you are', "I can't hear you", "I can't hear you"]);
      ls[0]!({ type: 'stagehand_stop', captureId: 'cap_built_02' }, { id: 'ext' });
      expect(ls).toHaveLength(0);
    } finally {
      delete g.chrome;
      delete g.__stagehandCaptureConfig;
      dom.reconfigure({ url: 'http://localhost:3000/' });
    }
  });
});
