import { describe, expect, it } from 'vitest';
import {
  computeTimer, dueMilestones, end, extendSection, extendWorkshop, formatDuration, goToSection,
  initialTimer, pause, resume, start, statusOf, TimerError, type AgendaSection, type TimerState,
} from '../src/index.js';

const sections: AgendaSection[] = [
  { id: 's1', title: 'Intro', plannedSec: 600, cue: 'Say hi' },
  { id: 's2', title: 'Deploy', plannedSec: 1200, cue: '' },
  { id: 's3', title: 'Q&A', plannedSec: 600, cue: '' },
];
const TOTAL = 2400; // 40 min
const T0 = 1_700_000_000_000;
const min = 60_000;

describe('timer', () => {
  it('counts down from authoritative start time', () => {
    const t = start(initialTimer(), T0);
    const v = computeTimer(t, sections, TOTAL, T0 + 5 * min);
    expect(v.status).toBe('running');
    expect(v.totalRemainingMs).toBe(35 * min);
    expect(v.section?.remainingMs).toBe(5 * min);
  });

  it('pause/resume excludes paused time', () => {
    let t = start(initialTimer(), T0);
    t = pause(t, T0 + 2 * min);
    expect(statusOf(t)).toBe('paused');
    // Time passes while paused — nothing changes.
    expect(computeTimer(t, sections, TOTAL, T0 + 10 * min).activeElapsedMs).toBe(2 * min);
    t = resume(t, T0 + 10 * min);
    const v = computeTimer(t, sections, TOTAL, T0 + 11 * min);
    expect(v.activeElapsedMs).toBe(3 * min);
    expect(v.section?.remainingMs).toBe(7 * min);
  });

  it('reports overtime for sections and workshop', () => {
    const t = start(initialTimer(), T0);
    const v = computeTimer(t, sections, TOTAL, T0 + 12 * min);
    expect(v.section?.overtime).toBe(true);
    expect(v.section?.remainingMs).toBe(-2 * min);
    expect(formatDuration(v.section!.remainingMs)).toBe('+2:00');
    const late = computeTimer(t, sections, TOTAL, T0 + 45 * min);
    expect(late.workshopOvertime).toBe(true);
    expect(late.totalRemainingMs).toBe(-5 * min);
  });

  it('section advance resets section clock but not workshop clock', () => {
    let t = start(initialTimer(), T0);
    t = goToSection(t, 1, sections.length, T0 + 8 * min);
    const v = computeTimer(t, sections, TOTAL, T0 + 10 * min);
    expect(v.section?.title).toBe('Deploy');
    expect(v.section?.elapsedMs).toBe(2 * min);
    expect(v.totalRemainingMs).toBe(30 * min);
  });

  it('returning to a previous section resumes its accumulated time', () => {
    let t = start(initialTimer(), T0);
    t = goToSection(t, 1, 3, T0 + 4 * min);
    t = goToSection(t, 0, 3, T0 + 6 * min);
    const v = computeTimer(t, sections, TOTAL, T0 + 7 * min);
    expect(v.section?.elapsedMs).toBe(5 * min);
  });

  it('extending a section does not extend the workshop deadline', () => {
    let t = start(initialTimer(), T0);
    t = extendSection(t, 's1', 300);
    const v = computeTimer(t, sections, TOTAL, T0 + 10 * min);
    expect(v.section?.remainingMs).toBe(5 * min);
    expect(v.deadlineMs).toBe(TOTAL * 1000);
    t = extendWorkshop(t, 600);
    expect(computeTimer(t, sections, TOTAL, T0 + 10 * min).totalRemainingMs).toBe(40 * min);
  });

  it('is reproducible after refresh (pure function of persisted state)', () => {
    let t: TimerState = start(initialTimer(), T0);
    t = pause(t, T0 + min);
    t = resume(t, T0 + 3 * min);
    const restored = JSON.parse(JSON.stringify(t)) as TimerState;
    expect(computeTimer(restored, sections, TOTAL, T0 + 20 * min)).toEqual(computeTimer(t, sections, TOTAL, T0 + 20 * min));
  });

  it('handles a client clock skew by using server-supplied now', () => {
    const t = start(initialTimer(), T0);
    const skewedClientNow = T0 + 5 * min - 90_000; // client 90 s behind
    const offset = 90_000;
    expect(computeTimer(t, sections, TOTAL, skewedClientNow + offset).totalRemainingMs).toBe(35 * min);
  });

  it('end freezes the clock and closes an open pause', () => {
    let t = start(initialTimer(), T0);
    t = pause(t, T0 + 5 * min);
    t = end(t, T0 + 9 * min);
    expect(statusOf(t)).toBe('ended');
    expect(computeTimer(t, sections, TOTAL, T0 + 60 * min).activeElapsedMs).toBe(5 * min);
  });

  it('rejects invalid transitions', () => {
    expect(() => pause(initialTimer(), T0)).toThrow(TimerError);
    expect(() => resume(start(initialTimer(), T0), T0)).toThrow(TimerError);
    expect(() => goToSection(start(initialTimer(), T0), 5, 3, T0)).toThrow(TimerError);
    expect(() => extendSection(initialTimer(), 's1', 0)).toThrow(TimerError);
  });

  it('milestones fire once per section visit', () => {
    let t = start(initialTimer(), T0);
    let v = computeTimer(t, sections, TOTAL, T0 + 8.5 * min);
    let due = dueMilestones(t, v);
    expect(due.map((d) => d.key)).toEqual(['section:s1:1:warn']);
    t = { ...t, firedMilestones: [...t.firedMilestones, ...due.map((d) => d.key)] };
    expect(dueMilestones(t, computeTimer(t, sections, TOTAL, T0 + 9 * min))).toEqual([]);
    v = computeTimer(t, sections, TOTAL, T0 + 10.1 * min);
    due = dueMilestones(t, v);
    expect(due.map((d) => d.key)).toEqual(['section:s1:1:over']);
  });

  it('paused sessions do not emit milestones', () => {
    let t = start(initialTimer(), T0);
    t = pause(t, T0 + 9 * min);
    expect(dueMilestones(t, computeTimer(t, sections, TOTAL, T0 + 30 * min))).toEqual([]);
  });
});
