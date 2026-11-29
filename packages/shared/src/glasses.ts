import type { Snapshot } from './api.js';
import { REMINDER_SHOW_SEC, type Alert, type AnswerDraftStatus, type SavedQuestion } from './schemas.js';
import { computeTimer, formatDuration, formatMinutes } from './timer.js';
import { hourglassLevel } from './hourglass.js';
import { truncate } from './text.js';

/**
 * Pure view-model for the G2 display (576×288, monochrome, text containers).
 * Both the real SDK renderer and the labelled browser preview consume this, so
 * what the preview shows is exactly the text sent to the glasses.
 *
 * Design rules (Even "quiet tech" guidance + SDK limits):
 *  - one thing at a time: home OR one alert OR one question;
 *  - the wearer is looking at a room through this: show the fewest words that still say what is
 *    happening, hug the top-left and bottom-left edges and leave the middle of the view empty;
 *  - short lines (≤ ~44 chars), at most two body lines, no status that is merely "fine";
 *  - actions are a native list (scroll to select, tap to confirm); the selected row is the
 *    only outlined element on screen (Even OS "focus based navigation");
 *  - sentence case, no ALL CAPS: the display has one font and one size, so hierarchy comes
 *    from position and brightness only;
 *  - root double-tap always opens the system exit dialog.
 */

export type GlassesPageKind = 'home' | 'alert' | 'questions' | 'connecting';

export type GlassesAction =
  | 'open_alert'
  | 'open_questions'
  | 'next_section'
  | 'prev_section'
  | 'ack_alert'
  | 'save_question'
  | 'dismiss_alert'
  | 'question_answered'
  | 'question_defer'
  | 'question_next'
  | 'back'
  | 'start'
  | 'resume'
  | 'pause'
  | 'approve_answer'
  | 'skip_answer';

export interface GlassesMenuItem {
  label: string;
  action: GlassesAction;
}

export interface GlassesPage {
  kind: GlassesPageKind;
  /** Changes whenever containers or menu items change (requires rebuild). */
  layoutKey: string;
  header: string;
  body: string;
  footer: string;
  menu: GlassesMenuItem[];
  /**
   * Sand level (0..8) of the hourglass drawn before the header, or null/absent for no icon.
   * The icon says "time left", so the header beside it is just the number.
   */
  icon?: number | null;
}

export interface GlassesViewState {
  page: 'home' | 'alert' | 'questions';
  questionIndex: number;
}

export interface ConnectionInfo {
  online: boolean;
  /** Local ms since the last authoritative snapshot/pong. */
  offlineForMs: number;
}

export const LINE = 44;
/** The dim note beside the menu is short: it shares the bottom row with the action. */
export const NOTE = 30;
/** Longest agenda title shown in a menu row ("Next: …"). */
export const AGENDA_LABEL = 26;

const CATEGORY_LABEL: Record<Alert['category'], string> = {
  session_problem: 'Issue',
  shared_blocker: 'Blocker',
  repeated_question: 'Repeated question',
  question: 'Question',
};

export function alertHeadline(a: Alert): string {
  const who =
    a.distinctAuthorCount !== null
      ? `${a.distinctAuthorCount} ${a.distinctAuthorCount === 1 ? 'person' : 'people'}`
      : `${a.supportingMessageIds.length} msgs`;
  // The title already says what it is ("Audio issue", "Shared blocker"); only a bare question needs its label.
  const prefix = a.category === 'question' || a.category === 'repeated_question' ? `${CATEGORY_LABEL[a.category]}: ` : '';
  return truncate(`${prefix}${a.title} · ${who}`, LINE);
}

export function captureLine(s: Snapshot): string {
  const caps = s.status.capture;
  if (caps.length === 0) return 'Chat: not connected';
  const c = caps[0]!;
  if (c.stale) return 'Chat: stale (no heartbeat)';
  switch (c.state) {
    case 'capturing':
      return 'Chat: live';
    case 'no_chat_panel':
      return 'Chat: open the chat panel';
    case 'unsupported_layout':
      return 'Chat: layout not recognised';
    case 'not_in_meeting':
      return 'Chat: not in a meeting';
    case 'meeting_ended':
      return 'Chat: meeting ended';
    case 'stopped':
      return 'Chat: capture stopped';
  }
}

