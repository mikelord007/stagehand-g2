import { computeTimer, formatDuration, type Snapshot } from '@stagehand/shared';
import { useHub, useServerNow } from '../store/context';
import type { ActionInput } from '../store/hub';
import { Button, ConfirmButton, ErrorNote, useTask } from './ui';

const STATUS_WORD = { ready: 'Ready to start', running: 'Running', paused: 'Paused', ended: 'Ended' } as const;

export function Countdown({ snapshot }: { snapshot: Snapshot }) {
  const now = useServerNow();
  const t = computeTimer(snapshot.session.timer, snapshot.workshop.sections, snapshot.workshop.totalDurationSec, now);
  const total = t.status === 'ready' ? t.deadlineMs : t.totalRemainingMs;
  const sec = t.section;
  return (
    <section className="clock" aria-label="Workshop timer" data-status={t.status}>
      <div className="clock-main">
        <p className="clock-caption">
          <span className={`pill pill-${t.status}`}>{STATUS_WORD[t.status]}</span>
          {snapshot.session.isDemo ? <span className="pill pill-demo">Demo run</span> : null}
        </p>
        <p className={`clock-digits ${t.workshopOvertime ? 'is-over' : ''}`} aria-live="off">
          {t.workshopOvertime ? formatDuration(total) : formatDuration(Math.max(0, total))}
        </p>
        <p className="clock-sub">
          {t.status === 'ready'
            ? 'planned workshop length'
            : t.workshopOvertime
              ? 'over the workshop end time'
              : 'left in the workshop'}
          {snapshot.session.timer.workshopExtensionSec > 0
            ? ` · includes +${Math.round(snapshot.session.timer.workshopExtensionSec / 60)} min extension`
            : ''}
        </p>
      </div>
      {sec ? (
        <div className="clock-section">
          <p className="section-index">
            Section {sec.index + 1} of {t.sectionCount}
          </p>
          <h2 className="section-title">{sec.title}</h2>
          <p className={`section-remaining ${sec.overtime ? 'is-over' : ''}`}>
            {sec.overtime ? `Over by ${formatDuration(-sec.remainingMs).replace('+', '')}` : `${formatDuration(sec.remainingMs)} left`}
            {sec.extensionSec > 0 ? <span className="muted"> (extended +{Math.round(sec.extensionSec / 60)} min)</span> : null}
          </p>
          {sec.cue ? <p className="cue">{sec.cue}</p> : null}
          {t.nextSectionTitle ? <p className="next">Next: {t.nextSectionTitle}</p> : <p className="next">Last section</p>}
        </div>
      ) : (
        <div className="clock-section">
          <p className="muted">This workshop has no agenda sections. Add some in Agenda.</p>
        </div>
      )}
      <RunningOrder snapshot={snapshot} now={now} />
    </section>
  );
}

/** The agenda as a proportional strip with a playhead. */
export function RunningOrder({ snapshot, now }: { snapshot: Snapshot; now: number }) {
  const { sections, totalDurationSec } = snapshot.workshop;
  const timer = snapshot.session.timer;
  const t = computeTimer(timer, sections, totalDurationSec, now);
  if (sections.length === 0) return null;
  const planned = sections.reduce((a, s) => a + s.plannedSec + (timer.sectionExtensionsSec[s.id] ?? 0), 0);
  const span = Math.max(planned, totalDurationSec + timer.workshopExtensionSec, 1);
  const playhead = Math.min(100, (t.activeElapsedMs / 1000 / span) * 100);
  return (
    <div className="order" aria-label="Agenda running order">
      <ol className="order-strip">
        {sections.map((s, i) => {
          const w = ((s.plannedSec + (timer.sectionExtensionsSec[s.id] ?? 0)) / span) * 100;
          const state = i < t.section!.index ? 'done' : i === t.section!.index ? 'current' : 'todo';
          return (
            <li key={s.id} className={`order-seg seg-${state}`} style={{ width: `${w}%` }} aria-current={state === 'current' ? 'step' : undefined}>
              <span className="order-label">{s.title}</span>
              <span className="sr-only">
                {' '}
                {Math.round(s.plannedSec / 60)} min{state === 'current' ? ', current' : state === 'done' ? ', done' : ''}
              </span>
            </li>
          );
        })}
      </ol>
      {t.status !== 'ready' ? <span className="order-playhead" style={{ left: `${playhead}%` }} aria-hidden="true" /> : null}
    </div>
  );
}

export function SessionControls({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const now = useServerNow();
  const t = computeTimer(snapshot.session.timer, snapshot.workshop.sections, snapshot.workshop.totalDurationSec, now);
  const task = useTask((f: () => Promise<unknown>) => f());
  const act = (a: ActionInput) => void task.run(() => hub.act(a));
  const ended = t.status === 'ended';
  const idx = t.section?.index ?? 0;
  return (
    <section className="controls" aria-label="Session controls">
      <div className="control-row">
        {t.status === 'ready' ? (
          <Button tone="primary" onClick={() => act({ type: 'start' })} busy={task.pending}>
            Start workshop
          </Button>
        ) : null}
        {t.status === 'running' ? <Button onClick={() => act({ type: 'pause' })}>Pause</Button> : null}
        {t.status === 'paused' ? (
          <Button tone="primary" onClick={() => act({ type: 'resume' })}>
            Resume
          </Button>
        ) : null}
        {t.status === 'running' || t.status === 'paused' ? (
          <ConfirmButton confirmLabel="End workshop now" onConfirm={() => act({ type: 'end' })}>
            End…
          </ConfirmButton>
        ) : null}
        {ended ? (
          <Button tone="primary" onClick={() => void task.run(() => hub.newSession())}>
            Start a new run
          </Button>
        ) : null}
      </div>
      {!ended ? (
        <>
          <div className="control-group" role="group" aria-label="Section">
            <span className="group-label">Section</span>
            <Button onClick={() => act({ type: 'prev_section' })} disabled={idx <= 0}>
              Previous
            </Button>
            <Button onClick={() => act({ type: 'next_section' })} disabled={idx >= t.sectionCount - 1}>
              Next
            </Button>
          </div>
          <div className="control-group" role="group" aria-label="Extend this section only">
            <span className="group-label">Extend section</span>
            <Button onClick={() => act({ type: 'extend_section', seconds: 60 })} disabled={!t.section}>
              +1 min
            </Button>
            <Button onClick={() => act({ type: 'extend_section', seconds: 300 })} disabled={!t.section}>
              +5 min
            </Button>
          </div>
          <div className="control-group" role="group" aria-label="Extend the whole workshop">
            <span className="group-label">Extend workshop</span>
            <Button onClick={() => act({ type: 'extend_workshop', seconds: 300 })}>+5 min</Button>
            <Button onClick={() => act({ type: 'extend_workshop', seconds: 600 })}>+10 min</Button>
          </div>
          <p className="hint">Extending a section moves its own deadline only; the workshop end time changes only with “Extend workshop”.</p>
        </>
      ) : null}
      <ErrorNote error={task.error} />
    </section>
  );
}
