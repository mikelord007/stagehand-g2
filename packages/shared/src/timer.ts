import type { AgendaSection, SessionStatus, TimerState } from './schemas.js';

/**
 * Pure countdown/agenda logic. All values are derived from authoritative
 * timestamps (server clock) and pause intervals, so a refresh, reconnect or
 * server restart reproduces exactly the same numbers.
 */

export function initialTimer(): TimerState {
  return {
    startedAt: null,
    endedAt: null,
    pauses: [],
    workshopExtensionSec: 0,
    sectionExtensionsSec: {},
    currentSectionIndex: 0,
    sectionLog: [],
    firedMilestones: [],
  };
}

export class TimerError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export function statusOf(t: TimerState): SessionStatus {
  if (t.endedAt !== null) return 'ended';
  if (t.startedAt === null) return 'ready';
  const last = t.pauses[t.pauses.length - 1];
  if (last && last.end === null) return 'paused';
  return 'running';
}

/** Active (unpaused) elapsed milliseconds at `now`. */
export function activeElapsedMs(t: TimerState, now: number): number {
  if (t.startedAt === null) return 0;
  const until = t.endedAt ?? now;
  let paused = 0;
  for (const p of t.pauses) {
    const end = p.end ?? until;
    const s = Math.max(p.start, t.startedAt);
    const e = Math.min(end, until);
    if (e > s) paused += e - s;
  }
  return Math.max(0, until - t.startedAt - paused);
}

export function start(t: TimerState, now: number): TimerState {
  if (t.startedAt !== null) throw new TimerError('already_started', 'Session already started');
  return { ...t, startedAt: now, sectionLog: [{ index: t.currentSectionIndex, atActiveMs: 0 }] };
}

export function pause(t: TimerState, now: number): TimerState {
  if (statusOf(t) !== 'running') throw new TimerError('not_running', 'Session is not running');
  return { ...t, pauses: [...t.pauses, { start: now, end: null }] };
}

export function resume(t: TimerState, now: number): TimerState {
  if (statusOf(t) !== 'paused') throw new TimerError('not_paused', 'Session is not paused');
  const pauses = t.pauses.slice();
  const last = pauses[pauses.length - 1]!;
  pauses[pauses.length - 1] = { start: last.start, end: Math.max(now, last.start) };
  return { ...t, pauses };
}

export function end(t: TimerState, now: number): TimerState {
  const s = statusOf(t);
  if (s === 'ended') throw new TimerError('already_ended', 'Session already ended');
  if (s === 'ready') throw new TimerError('not_started', 'Session has not started');
  let pauses = t.pauses;
  const last = pauses[pauses.length - 1];
  if (last && last.end === null) {
    pauses = [...pauses.slice(0, -1), { start: last.start, end: now }];
  }
  return { ...t, pauses, endedAt: now };
}

export function goToSection(t: TimerState, index: number, sectionCount: number, now: number): TimerState {
  if (sectionCount === 0) throw new TimerError('no_sections', 'Agenda has no sections');
  if (index < 0 || index >= sectionCount) throw new TimerError('bad_section', 'Section index out of range');
  if (statusOf(t) === 'ended') throw new TimerError('already_ended', 'Session already ended');
  if (index === t.currentSectionIndex) return t;
  if (t.startedAt === null) return { ...t, currentSectionIndex: index };
  return {
    ...t,
    currentSectionIndex: index,
    sectionLog: [...t.sectionLog, { index, atActiveMs: activeElapsedMs(t, now) }],
  };
}

export function extendSection(t: TimerState, sectionId: string, seconds: number): TimerState {
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 3600) {
    throw new TimerError('bad_extension', 'Extension must be 1..3600 seconds');
  }
  const prev = t.sectionExtensionsSec[sectionId] ?? 0;
  return { ...t, sectionExtensionsSec: { ...t.sectionExtensionsSec, [sectionId]: prev + seconds } };
}

export function extendWorkshop(t: TimerState, seconds: number): TimerState {
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > 4 * 3600) {
    throw new TimerError('bad_extension', 'Extension must be 1..14400 seconds');
  }
  return { ...t, workshopExtensionSec: t.workshopExtensionSec + seconds };
}

export interface SectionView {
  index: number;
  id: string;
  title: string;
  cue: string;
  plannedSec: number;
  extensionSec: number;
  allocatedMs: number;
  /** Active time spent in this section during the current visit plus earlier visits. */
  elapsedMs: number;
  remainingMs: number;
  overtime: boolean;
}

