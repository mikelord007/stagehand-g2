import type { CommandResponse, PublicState } from '../background/controller.js';
import { MEETING_URL_PATTERNS, normalizeServerUrl, platformForUrl } from '../urls.js';
import type { PopupCommand } from '../messages.js';
import { describeOutbox, describeState, describeWorkshop, formatAgo, serverHost } from './format.js';

/** Popup UI. Talks only to the service worker; never sees the token. Uses textContent only. */

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

let state: PublicState | null = null;
let selectedTabId: number | null = null;
let busy = false;

async function send(cmd: PopupCommand): Promise<CommandResponse> {
  try {
    const res = (await chrome.runtime.sendMessage(cmd)) as CommandResponse | undefined;
    return res ?? { ok: false, error: 'No response from the extension background' };
  } catch (e) {
    return { ok: false, error: `Extension background unavailable: ${String(e)}` };
  }
}

function toast(text: string, ok = false): void {
  const t = $('toast');
  t.textContent = text;
  t.classList.toggle('ok', ok);
  t.hidden = !text;
}

function setText(id: string, text: string): void {
  const el = $(id);
  if (el.textContent !== text) el.textContent = text;
}

async function refresh(): Promise<void> {
  const r = await send({ type: 'get_state' });
  if (r.ok || r.state) state = r.state ?? state;
  if (!r.ok && !r.state) toast(r.error);
  render();
  await renderTabs();
}

function render(): void {
  const s = state;
  const paired = !!s?.pairing;
  $('pair-form').hidden = paired;
  $('paired').hidden = !paired;
  if (s?.pairing) {
    setText('server-host', serverHost(s.pairing.serverUrl));
    const workshopLine = s.capture ? describeWorkshop(s.workshop) : '';
    setText('workshop-line', workshopLine);
    $('workshop-line').hidden = !workshopLine;
    const inv = $('pair-invalid');
    inv.hidden = !s.pairing.invalid;
    if (s.pairing.invalid) inv.textContent = `This pairing was rejected by the server (${s.pairing.invalidReason ?? 'revoked'}). Unpair and pair again with a new code.`;
  }
  const capturing = !!s?.capture;
  const canStart = paired && !s?.pairing?.invalid && selectedTabId !== null && !busy;
  ($('start-btn') as HTMLButtonElement).disabled = !canStart;
  ($('start-btn') as HTMLButtonElement).textContent = capturing && s?.capture?.tabId !== selectedTabId ? 'Switch capture to this tab' : 'Start capture';
  ($('stop-btn') as HTMLButtonElement).disabled = !capturing || busy;
  ($('pair-btn') as HTMLButtonElement).disabled = busy;

  const st = s?.capture ? s.stats.state : (s?.stats.state ?? 'stopped');
  const badge = $('state-badge');
  badge.dataset.state = st;
  const d = describeState(st);
  setText('state-badge', d.label);
  setText('state-detail', [d.help, s?.stats.detail && s.stats.detail !== d.help ? s.stats.detail : ''].filter(Boolean).join(' — '));

  const now = Date.now();
  setText('h-platform', s?.stats.platform === 'meet' ? 'Google Meet' : s?.stats.platform === 'zoom' ? 'Zoom Web App' : '—');
  setText('h-last', s?.stats.lastMessageObservedAt ? formatAgo(now - s.stats.lastMessageObservedAt) : '—');
  setText('h-sent', String(s?.stats.messagesSent ?? 0) + (s?.stats.duplicates ? ` (+${s.stats.duplicates} duplicates)` : ''));
  setText('h-buffered', `${s?.buffered ?? 0} / ${s?.queueMax ?? 500}`);
  setText('h-dropped', String(s?.stats.droppedCount ?? 0));
  setText('h-private', String(s?.stats.skippedPrivate ?? 0));
  setText('h-ambiguous', String(s?.stats.skippedAmbiguous ?? 0));
  setText('h-self', String(s?.stats.skippedSelf ?? 0));
  const lr = s?.delivery.lastResult;
  setText('h-delivery', lr ? `${lr.ok ? 'OK' : 'Failed'} ${formatAgo(now - lr.at)} — ${lr.message}` : '—');
  setText(
    'h-session',
    s?.delivery.serverSession === 'active'
      ? 'Active'
      : s?.delivery.serverSession === 'no_active_session'
        ? 'No active session — messages are buffered until you start one in Stagehand'
        : '—',
  );
  const outboxLine = describeOutbox(s?.outbox);
  setText('outbox-line', outboxLine);
  $('outbox-line').hidden = !outboxLine;
  const b = s?.backend;
  setText(
    'h-backend',
    !b || b.reachable === null ? '—' : b.reachable ? `Reachable (checked ${formatAgo(now - (b.checkedAt ?? now))})` : `Unreachable: ${b.error ?? 'unknown error'}`,
  );
}