/** What is wrong with the chat link, or null while it is capturing (nothing is shown for "fine"). */
export function captureProblem(s: Snapshot): string | null {
  const line = captureLine(s);
  return line === 'Chat: live' ? null : line;
}

/**
 * The teacher's own reminder that is due right now: shown from its time for REMINDER_SHOW_SEC
 * seconds of running time. Nothing while the workshop is not running (a pause freezes the clock).
 */
export function activeReminder(s: Snapshot, serverNow: number): string | null {
  const list = s.workshop.settings.reminders;
  if (!list?.length) return null;
  const t = computeTimer(s.session.timer, [], s.workshop.totalDurationSec, serverNow);
  if (t.status !== 'running') return null;
  const elapsedSec = t.activeElapsedMs / 1000;
  const due = list.filter((r) => elapsedSec >= r.atSec && elapsedSec < r.atSec + REMINDER_SHOW_SEC).sort((a, b) => b.atSec - a.atSec)[0];
  return due ? due.text : null;
}

/**
 * Open alerts eligible for the glasses. Ordinary single `question` alerts stay
 * on the phone/desktop unless the workshop opts in (ordinaryQuestionsOnGlasses).
 */
export function glassesEligibleAlerts(s: Snapshot): Alert[] {
  const questionsToo = s.workshop.settings.ordinaryQuestionsOnGlasses;
  return s.alerts.filter((a) => a.status === 'open' && (questionsToo || a.category !== 'question'));
}

/** The single alert the glasses may show: only the server's `focusAlertId` (never a fallback). */
export function glassesFocusAlert(s: Snapshot): Alert | null {
  if (!s.focusAlertId) return null;
  return s.alerts.find((a) => a.id === s.focusAlertId && a.status === 'open') ?? null;
}

function openQuestions(s: Snapshot): SavedQuestion[] {
  return s.savedQuestions.filter((q) => q.status === 'open');
}

/** Footer note for the answer-draft lifecycle (null = show how the alert was classified). */
const ANSWER_NOTE: Record<AnswerDraftStatus, string | null> = {
  drafting: 'Drafting answer…',
  ready: null,
  no_answer: null,
  failed: null,
  skipped: null,
  posting: 'Posting…',
  posted: 'Answer posted',
  post_failed: 'Not posted — see phone',
};

