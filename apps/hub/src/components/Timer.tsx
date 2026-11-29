import { useId, useState } from 'react';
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
  const extMin = Math.round(snapshot.session.timer.workshopExtensionSec / 60);
  return (
    <section className="clock" aria-label="Workshop timer" data-status={t.status}>
      {/* Two figures side by side; the block turns to the accent colour while the workshop is running. */}
      <div className="clock-stats">
        <div className="stat">
          <p className="clock-state">
            <span className={`state state-${t.status}`}>{STATUS_WORD[t.status]}</span>
          </p>
          <p className={`clock-digits ${t.workshopOvertime ? 'is-over' : ''}`} aria-live="off">
            {t.workshopOvertime ? formatDuration(total) : formatDuration(Math.max(0, total))}
          </p>
          <p className="clock-sub">
            {t.status === 'ready' ? 'planned workshop length' : t.workshopOvertime ? 'over the workshop end time' : 'left in the workshop'}
            {extMin > 0 ? `, includes +${extMin} min extension` : ''}
          </p>
        </div>
        {sec ? (
          <div className="stat">
            <p className="section-index">
              Section {sec.index + 1} of {t.sectionCount}
            </p>
            <p className={`section-remaining ${sec.overtime ? 'is-over' : ''}`}>
              {sec.overtime ? `Over by ${formatDuration(-sec.remainingMs).replace('+', '')}` : `${formatDuration(sec.remainingMs)} left`}
            </p>
            {sec.extensionSec > 0 ? <p className="clock-sub">extended +{Math.round(sec.extensionSec / 60)} min</p> : null}
          </div>
        ) : null}
      </div>
      {sec ? (
        <div className="clock-section">
          <h2 className="section-title">{sec.title}</h2>
          {sec.cue ? (
            <p className="cue">
              <span className="cue-label">Cue</span>
              {sec.cue}
            </p>
          ) : null}
          <p className="next">{t.nextSectionTitle ? `Next: ${t.nextSectionTitle}` : 'Last section'}</p>
          <RunningOrder snapshot={snapshot} now={now} />
        </div>
      ) : (
        <div className="clock-section">
          <p className="muted">No agenda sections yet. Add some in Plan.</p>
        </div>
      )}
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
            <li key={s.id} className={`order-seg seg-${state}`} title={s.title} style={{ width: `${w}%` }} aria-current={state === 'current' ? 'step' : undefined}>
              <span className="sr-only">
                {s.title}, {Math.round(s.plannedSec / 60)} min{state === 'current' ? ', current' : state === 'done' ? ', done' : ''}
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
  const [more, setMore] = useState(false);
  const menuId = useId();
  const ended = t.status === 'ended';
  const idx = t.section?.index ?? 0;
  return (
    <section className="controls" aria-label="Session controls">
      <div className="control-row">
        {t.status === 'ready' ? (
          <Button tone="primary" className="cta" onClick={() => act({ type: 'start' })} busy={task.pending}>
            Start workshop
          </Button>
        ) : null}
        {t.status === 'running' ? (
          <Button onClick={() => act({ type: 'pause' })}>
            Pause
          </Button>
        ) : null}
        {t.status === 'paused' ? (
          <Button tone="primary" className="cta" onClick={() => act({ type: 'resume' })}>
            Resume
          </Button>
        ) : null}
        {ended ? (
          <Button tone="primary" className="cta" onClick={() => void task.run(() => hub.newSession())}>
            Start a new run
          </Button>
        ) : null}
        {!ended ? (
          <>
            <Button onClick={() => act({ type: 'next_section' })} disabled={idx >= t.sectionCount - 1}>
              Next section
            </Button>
            <Button tone="quiet" className="more-toggle" aria-expanded={more} aria-controls={menuId} onClick={() => setMore(!more)}>
              More
            </Button>
          </>
        ) : null}
      </div>
      {more && !ended ? (
        <div
          className="more-menu"
          id={menuId}
          role="group"
          aria-label="More session controls"
          onKeyDown={(e) => {
            if (e.key === 'Escape') setMore(false);
          }}
        >
          <div className="more-row" role="group" aria-label="Add time to this section">
            <span className="more-label">This section</span>
            <Button onClick={() => act({ type: 'extend_section', seconds: 60 })} disabled={!t.section}>
              +1 min
            </Button>
            <Button onClick={() => act({ type: 'extend_section', seconds: 300 })} disabled={!t.section}>
              +5 min
            </Button>
          </div>
          <div className="more-row" role="group" aria-label="Add time to the workshop">
            <span className="more-label">Whole workshop</span>
            <Button onClick={() => act({ type: 'extend_workshop', seconds: 300 })}>+5 min</Button>
            <Button onClick={() => act({ type: 'extend_workshop', seconds: 600 })}>+10 min</Button>
          </div>
          <p className="hint">Adding time to a section does not move the workshop end.</p>
          <div className="more-row more-row-end">
            <Button
              tone="quiet"
              onClick={() => {
                act({ type: 'prev_section' });
                setMore(false);
              }}
              disabled={idx <= 0}
            >
              Previous section
            </Button>
            {t.status === 'running' || t.status === 'paused' ? (
              <ConfirmButton confirmLabel="End workshop now" description="This run ends on every device. You can start a new run afterwards." onConfirm={() => act({ type: 'end' })}>
                End workshop
              </ConfirmButton>
            ) : null}
          </div>
        </div>
      ) : null}
      <ErrorNote error={task.error} />
    </section>
  );
}
