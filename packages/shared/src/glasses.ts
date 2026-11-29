import type { Snapshot } from './api.js';
import type { Alert, AnswerDraftStatus, SavedQuestion } from './schemas.js';
import { computeTimer, formatDuration, formatMinutes } from './timer.js';
import { truncate } from './text.js';

/**
 * Pure view-model for the G2 display (576×288, monochrome, text containers).
 * Both the real SDK renderer and the labelled browser preview consume this, so
 * what the preview shows is exactly the text sent to the glasses.
 *
 * Design rules (Even "quiet tech" guidance + SDK limits):
 *  - one thing at a time: home OR one alert OR one question;
 *  - short lines (≤ ~44 chars), no scrolling walls of text;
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
  // Session problems already read as issues ("Audio issue · 3 people"); others get a category prefix.
  const prefix = a.category === 'session_problem' ? '' : `${CATEGORY_LABEL[a.category]}: `;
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
  drafting: 'Drafting an answer…',
  ready: 'Suggested answer from your materials',
  no_answer: null,
  failed: null,
  skipped: null,
  posting: 'Posting answer to chat…',
  posted: 'Answer posted in chat',
  post_failed: 'Could not post answer — see phone',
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
      body: conn.online ? 'Loading workshop…' : 'Connecting to Stagehand server…\nPair on the phone if this persists.',
      footer: 'Double-tap to exit',
      menu: [{ label: 'Retry', action: 'back' }],
    };
  }
  const offline = !conn.online && conn.offlineForMs > 3000;
  const offlineTag = offline ? `Offline ${formatDuration(conn.offlineForMs)} ` : '';
  const alerts = glassesEligibleAlerts(s);
  const focus = glassesFocusAlert(s);
  const questions = openQuestions(s);

  if (view.page === 'alert' && focus) {
    const quotes = focus.evidence
      .filter((e) => !e.isRecovery)
      .slice(-2)
      .map((e) => truncate(`"${e.text}" — ${e.authorName}`, LINE));
    const recovered = focus.recoveredAuthorCount > 0 ? `\n${focus.recoveredAuthorCount} now say it works` : '';
    const more = alerts.length > 1 ? ` (+${alerts.length - 1} more)` : '';
    const answer = focus.answer;
    const answerReady = answer?.status === 'ready' && !!answer.glassesText;
    const menu: GlassesMenuItem[] = [];
    if (answerReady) menu.push({ label: 'Post answer to chat', action: 'approve_answer' });
    menu.push({ label: 'Acknowledge', action: 'ack_alert' });
    if (answerReady) menu.push({ label: 'Skip answer', action: 'skip_answer' });
    if (focus.category !== 'session_problem') menu.push({ label: 'Save question', action: 'save_question' });
    menu.push({ label: 'Dismiss', action: 'dismiss_alert' }, { label: 'Back', action: 'back' });
    const body = answerReady
      ? [truncate(focus.body, LINE), truncate(`Answer: ${answer.glassesText}`, LINE * 2)].join('\n')
      : [truncate(focus.body, LINE * 2), ...quotes].join('\n') + recovered;
    const answerNote = answer ? ANSWER_NOTE[answer.status] : null;
    const classified = focus.classifiedBy === 'ai' ? 'AI grouped' : focus.classifiedBy === 'fallback' ? 'Rules (AI fallback)' : 'Rules';
    return {
      kind: 'alert',
      layoutKey: `alert:${focus.id}:${menu.map((m) => m.action).join(',')}`,
      header: truncate(offlineTag + alertHeadline(focus), LINE),
      body,
      footer: truncate(`${answerNote ?? classified}${more}`, LINE),
      menu,
    };
  }

  if (view.page === 'questions' && questions.length > 0) {
    const i = Math.min(view.questionIndex, questions.length - 1);
    const q = questions[i]!;
    const askers = new Set(q.evidence.map((e) => e.authorName)).size;
    return {
      kind: 'questions',
      layoutKey: `questions:${q.id}`,
      header: truncate(`${offlineTag}Question ${i + 1}/${questions.length}`, LINE),
      body: truncate(q.text, LINE * 4) + (askers > 0 ? `\nAsked by ${askers}` : ''),
      footer: 'Tap an option · double-tap: back',
      menu: [
        { label: 'Mark answered', action: 'question_answered' },
        { label: 'Defer', action: 'question_defer' },
        { label: 'Next question', action: 'question_next' },
        { label: 'Back', action: 'back' },
      ],
    };
  }

  // Home
  const t = computeTimer(s.session.timer, s.workshop.sections, s.workshop.totalDurationSec, serverNow);
  const statusWord = { ready: 'Ready', running: 'Live', paused: 'Paused', ended: 'Ended' }[t.status];
  const totalText =
    t.status === 'ready'
      ? `${formatMinutes(t.deadlineMs)} planned`
      : t.workshopOvertime
        ? `${formatMinutes(t.totalRemainingMs)} over`
        : `${formatMinutes(t.totalRemainingMs)} left`;
  const header = truncate(`${offlineTag}${statusWord} · ${totalText}`, LINE);
  const lines: string[] = [];
  if (t.section) {
    lines.push(truncate(`${t.section.index + 1}/${t.sectionCount} ${t.section.title}`, LINE));
    lines.push(
      t.section.overtime
        ? `Section over by ${formatDuration(-t.section.remainingMs).replace('+', '')}`
        : `Section ${formatDuration(t.section.remainingMs)} left`,
    );
    if (t.section.cue) lines.push(truncate(`Cue: ${t.section.cue}`, LINE));
    else if (t.nextSectionTitle) lines.push(truncate(`Next: ${t.nextSectionTitle}`, LINE));
  } else {
    lines.push('No agenda sections');
  }
  if (s.milestone && serverNow - s.milestone.at < 15_000) lines.push(truncate(`! ${s.milestone.message}`, LINE));
  const quietOrStale = captureLine(s);
  const footer = truncate(
    `${quietOrStale} · ${s.status.ai.mode === 'ai' ? 'AI on' : s.status.ai.mode === 'disabled' ? 'AI off' : 'AI fallback'}${alerts.length ? ` · ${alerts.length} alert` : ''}`,
    LINE,
  );
  const menu: GlassesMenuItem[] = [];
  if (focus) menu.push({ label: truncate(`Alert: ${focus.title}`, 30), action: 'open_alert' });
  if (questions.length) menu.push({ label: `Questions (${questions.length})`, action: 'open_questions' });
  if (t.status === 'ready') menu.push({ label: 'Start workshop', action: 'start' });
  if (t.status === 'paused') menu.push({ label: 'Resume', action: 'resume' });
  if (t.status === 'running' && t.section && t.section.index < t.sectionCount - 1) {
    menu.push({ label: 'Next section', action: 'next_section' });
  }
  if (menu.length === 0) menu.push({ label: 'All quiet', action: 'back' });
  return {
    kind: 'home',
    layoutKey: `home:${menu.map((m) => m.label).join('|')}`,
    header,
    body: lines.join('\n'),
    footer,
    menu,
  };
}
