import type { GlassesStatus, Snapshot } from '@stagehand/shared';
import type { HubState } from './store/hub';

export type Level = 'ok' | 'warn' | 'error' | 'unknown';

export interface StatusItem {
  key: 'capture' | 'backend' | 'ai' | 'plugin' | 'glasses' | 'materials';
  label: string;
  level: Level;
  text: string;
  detail: string;
}

export const LEVEL_WORD: Record<Level, string> = { ok: 'OK', warn: 'Warning', error: 'Problem', unknown: 'Unknown' };

/** Snapshot older than this (while "online") means the stream has silently stalled. */
export const STALE_SNAPSHOT_MS = 45_000;

export function captureStatus(s: Snapshot | null): StatusItem {
  const base = { key: 'capture' as const, label: 'Chat capture' };
  if (!s) return { ...base, level: 'unknown', text: 'Unknown', detail: 'No workshop data yet.' };
  const c = s.status.capture[0];
  if (!c) {
    return { ...base, level: s.session.status === 'running' ? 'warn' : 'unknown', text: 'Not connected', detail: 'No browser extension is sending chat. Pair the extension and press Start in it.' };
  }
  const where = `${c.platform === 'meet' ? 'Google Meet' : 'Zoom'}${c.label ? ` · ${c.label}` : ''}`;
  if (c.stale) return { ...base, level: 'error', text: 'Stale', detail: `${where}: no heartbeat recently. The meeting tab may be closed or asleep.` };
  switch (c.state) {
    case 'capturing':
      return { ...base, level: 'ok', text: 'Live', detail: `${where}: capturing chat.${c.bufferedCount ? ` ${c.bufferedCount} buffered.` : ''}` };
    case 'no_chat_panel':
      return { ...base, level: 'warn', text: 'Chat panel closed', detail: `${where}: open the chat panel so messages can be read.` };
    case 'unsupported_layout':
      return { ...base, level: 'error', text: 'Layout not recognised', detail: `${where}: ${c.detail || 'the meeting page changed; capture cannot read chat.'}` };
    case 'not_in_meeting':
      return { ...base, level: 'warn', text: 'Not in a meeting', detail: `${where}: join the meeting to capture chat.` };
    case 'meeting_ended':
      return { ...base, level: 'warn', text: 'Meeting ended', detail: where };
    case 'stopped':
      return { ...base, level: 'warn', text: 'Stopped', detail: `${where}: capture was stopped in the extension.` };
  }
}

export function backendStatus(st: Pick<HubState, 'live' | 'liveError' | 'lastSnapshotAt' | 'authProblem'>, now = Date.now()): StatusItem {
  const base = { key: 'backend' as const, label: 'Backend' };
  if (st.authProblem || st.live === 'auth_failed') {
    return { ...base, level: 'error', text: 'Not authorised', detail: st.authProblem ?? 'Sign in or pair again.' };
  }
  switch (st.live) {
    case 'open':
      if (st.lastSnapshotAt !== null && now - st.lastSnapshotAt > STALE_SNAPSHOT_MS) {
        return { ...base, level: 'warn', text: 'Stalled', detail: 'Connected, but no update from the server recently.' };
      }
      return { ...base, level: 'ok', text: 'Online', detail: 'Live updates connected.' };
    case 'connecting':
      return { ...base, level: 'unknown', text: 'Connecting…', detail: 'Opening the live connection.' };
    case 'reconnecting':
      return { ...base, level: 'error', text: 'Offline', detail: `Reconnecting automatically.${st.liveError ? ` Last error: ${st.liveError}` : ''}` };
    default:
      return { ...base, level: 'unknown', text: 'Not connected', detail: 'Finish setup to connect.' };
  }
}

export function aiStatus(s: Snapshot | null): StatusItem {
  const base = { key: 'ai' as const, label: 'AI' };
  if (!s) return { ...base, level: 'unknown', text: 'Unknown', detail: '' };
  const ai = s.status.ai;
  if (ai.mode === 'ai') return { ...base, level: 'ok', text: 'AI on', detail: `${ai.provider}${ai.model ? ` · ${ai.model}` : ''}` };
  if (ai.mode === 'fallback') {
    return { ...base, level: 'warn', text: 'Rules only', detail: `AI unavailable, deterministic rules in use${ai.reason ? `: ${ai.reason}` : '.'}` };
  }
  return { ...base, level: 'unknown', text: 'Off', detail: `AI classification disabled; rules only${ai.reason ? ` (${ai.reason})` : ''}.` };
}

export function pluginStatus(s: Snapshot | null): StatusItem {
  const base = { key: 'plugin' as const, label: 'Plugin' };
  if (!s) return { ...base, level: 'unknown', text: 'Unknown', detail: '' };
  const ps = s.status.plugins;
  const connected = ps.filter((p) => p.connected);
  if (connected.length) return { ...base, level: 'ok', text: connected.length > 1 ? `${connected.length} connected` : 'Connected', detail: connected.map((p) => p.label).join(', ') };
  if (ps.length) return { ...base, level: 'warn', text: 'Paired, offline', detail: 'The phone plugin is paired but not connected. Open Stagehand in the Even app.' };
  return { ...base, level: 'unknown', text: 'Not paired', detail: 'Pair the Even Hub plugin on your phone.' };
}

