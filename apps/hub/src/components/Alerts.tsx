import { useEffect, useRef, useState, type ReactNode } from 'react';
import { LIMITS, type Alert, type EvidenceMessage, type Snapshot } from '@stagehand/shared';
import { focusedAlert } from '../glasses/controller';
import { captureStatus } from '../status';
import { useHub, useHubState, useLocalNow } from '../store/context';
import { Button, Empty, ErrorNote, clockTime, timeAgo, useTask } from './ui';

export const CATEGORY_NAME: Record<Alert['category'], string> = {
  session_problem: 'Session problem',
  shared_blocker: 'Shared blocker',
  repeated_question: 'Repeated question',
  question: 'Question',
};

export function classifiedByLabel(c: Alert['classifiedBy']): string {
  return c === 'ai' ? 'AI' : c === 'fallback' ? 'Rules (AI fallback)' : 'Rules';
}

export function peopleText(a: Alert): string {
  if (a.distinctAuthorCount === null) return `${a.supportingMessageIds.length} messages`;
  return `${a.distinctAuthorCount} ${a.distinctAuthorCount === 1 ? 'person' : 'people'}`;
}

export function EvidenceList({ evidence }: { evidence: EvidenceMessage[] }) {
  if (evidence.length === 0) return <p className="muted">No messages attached.</p>;
  return (
    <ol className="evidence">
      {evidence.map((e) => (
        <li key={e.id} className={e.isRecovery ? 'is-recovery' : undefined}>
          <p className="evidence-meta">
            <span className="evidence-author">{e.authorName || 'Unknown'}</span>
            <time dateTime={new Date(e.observedAt).toISOString()}>{clockTime(e.observedAt)}</time>
            {e.isRecovery ? <span className="badge badge-recovery">Says it works now</span> : null}
          </p>
          {/* Chat text is untrusted: rendered as plain text only. */}
          <p className="evidence-text">{e.text}</p>
        </li>
      ))}
    </ol>
  );
}

const ANSWERABLE: ReadonlySet<Alert['category']> = new Set(['question', 'shared_blocker', 'repeated_question']);

/** "Draft an answer" is offered only when Claude could actually ground one in the workshop materials. */
export function canRequestAnswer(alert: Alert, snapshot: Snapshot | null): boolean {
  if (!snapshot || alert.answer || alert.status !== 'open' || !ANSWERABLE.has(alert.category)) return false;
  return snapshot.context.status === 'ready' && snapshot.workshop.settings.aiEnabled && snapshot.status.ai.mode === 'ai';
}

/**
 * Suggested answer for an alert. Nothing is posted without an explicit "Post to chat";
 * approving queues the text for the extension, which reports back when it is in the chat.
 */
export function AnswerPanel({ alert, compact = false }: { alert: Alert; compact?: boolean }) {
  const hub = useHub();
  const { snapshot } = useHubState();
  const task = useTask((f: () => Promise<unknown>) => f());
  const a = alert.answer;
  if (!a) {
    if (!canRequestAnswer(alert, snapshot)) return null;
    return (
      <div className="answer answer-request">
        <Button tone="quiet" onClick={() => void task.run(() => hub.act({ type: 'request_answer', alertId: alert.id }))} busy={task.pending}>
          Draft an answer
        </Button>
        <ErrorNote error={task.error} />
      </div>
    );
  }
  const sources = a.sources.length ? <p className="answer-sources">From: {a.sources.join(' · ')}</p> : null;
  const approve = (text?: string) => void task.run(() => hub.act(text === undefined ? { type: 'approve_answer', alertId: alert.id } : { type: 'approve_answer', alertId: alert.id, text }));
  const skip = () => void task.run(() => hub.act({ type: 'skip_answer', alertId: alert.id }));
  switch (a.status) {
    case 'drafting':
      return (
        <p className="answer answer-quiet" role="status" data-testid="answer">
          Drafting an answer from your materials…
        </p>
      );
    case 'ready':
      // Re-mount the editor when the server sends a new draft.
      return <AnswerEditor key={`${alert.id}:${a.updatedAt}`} alert={alert} compact={compact} sources={sources} task={task} onApprove={approve} onSkip={skip} />;
    case 'posting':
      return (
        <div className="answer" data-testid="answer">
          <p className="answer-label" role="status">
            Approved — waiting for the browser extension to post it in the meeting chat…
          </p>
          {a.text ? <p className="answer-text">{a.text}</p> : null}
        </div>
      );
    case 'posted':
      return (
        <div className="answer answer-done" data-testid="answer">
          <p className="answer-label" role="status">
            Posted in meeting chat{a.edited ? ' (your edited version)' : ''}
          </p>
          {a.text && !compact ? <p className="answer-text">{a.text}</p> : null}
        </div>
      );
    case 'post_failed':
      return (
        <div className="answer answer-failed" data-testid="answer">
          <p className="answer-label">Could not post the answer{a.reason ? `: ${a.reason}` : '.'}</p>
          {a.text ? <p className="answer-text">{a.text}</p> : null}
          <div className="answer-actions">
            <Button onClick={() => approve()} busy={task.pending}>
              Try again
            </Button>
            <Button tone="quiet" onClick={skip} disabled={task.pending}>
              Skip
            </Button>
          </div>
          <ErrorNote error={task.error} />
        </div>
      );
    case 'no_answer':
      return (
        <p className="answer answer-quiet" data-testid="answer">
          No answer in your materials{a.reason ? `: ${a.reason}` : '.'}
        </p>
      );
    case 'failed':
      return (
        <p className="answer answer-quiet" data-testid="answer">
          Could not draft an answer{a.reason ? `: ${a.reason}` : '.'}
        </p>
      );
    case 'skipped':
      return (
        <p className="answer answer-quiet" data-testid="answer">
          Answer skipped.
        </p>
      );
  }
}

