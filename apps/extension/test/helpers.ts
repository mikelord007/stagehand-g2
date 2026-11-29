import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { CaptureEngine, type EngineOptions } from '../src/content/engine.js';
import type { Adapter, LocationLike } from '../src/adapters/types.js';
import type { CapturedMessage, ContentMessage } from '../src/messages.js';

const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'dom') + '/';

export function fixtureHtml(name: string): string {
  return readFileSync(FIXTURE_DIR + name, 'utf8');
}

/** Replace the jsdom document with a fixture. */
export function loadFixture(name: string): void {
  const html = fixtureHtml(name)
    .replace(/<!doctype[^>]*>/i, '')
    .replace(/<\/?html[^>]*>/gi, '');
  document.documentElement.innerHTML = html;
}

export const MEET_LOC: LocationLike = {
  hostname: 'meet.google.com',
  pathname: '/abc-defg-hij',
  href: 'https://meet.google.com/abc-defg-hij',
};
export const ZOOM_LOC: LocationLike = {
  hostname: 'app.zoom.us',
  pathname: '/wc/123456789/join',
  href: 'https://app.zoom.us/wc/123456789/join',
};

export interface Harness {
  engine: CaptureEngine;
  sent: ContentMessage[];
  batches(): CapturedMessage[];
  texts(): string[];
  health(): Extract<ContentMessage, { type: 'capture_health' }>[];
  loc: LocationLike;
}

export function harness(adapter: Adapter, loc: LocationLike, opts: Partial<EngineOptions> = {}): Harness {
  const sent: ContentMessage[] = [];
  const h: Harness = {
    loc: { ...loc },
    sent,
    engine: undefined as unknown as CaptureEngine,
    batches: () => sent.flatMap((m) => (m.type === 'capture_batch' ? m.messages : [])),
    texts: () => h.batches().map((m) => m.text),
    health: () => sent.filter((m): m is Extract<ContentMessage, { type: 'capture_health' }> => m.type === 'capture_health'),
  };
  h.engine = new CaptureEngine({
    adapter,
    captureId: 'cap_test_0001',
    includeExisting: true,
    doc: document,
    getLocation: () => h.loc,
    send: (m) => {
      sent.push(structuredClone(m));
      return Promise.resolve({ ok: true });
    },
    ...opts,
  });
  return h;
}