export function buildGlassesPage(
  s: Snapshot | null,
  view: GlassesViewState,
  conn: ConnectionInfo,
  serverNow: number,
): GlassesPage {
  if (!s) {
    return {
      kind: 'connecting',
      layoutKey: 'connecting',
      header: 'Stagehand',
      body: conn.online ? 'Loading…' : 'Connecting…\nSign in on the phone if this stays.',
      footer: '',
      menu: [{ label: 'Retry', action: 'back' }],
    };
  }
  const offline = !conn.online && conn.offlineForMs > 3000;
  const offlineNote = offline ? `Offline ${formatDuration(conn.offlineForMs)}` : null;
  const reminder = activeReminder(s, serverNow);
  const alerts = glassesEligibleAlerts(s);
  const focus = glassesFocusAlert(s);
  const questions = openQuestions(s);

  if (view.page === 'alert' && focus) {
    const answer = focus.answer;
    const answerReady = answer?.status === 'ready' && !!answer.glassesText;
    const menu: GlassesMenuItem[] = [];
    if (answerReady) menu.push({ label: 'Post answer', action: 'approve_answer' });
    menu.push({ label: 'Acknowledge', action: 'ack_alert' });
    if (answerReady) menu.push({ label: 'Skip answer', action: 'skip_answer' });
    // Repeated questions are already listed in Questions; saving is for blockers and single questions.
    if (focus.category !== 'session_problem' && focus.category !== 'repeated_question') menu.push({ label: 'Save question', action: 'save_question' });
    menu.push({ label: 'Dismiss', action: 'dismiss_alert' });
    // Two lines at most: the suggested answer when there is one, otherwise what people are saying.
    const body = answerReady
      ? truncate(`Answer: ${answer.glassesText}`, LINE * 2)
      : truncate(focus.body, LINE * 2) + (focus.recoveredAuthorCount > 0 ? `\n${focus.recoveredAuthorCount} now say it works` : '');
    const answerNote = answer ? ANSWER_NOTE[answer.status] : null;
    const more = alerts.length > 1 ? `+${alerts.length - 1} more` : null;
    return {
      kind: 'alert',
      layoutKey: `alert:${focus.id}:${menu.map((m) => m.action).join(',')}`,
      header: alertHeadline(focus),
      body,
      footer: truncate(offlineNote ?? answerNote ?? reminder ?? more ?? '', NOTE),
      menu,
    };
  }

  if (view.page === 'questions' && questions.length > 0) {
    const i = Math.min(view.questionIndex, questions.length - 1);
    const q = questions[i]!;
    const menu: GlassesMenuItem[] = [
      { label: 'Answered', action: 'question_answered' },
      { label: 'Defer', action: 'question_defer' },
    ];
    if (questions.length > 1) menu.push({ label: 'Next', action: 'question_next' });
    return {
      kind: 'questions',
      layoutKey: `questions:${q.id}:${menu.length}`,
      header: `Question ${i + 1}/${questions.length}`,
      body: truncate(q.text, LINE * 2),
      footer: truncate(offlineNote ?? reminder ?? '', NOTE),
      menu,
    };
  }

  // Home: one line that says how much time is left, and an action only when there is one.
  const t = computeTimer(s.session.timer, [], s.workshop.totalDurationSec, serverNow);
  // The hourglass stands for "left"; only running over needs a word.
  const left = `${formatMinutes(t.totalRemainingMs).replace('+', '')}${t.workshopOvertime ? ' over' : ''}`;
  const icon = t.status === 'ended' ? null : t.status === 'ready' ? 8 : hourglassLevel(t.totalRemainingMs, t.deadlineMs);
  const header =
    t.status === 'ready' ? `Ready · ${formatMinutes(t.deadlineMs)}` : t.status === 'ended' ? 'Ended' : t.status === 'paused' ? `Paused · ${left}` : left;
  const menu: GlassesMenuItem[] = [];
  if (focus) menu.push({ label: truncate(focus.title, 24), action: 'open_alert' });
  if (t.status === 'ready') menu.push({ label: 'Start workshop', action: 'start' });
  if (t.status === 'paused') menu.push({ label: 'Resume', action: 'resume' });
  // The agenda: the item coming up sits at the bottom-left; tapping it moves on. "Back" is the row under it.
  const agenda = s.workshop.sections;
  if (agenda.length > 0 && (t.status === 'running' || t.status === 'paused')) {
    const at = Math.min(Math.max(0, s.session.timer.currentSectionIndex), agenda.length - 1);
    const next = agenda[at + 1];
    const prev = agenda[at - 1];
    if (next) menu.push({ label: `Next: ${truncate(next.title, AGENDA_LABEL)}`, action: 'next_section' });
    if (prev) menu.push({ label: `Back: ${truncate(prev.title, AGENDA_LABEL)}`, action: 'prev_section' });
  }
  // Open questions come last: they wait for a quiet moment, the agenda is what you tap most.
  if (questions.length) menu.push({ label: `Questions (${questions.length})`, action: 'open_questions' });
  return {
    kind: 'home',
    layoutKey: `home:${icon === null ? 'plain' : 'icon'}:${menu.map((m) => m.label).join('|')}`,
    header,
    icon,
    // The one thing that may sit under the time: a reminder the teacher wrote for this moment.
    body: reminder ? truncate(reminder, LINE) : '',
    // Only problems are worth a word: nothing is shown while the chat link and the server are fine.
    footer: truncate(offlineNote ?? (t.status === 'ended' ? null : captureProblem(s)) ?? '', NOTE),
    menu,
  };
}