function AnswerEditor({
  alert,
  compact,
  sources,
  task,
  onApprove,
  onSkip,
}: {
  alert: Alert;
  compact: boolean;
  sources: ReactNode;
  task: { pending: boolean; error: string | null };
  onApprove: (text?: string) => void;
  onSkip: () => void;
}) {
  const original = alert.answer?.text ?? '';
  const [text, setText] = useState(original);
  const [err, setErr] = useState<string | null>(null);
  const id = `ans-${alert.id}`;
  return (
    <div className="answer" data-testid="answer">
      <label className="answer-label" htmlFor={id}>
        Suggested answer for the meeting chat
      </label>
      <textarea
        id={id}
        rows={compact ? 3 : 4}
        maxLength={LIMITS.answerTextMax}
        value={text}
        aria-describedby={`${id}-count`}
        onChange={(e) => {
          setText(e.target.value);
          setErr(null);
        }}
      />
      <p className="answer-meta" id={`${id}-count`}>
        <span>
          {text.length}/{LIMITS.answerTextMax}
        </span>
        <span>Drafted from your materials — check it before posting. Nothing is posted until you press Post to chat.</span>
      </p>
      {sources}
      <div className="answer-actions">
        <Button
          tone="primary"
          busy={task.pending}
          onClick={() => {
            const t = text.trim();
            if (!t) {
              setErr('Write an answer or press Skip.');
              return;
            }
            // Send text only when the teacher changed it; otherwise the server posts its own draft.
            onApprove(t === original.trim() ? undefined : t);
          }}
        >
          Post to chat
        </Button>
        <Button tone="quiet" onClick={onSkip} disabled={task.pending}>
          Skip
        </Button>
      </div>
      <ErrorNote error={err ?? task.error} />
    </div>
  );
}

export function AlertCard({ alert, focused }: { alert: Alert; focused: boolean }) {
  const hub = useHub();
  const now = useLocalNow(5000);
  const task = useTask((f: () => Promise<unknown>) => f());
  const [done, setDone] = useState<string | null>(null);
  const act = (kind: 'ack' | 'save' | 'dismiss') =>
    void task
      .run(() =>
        kind === 'save'
          ? hub.act({ type: 'save_question', alertId: alert.id, text: null })
          : hub.act({ type: kind === 'ack' ? 'ack_alert' : 'dismiss_alert', alertId: alert.id }),
      )
      .then((r) => {
        if (r) setDone(kind === 'ack' ? 'Acknowledged' : kind === 'save' ? 'Saved to questions' : 'Dismissed');
      });
  return (
    <article className={`alert alert-${alert.category} ${focused ? 'is-focus' : ''}`} aria-labelledby={`al-${alert.id}`} data-testid="alert-card">
      <header className="alert-head">
        <p className="alert-kind">
          <span className="alert-category">{CATEGORY_NAME[alert.category]}</span>
          <span className="alert-count">{peopleText(alert)}</span>
          {alert.recurrence > 0 ? <span className="badge">Came back ×{alert.recurrence}</span> : null}
        </p>
        <h3 id={`al-${alert.id}`} className="alert-title">
          {alert.title}
        </h3>
        {alert.body ? <p className="alert-body">{alert.body}</p> : null}
        <p className="alert-meta">
          Grouped by <strong>{classifiedByLabel(alert.classifiedBy)}</strong> · first seen {timeAgo(alert.firstObservedAt, now)}
          {alert.recoveredAuthorCount > 0 ? ` · ${alert.recoveredAuthorCount} now say it works` : ''}
          {alert.identityNote ? ` · ${alert.identityNote}` : ''}
        </p>
      </header>
      <details open={focused}>
        <summary>Messages ({alert.evidence.length})</summary>
        <EvidenceList evidence={alert.evidence} />
      </details>
      <AnswerPanel alert={alert} />
      {alert.status === 'open' ? (
        <div className="alert-actions">
          <Button tone="primary" onClick={() => act('ack')} disabled={task.pending}>
            Acknowledge
          </Button>
          {alert.category !== 'session_problem' ? (
            <Button onClick={() => act('save')} disabled={task.pending}>
              Save question
            </Button>
          ) : null}
          <Button tone="quiet" onClick={() => act('dismiss')} disabled={task.pending}>
            Dismiss
          </Button>
        </div>
      ) : (
        <p className="muted">{done ?? `Status: ${alert.status}`}</p>
      )}
      <ErrorNote error={task.error} />
    </article>
  );
}