export interface TimerView {
  status: SessionStatus;
  now: number;
  activeElapsedMs: number;
  deadlineMs: number;
  totalRemainingMs: number;
  workshopOvertime: boolean;
  plannedAgendaSec: number;
  section: SectionView | null;
  nextSectionTitle: string | null;
  sectionCount: number;
}

/** Active time accumulated in each section across all visits. */
export function sectionElapsedTotals(t: TimerState, now: number): Map<number, number> {
  const totals = new Map<number, number>();
  const nowActive = activeElapsedMs(t, now);
  t.sectionLog.forEach((entry, i) => {
    const next = t.sectionLog[i + 1];
    const until = next ? next.atActiveMs : nowActive;
    totals.set(entry.index, (totals.get(entry.index) ?? 0) + Math.max(0, until - entry.atActiveMs));
  });
  return totals;
}

export function computeTimer(
  t: TimerState,
  sections: AgendaSection[],
  totalDurationSec: number,
  now: number,
): TimerView {
  const status = statusOf(t);
  const elapsed = activeElapsedMs(t, now);
  const deadlineMs = (totalDurationSec + t.workshopExtensionSec) * 1000;
  const totalRemainingMs = deadlineMs - elapsed;
  const idx = Math.min(t.currentSectionIndex, Math.max(0, sections.length - 1));
  const sec = sections[idx];
  let section: SectionView | null = null;
  if (sec) {
    const extensionSec = t.sectionExtensionsSec[sec.id] ?? 0;
    const allocatedMs = (sec.plannedSec + extensionSec) * 1000;
    const elapsedMs = sectionElapsedTotals(t, now).get(idx) ?? 0;
    const remainingMs = allocatedMs - elapsedMs;
    section = {
      index: idx,
      id: sec.id,
      title: sec.title,
      cue: sec.cue ?? '',
      plannedSec: sec.plannedSec,
      extensionSec,
      allocatedMs,
      elapsedMs,
      remainingMs,
      overtime: remainingMs < 0,
    };
  }
  return {
    status,
    now,
    activeElapsedMs: elapsed,
    deadlineMs,
    totalRemainingMs,
    workshopOvertime: totalRemainingMs < 0,
    plannedAgendaSec: sections.reduce((a, s) => a + s.plannedSec, 0),
    section,
    nextSectionTitle: sections[idx + 1]?.title ?? null,
    sectionCount: sections.length,
  };
}

export interface Milestone {
  key: string;
  message: string;
}

/**
 * Milestones that are currently due and have not been announced yet. The
 * server persists fired keys so each warning appears exactly once per
 * section visit (or once per workshop for workshop-level warnings).
 */
export function dueMilestones(t: TimerState, view: TimerView): Milestone[] {
  if (view.status !== 'running') return [];
  const fired = new Set(t.firedMilestones);
  const due: Milestone[] = [];
  const add = (key: string, message: string) => {
    if (!fired.has(key)) due.push({ key, message });
  };
  const rem = view.totalRemainingMs;
  if (rem <= 0) add('workshop:over', 'Workshop time is up');
  else if (rem <= 5 * 60_000 && view.deadlineMs > 10 * 60_000) add('workshop:5min', '5 min left in workshop');
  else if (rem <= 10 * 60_000 && view.deadlineMs > 20 * 60_000) add('workshop:10min', '10 min left in workshop');
  const s = view.section;
  if (s) {
    const visit = t.sectionLog.length;
    const warnAt = Math.min(120_000, s.allocatedMs / 4);
    if (s.remainingMs <= 0) add(`section:${s.id}:${visit}:over`, `${s.title}: section time is up`);
    else if (s.remainingMs <= warnAt) add(`section:${s.id}:${visit}:warn`, `${s.title}: ${formatDuration(s.remainingMs)} left`);
  }
  return due;
}

/** "12:05", "1:02:03"; negative values are rendered with a leading "+" (overtime). */
export function formatDuration(ms: number): string {
  const over = ms < 0;
  const totalSec = Math.floor(Math.abs(ms) / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const body = h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  return over ? `+${body}` : body;
}

/** Whole minutes, rounding toward the user-friendly side ("47 min", "+3 min"). */
export function formatMinutes(ms: number): string {
  if (ms < 0) return `+${Math.ceil(Math.abs(ms) / 60_000)} min`;
  return `${Math.ceil(ms / 60_000)} min`;
}