/** Best glasses report across connected plugins (plus this device's own, if any). */
export function bestGlasses(s: Snapshot | null, local: GlassesStatus | null): GlassesStatus | null {
  const reports = (s?.status.plugins ?? []).filter((p) => p.connected && p.glasses).map((p) => p.glasses!);
  if (local) reports.push(local);
  const score = (g: GlassesStatus) => (g.renderMode === 'sdk' ? 10 : 0) + (g.lastRenderOk ? 5 : 0) + (g.connectType === 'connected' ? 1 : 0);
  return reports.sort((a, b) => score(b) - score(a))[0] ?? null;
}

export function isGlassesConfirmed(g: GlassesStatus | null): boolean {
  return Boolean(g && g.renderMode === 'sdk' && g.bridge && g.lastRenderOk === true);
}

export function glassesStatus(s: Snapshot | null, local: GlassesStatus | null): StatusItem {
  const base = { key: 'glasses' as const, label: 'Glasses' };
  const g = bestGlasses(s, local);
  if (!g) {
    const anyPlugin = (s?.status.plugins ?? []).some((p) => p.connected);
    return {
      ...base,
      level: anyPlugin ? 'warn' : 'unknown',
      text: 'Not confirmed',
      detail: anyPlugin ? 'The plugin is connected but has not reported a glasses render yet.' : 'No glasses render has been reported.',
    };
  }
  if (g.renderMode === 'preview') return { ...base, level: 'warn', text: 'Preview only', detail: 'Only the browser preview is rendering; this is not the Even SDK.' };
  if (g.lastRenderOk === false) return { ...base, level: 'error', text: 'Render failed', detail: 'The Even SDK rejected the last page.' };
  if (g.connectType && g.connectType !== 'connected') return { ...base, level: 'warn', text: `Glasses ${g.connectType}`, detail: 'The Even app reports the glasses are not connected.' };
  if (isGlassesConfirmed(g)) return { ...base, level: 'ok', text: 'Rendering', detail: `Rendered through the Even SDK${g.model ? ` on ${g.model.toUpperCase()}` : ''}.` };
  return { ...base, level: 'warn', text: 'Waiting for render', detail: 'SDK bridge present, no successful render yet.' };
}

/** Workshop materials that answer drafts are grounded in (quiet: never an error-level alarm). */
export function materialsStatus(s: Snapshot | null): StatusItem {
  const base = { key: 'materials' as const, label: 'Materials' };
  if (!s) return { ...base, level: 'unknown', text: 'Unknown', detail: '' };
  const c = s.context;
  const n = `${c.sourceCount} ${c.sourceCount === 1 ? 'source' : 'sources'}`;
  switch (c.status) {
    case 'empty':
      return { ...base, level: 'unknown', text: 'None', detail: 'No workshop materials yet, so no answers can be drafted. Add links or notes under Materials.' };
    case 'building':
      return { ...base, level: 'unknown', text: 'Reading…', detail: `Claude is reading ${n}.` };
    case 'ready':
      return { ...base, level: 'ok', text: n, detail: `Answers are drafted only from these ${n}.` };
    case 'failed':
      return { ...base, level: 'warn', text: 'Not ready', detail: 'Reading the materials failed. Open Materials to retry.' };
  }
}

export function allStatuses(st: HubState, now = Date.now()): StatusItem[] {
  return [captureStatus(st.snapshot), backendStatus(st, now), aiStatus(st.snapshot), pluginStatus(st.snapshot), glassesStatus(st.snapshot, st.glasses)];
}

export interface StatusSummary {
  /** Nothing needs the teacher's attention. */
  allSet: boolean;
  /** Short reassurance shown next to "All set". */
  headline: string;
  /** The items worth a chip, most serious first. */
  attention: StatusItem[];
  worst: Level;
}

const SHORT_LABEL: Record<StatusItem['key'], string> = { capture: 'Chat', backend: 'Server', ai: 'AI', plugin: 'Phone', glasses: 'Glasses', materials: 'Materials' };
const LEVEL_RANK: Record<Level, number> = { error: 0, warn: 1, unknown: 2, ok: 3 };

/** Compact chip wording, e.g. "Chat: not connected", "AI: rules only", "Glasses: preview only". */
export function chipText(i: StatusItem): string {
  const short = SHORT_LABEL[i.key];
  let text = i.text;
  if (text.toLowerCase().startsWith(`${short.toLowerCase()} `)) text = text.slice(short.length + 1);
  return `${short}: ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

/**
 * One quiet line instead of six cells: everything that is fine stays silent.
 * Materials are informational (only a failed read is worth a chip), and an
 * unconfirmed glasses render is implied while no phone is connected.
 */
export function summariseStatuses(items: StatusItem[]): StatusSummary {
  const by = (k: StatusItem['key']) => items.find((i) => i.key === k);
  const phoneOk = by('plugin')?.level === 'ok';
  const attention = items
    .filter((i) => {
      if (i.level === 'ok') return false;
      if (i.key === 'materials') return i.level === 'warn' || i.level === 'error';
      if (i.key === 'glasses' && !phoneOk && i.level === 'unknown') return false;
      return true;
    })
    .sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level]);
  const worst = attention[0]?.level ?? 'ok';
  return { allSet: attention.length === 0, headline: 'Chat live, glasses on', attention, worst };
}
