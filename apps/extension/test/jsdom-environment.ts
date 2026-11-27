import { JSDOM } from 'jsdom';
import { populateGlobal, type Environment } from 'vitest/runtime';

/**
 * jsdom test environment that uses THIS package's jsdom (pinned ~29.1, which supports
 * Node 22.13+). The root-hoisted jsdom may be a newer major that requires Node ≥ 22.22
 * (its undici dependency crashes on Node 22.14 at import time), and vitest's built-in
 * `jsdom` environment would load that hoisted copy.
 */
const env: Environment = {
  name: 'jsdom',
  viteEnvironment: 'client',
  setup(global) {
    const dom = new JSDOM('<!DOCTYPE html>', { url: 'http://localhost:3000/', pretendToBeVisual: true });
    // Keep Node's fetch family + structuredClone (jsdom's AbortSignal is incompatible with Node fetch).
    const g = global as Record<string, unknown>;
    const keep = ['URL', 'URLSearchParams', 'fetch', 'Response', 'Request', 'Headers', 'AbortController', 'AbortSignal', 'structuredClone'];
    const saved = new Map(keep.map((k) => [k, g[k]] as const));
    const { keys, originals } = populateGlobal(global, dom.window, { bindFunctions: true });
    for (const [k, v] of saved) if (v !== undefined) g[k] = v;
    g.jsdom = dom; // lets tests call jsdom.reconfigure({ url })
    return {
      teardown(g) {
        dom.window.close();
        for (const key of keys) delete (g as Record<string, unknown>)[key];
        originals.forEach((v, k) => Object.defineProperty(g, k, v));
      },
    };
  },
};

export default env;
