import { bootstrapContent } from './bootstrap.js';

/**
 * Content-script entry. Injected programmatically (never declared in the manifest) into
 * all frames of the chosen tab when the teacher presses Start.
 */
bootstrapContent({
  win: window,
  doc: document,
  getLocation: () => window.location,
  runtime: chrome.runtime,
});