let lastTabsKey = '';
async function renderTabs(): Promise<void> {
  const tabs: chrome.tabs.Tab[] = await chrome.tabs.query({ url: MEETING_URL_PATTERNS }).catch(() => []);
  const items = tabs
    .filter((t) => typeof t.id === 'number' && platformForUrl(t.url))
    .map((t) => {
      const platform = platformForUrl(t.url)!;
      const zoomWeb = platform === 'zoom' && /\/wc\//.test(new URL(t.url!).pathname);
      return {
        id: t.id!,
        label: platform === 'meet' ? 'Google Meet' : zoomWeb ? 'Zoom Web App' : 'Zoom (not in a web-client meeting)',
        title: t.title || t.url || '',
      };
    });
  const activeTabId = state?.capture?.tabId ?? null;
  if (selectedTabId === null || !items.some((i) => i.id === selectedTabId)) {
    selectedTabId = activeTabId ?? items[0]?.id ?? null;
  }
  const key = JSON.stringify([items, activeTabId, selectedTabId]);
  if (key === lastTabsKey) return;
  lastTabsKey = key;

  const ul = $('tab-list');
  ul.replaceChildren();
  $('no-tabs').hidden = items.length > 0;
  for (const it of items) {
    const li = document.createElement('li');
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'tab';
    radio.value = String(it.id);
    radio.checked = it.id === selectedTabId;
    radio.addEventListener('change', () => {
      selectedTabId = it.id;
      render();
    });
    const text = document.createElement('span');
    const p = document.createElement('span');
    p.className = 'platform';
    p.textContent = it.label + (it.id === activeTabId ? ' • capturing' : '');
    const t = document.createElement('span');
    t.className = 'title';
    t.textContent = it.title;
    text.append(p, document.createElement('br'), t);
    label.append(radio, text);
    li.append(label);
    ul.append(li);
  }
  render();
}

async function withBusy(fn: () => Promise<void>): Promise<void> {
  busy = true;
  render();
  try {
    await fn();
  } finally {
    busy = false;
    render();
  }
}

function onPairSubmit(ev: SubmitEvent): void {
  ev.preventDefault();
  const serverUrl = ($('server-url') as HTMLInputElement).value;
  const code = ($('pair-code') as HTMLInputElement).value.trim();
  const norm = normalizeServerUrl(serverUrl);
  if ('error' in norm) return toast(norm.error);
  if (code.length < 6) return toast('Enter the pairing code shown in the Stagehand dashboard.');
  // Must run synchronously inside the click/submit gesture: request access to THIS server only.
  const permission = chrome.permissions.request({ origins: [norm.originPattern] });
  void withBusy(async () => {
    const granted = await permission.catch((e: unknown) => {
      toast(`Could not request permission: ${String(e)}`);
      return null;
    });
    if (granted === null) return;
    if (!granted) return toast('Permission to contact the server was not granted.');
    toast('Pairing…', true);
    const r = await send({ type: 'pair', serverUrl: norm.baseUrl, code });
    if (r.ok) {
      state = r.state;
      ($('pair-code') as HTMLInputElement).value = '';
      toast(`Paired to ${r.state.pairing ? serverHost(r.state.pairing.serverUrl) : 'the server'}.`, true);
    } else toast(r.error);
  });
}

function onUnpair(): void {
  const origin = state?.pairing?.serverUrl;
  void withBusy(async () => {
    const r = await send({ type: 'unpair' });
    if (r.ok) state = r.state;
    if (origin) {
      const norm = normalizeServerUrl(origin);
      if (!('error' in norm)) await chrome.permissions.remove({ origins: [norm.originPattern] }).catch(() => false);
    }
    toast(r.ok ? 'Unpaired.' : r.error, r.ok);
  });
}

function onStart(): void {
  if (selectedTabId === null) return;
  const tabId = selectedTabId;
  const includeExisting = ($('include-existing') as HTMLInputElement).checked;
  void withBusy(async () => {
    const r = await send({ type: 'start_capture', tabId, includeExisting });
    if (r.state) state = r.state;
    toast(r.ok ? 'Capture started. Keep the chat panel open in that tab.' : r.error, r.ok);
    lastTabsKey = '';
    await renderTabs();
  });
}

function onStop(): void {
  void withBusy(async () => {
    const r = await send({ type: 'stop_capture' });
    if (r.state) state = r.state;
    toast(r.ok ? 'Capture stopped.' : r.error, r.ok);
    lastTabsKey = '';
    await renderTabs();
  });
}

$('pair-form').addEventListener('submit', onPairSubmit);
$('unpair-btn').addEventListener('click', onUnpair);
$('start-btn').addEventListener('click', onStart);
$('stop-btn').addEventListener('click', onStop);

void refresh();
setInterval(() => void refresh(), 1000);
