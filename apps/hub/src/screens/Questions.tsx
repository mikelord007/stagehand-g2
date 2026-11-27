import { useState } from 'react';
import type { SavedQuestion, SavedQuestionStatus, Snapshot } from '@stagehand/shared';
import { EvidenceList } from '../components/Alerts';
import { Button, Empty, ErrorNote, timeAgo, useTask } from '../components/ui';
import { useHub, useHubState } from '../store/context';

const FILTERS: { id: SavedQuestionStatus; label: string }[] = [
  { id: 'open', label: 'Open' },
  { id: 'deferred', label: 'Deferred' },
  { id: 'answered', label: 'Answered' },
];

export function downloadText(filename: string, text: string, type = 'text/markdown'): void {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function QuestionItem({ q }: { q: SavedQuestion }) {
  const hub = useHub();
  const task = useTask((status: SavedQuestionStatus) => hub.act({ type: 'question_status', questionId: q.id, status }));
  const askers = new Set(q.evidence.map((e) => e.authorName)).size;
  return (
    <li className="question" data-testid="question">
      <p className="question-text">{q.text}</p>
      <p className="question-meta">
        {askers ? `Asked by ${askers} ${askers === 1 ? 'person' : 'people'} · ` : ''}saved {timeAgo(q.createdAt)}
      </p>
      {q.evidence.length ? (
        <details>
          <summary>Original messages ({q.evidence.length})</summary>
          <EvidenceList evidence={q.evidence} />
        </details>
      ) : null}
      <div className="question-actions">
        {q.status !== 'answered' ? (
          <Button tone="primary" onClick={() => void task.run('answered')} disabled={task.pending}>
            Mark answered
          </Button>
        ) : null}
        {q.status === 'open' ? (
          <Button onClick={() => void task.run('deferred')} disabled={task.pending}>
            Defer
          </Button>
        ) : null}
        {q.status !== 'open' ? (
          <Button onClick={() => void task.run('open')} disabled={task.pending}>
            Reopen
          </Button>
        ) : null}
      </div>
      <ErrorNote error={task.error} />
    </li>
  );
}

export function QuestionsScreen({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const { config } = useHubState();
  const [filter, setFilter] = useState<SavedQuestionStatus>('open');
  const exportTask = useTask(async () => {
    const r = await hub.api.exportSession(snapshot.session.id);
    const safe = (config.workshopTitle ?? snapshot.workshop.title).replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    downloadText(`${safe || 'workshop'}-unresolved-questions.md`, r.markdown);
    return r.unresolvedQuestions.length;
  });
  const list = snapshot.savedQuestions.filter((q) => q.status === filter);
  const counts = Object.fromEntries(FILTERS.map((f) => [f.id, snapshot.savedQuestions.filter((q) => q.status === f.id).length]));
  return (
    <section className="screen" aria-labelledby="q-title">
      <div className="screen-head">
        <h1 id="q-title">Saved questions</h1>
        <Button onClick={() => void exportTask.run()} busy={exportTask.pending}>
          Export unresolved
        </Button>
      </div>
      <p className="hint">Questions are never marked answered automatically. Export downloads open and deferred questions as Markdown.</p>
      <ErrorNote error={exportTask.error} />
      <div className="tabs" role="tablist" aria-label="Filter questions">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            role="tab"
            aria-selected={filter === f.id}
            className={`tab ${filter === f.id ? 'is-active' : ''}`}
            onClick={() => setFilter(f.id)}
          >
            {f.label} <span className="count">{counts[f.id]}</span>
          </button>
        ))}
      </div>
      {list.length === 0 ? (
        <Empty title={filter === 'open' ? 'No open questions' : `No ${filter} questions`}>
          {filter === 'open' ? <p>Use “Save question” on an alert, here or on the glasses, to keep it for later.</p> : null}
        </Empty>
      ) : (
        <ul className="questions">
          {list.map((q) => (
            <QuestionItem key={q.id} q={q} />
          ))}
        </ul>
      )}
    </section>
  );
}
