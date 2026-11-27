import { useEffect, useRef, useState } from 'react';
import type { Alert, EvidenceMessage, Snapshot } from '@stagehand/shared';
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
            {e.isReplay ? <span className="badge badge-replay">REPLAY</span> : null}
            {e.isRecovery ? <span className="badge badge-recovery">Says it works now</span> : null}
          </p>
          {/* Chat text is untrusted: rendered as plain text only. */}
          <p className="evidence-text">{e.text}</p>
        </li>
      ))}
    </ol>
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
          {alert.isReplay ? <span className="badge badge-replay">REPLAY</span> : null}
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
          {alert.isReplay ? ' · ' : ''}
          {alert.isReplay ? <span className="badge badge-replay">REPLAY</span> : null}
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