export function AlertsPanel({ snapshot }: { snapshot: Snapshot }) {
  const open = snapshot.alerts.filter((a) => a.status === 'open');
  const focus = focusedAlert(snapshot);
  const others = open.filter((a) => a.id !== focus?.id && a.category !== 'question');
  // Ordinary single questions are phone/desktop-only (unless opted in for glasses).
  const chatQuestions = open.filter((a) => a.id !== focus?.id && a.category === 'question');
  // Announce only genuinely new focus alerts to screen readers.
  const [announce, setAnnounce] = useState('');
  const seen = useRef(new Set<string>());
  useEffect(() => {
    if (!focus) return;
    const key = `${focus.id}#${focus.recurrence}`;
    if (seen.current.has(key)) return;
    seen.current.add(key);
    setAnnounce(`New alert: ${CATEGORY_NAME[focus.category]}, ${focus.title}, ${peopleText(focus)}`);
  }, [focus]);
  return (
    <section className="alerts" aria-label="Alerts">
      <div className="sr-only" aria-live="assertive" role="status">
        {announce}
      </div>
      {focus ? <AlertCard alert={focus} focused /> : <QuietState snapshot={snapshot} />}
      {others.length ? (
        <div className="other-alerts">
          <h3 className="subhead">Also open ({others.length})</h3>
          {others.map((a) => (
            <AlertCard key={a.id} alert={a} focused={false} />
          ))}
        </div>
      ) : null}
      {chatQuestions.length ? <ChatQuestions alerts={chatQuestions} /> : null}
    </section>
  );
}

function ChatQuestionItem({ alert }: { alert: Alert }) {
  const hub = useHub();
  const task = useTask((f: () => Promise<unknown>) => f());
  const q = alert.evidence[alert.evidence.length - 1];
  return (
    <li className="chat-q" data-testid="chat-question">
      <div>
        <p className="chat-q-text">{q?.text ?? alert.title}</p>
        <p className="muted">
          {q?.authorName ?? 'Unknown'}
          {q ? ` · ${clockTime(q.observedAt)}` : ''}
        </p>
      </div>
      <div className="chat-q-actions">
        <Button onClick={() => void task.run(() => hub.act({ type: 'save_question', alertId: alert.id, text: null }))} disabled={task.pending}>
          Save
        </Button>
        <Button tone="quiet" onClick={() => void task.run(() => hub.act({ type: 'dismiss_alert', alertId: alert.id }))} disabled={task.pending}>
          Dismiss
        </Button>
      </div>
      <ErrorNote error={task.error} />
      <div className="chat-q-answer">
        <AnswerPanel alert={alert} compact />
      </div>
    </li>
  );
}

function ChatQuestions({ alerts }: { alerts: Alert[] }) {
  return (
    <section className="chat-questions" aria-labelledby="cq-title">
      <h3 className="subhead" id="cq-title">
        Questions from chat ({alerts.length})
      </h3>
      <p className="hint">Single questions stay here, off the glasses. Save the ones to answer later.</p>
      <ul>
        {alerts.map((a) => (
          <ChatQuestionItem key={a.id} alert={a} />
        ))}
      </ul>
    </section>
  );
}

/** "Quiet" is only claimed when we are actually hearing both the server and the chat. */
function QuietState({ snapshot }: { snapshot: Snapshot }) {
  const { live } = useHubState();
  const capture = captureStatus(snapshot);
  if (live !== 'open') {
    return (
      <Empty title="No live updates">
        <p>The connection to the server is down, so new alerts cannot arrive. This is not the same as a quiet chat.</p>
      </Empty>
    );
  }
  if (capture.level !== 'ok') {
    return (
      <Empty title={`No alerts — chat capture: ${capture.text.toLowerCase()}`}>
        <p>{capture.detail}</p>
      </Empty>
    );
  }
  return (
    <Empty title="Chat is quiet">
      <p>No complaints, blockers or repeated questions right now. New alerts appear here and on the glasses.</p>
    </Empty>
  );
}

export function MilestoneToast({ snapshot, serverNow }: { snapshot: Snapshot; serverNow: number }) {
  const m = snapshot.milestone;
  if (!m || serverNow - m.at > 20_000) return null;
  return (
    <p className="milestone" role="status">
      {m.message}
    </p>
  );
}
