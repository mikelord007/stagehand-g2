import { CONTENT_CONFIG_KEY, type ContentConfig, type PostChatMsg, type StopContentMsg } from '../messages.js';
import { Background, type TabsPort } from './controller.js';
import { chromeKV } from './storage.js';

/**
 * MV3 service worker entry. All listeners are registered synchronously at top level so
 * Chrome can wake the worker for them; all state lives in chrome.storage.local.
 */

const ALARM = 'stagehand-tick';

const tabs: TabsPort = {
  async get(tabId) {
    try {
      const t = await chrome.tabs.get(tabId);
      return typeof t.id === 'number' ? { id: t.id, url: t.url, title: t.title } : null;
    } catch {
      return null;
    }
  },
  async inject(tabId, config: ContentConfig) {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (key: string, cfg: ContentConfig) => {
        (globalThis as unknown as Record<string, unknown>)[key] = cfg;
      },
      args: [CONTENT_CONFIG_KEY, config],
    });
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['content.js'] });
  },
  async sendStop(tabId, captureId) {
    const msg: StopContentMsg = { type: 'stagehand_stop', captureId };
    try {
      await chrome.tabs.sendMessage(tabId, msg);
    } catch {
      /* no listener (tab reloaded/closed) — nothing to stop */
    }
  },
  // Only ever called with the active capture's tab id; one frame (the one showing the chat).
  postChat: (tabId, frameId, msg: PostChatMsg) => chrome.tabs.sendMessage(tabId, msg, { frameId }),
};

const bg = new Background({
  kv: chromeKV(chrome.storage.local),
  fetch: (input, init) => fetch(input, init),
  tabs,
  extensionId: chrome.runtime.id,
  wake: (ms, fn) => {
    // Only useful while the worker stays alive; the 30 s alarm is the durable fallback.
    if (ms < 25_000) setTimeout(fn, ms);
  },
  label: 'Stagehand browser extension',
});

function ensureAlarm(): void {
  void chrome.alarms.get(ALARM).then((a) => {
    if (!a) void chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
  });
}

chrome.runtime.onInstalled.addListener(() => ensureAlarm());
chrome.runtime.onStartup.addListener(() => {
  ensureAlarm();
  void bg.onBrowserStartup();
});
ensureAlarm();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) void bg.onAlarm();
});

chrome.runtime.onMessage.addListener((msg: unknown, sender, sendResponse) => {
  bg.handleMessage(msg, sender).then(sendResponse, (err: unknown) =>
    sendResponse({ ok: false, error: `internal error: ${String(err).slice(0, 200)}` }),
  );
  return true; // async response
});

chrome.tabs.onRemoved.addListener((tabId) => void bg.onTabRemoved(tabId));
chrome.tabs.onUpdated.addListener((tabId, change, tab) => void bg.onTabUpdated(tabId, change, tab.url));
