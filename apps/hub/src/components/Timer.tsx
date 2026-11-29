import { useId, useState } from 'react';
import { computeTimer, formatDuration, type Snapshot } from '@stagehand/shared';
import { useHub, useServerNow } from '../store/context';
import type { ActionInput } from '../store/hub';
import { Button, ConfirmButton, ErrorNote, Icon, useTask } from './ui';

const STATUS_WORD = { ready: 'Ready to start', running: 'Running', paused: 'Paused', ended: 'Ended' } as const;

/** The workshop clock: its state and the time left (or over); under it, where the agenda is. */
export function Countdown({ snapshot }: { snapshot: Snapshot }) {
  const now = useServerNow();
  // The workshop is timed as a whole, so the timer is computed without parts.
  const t = computeTimer(snapshot.session.timer, [], snapshot.workshop.totalDurationSec, now);
  const total = t.status === 'ready' ? t.deadlineMs : t.totalRemainingMs;
  const extMin = Math.round(snapshot.session.timer.workshopExtensionSec / 60);
  return (
    <section className="clock" aria-label="Workshop timer" data-status={t.status}>
      <div className="clock-main">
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
      <AgendaNow snapshot={snapshot} />
    </section>
  );
}

/**
 * Where the teacher is in the agenda: the current item, the one after it, and the two buttons that
 * step through it by hand. Nothing here is timed. Hidden when the workshop has no agenda.
 */
export function AgendaNow({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const task = useTask((f: () => Promise<unknown>) => f());
  const items = snapshot.workshop.sections;
  if (items.length === 0) return null;
  const index = Math.min(items.length - 1, Math.max(0, snapshot.session.timer.currentSectionIndex));
  const next = items[index + 1];
  const ended = snapshot.session.status === 'ended';
  const step = (type: 'prev_section' | 'next_section') => void task.run(() => hub.act({ type }));
  return (
    <div className="agenda-now" role="group" aria-label="Agenda">
      <div className="agenda-now-text">
        <p className="agenda-now-label">
          Now <span className="sr-only">, item {index + 1} of {items.length}</span>
        </p>
        <p className="agenda-now-title" data-testid="agenda-now">
          {items[index]!.title}
        </p>
        <p className="agenda-now-next">{next ? `Next: ${next.title}` : 'Last item'}</p>
        <ErrorNote error={task.error} />
      </div>
      <Button tone="quiet" className="btn-icon" aria-label="Previous agenda item" onClick={() => step('prev_section')} disabled={ended || task.pending || index <= 0}>
        <Icon name="back" />
      </Button>
      <Button tone="quiet" className="btn-icon" aria-label="Next agenda item" onClick={() => step('next_section')} disabled={ended || task.pending || index >= items.length - 1}>
        <Icon name="chevron-right" />
      </Button>
    </div>
  );
}

export function SessionControls({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const now = useServerNow();
  const t = computeTimer(snapshot.session.timer, [], snapshot.workshop.totalDurationSec, now);
  const task = useTask((f: () => Promise<unknown>) => f());
  const act = (a: ActionInput) => void task.run(() => hub.act(a));
  const [more, setMore] = useState(false);
  const menuId = useId();
  const ended = t.status === 'ended';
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
          <div className="more-row" role="group" aria-label="Add time to the workshop">
            <span className="more-label">Add time</span>
            <Button onClick={() => act({ type: 'extend_workshop', seconds: 300 })}>+5 min</Button>
            <Button onClick={() => act({ type: 'extend_workshop', seconds: 600 })}>+10 min</Button>
          </div>
          <div className="more-row more-row-end">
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
