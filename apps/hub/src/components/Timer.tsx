import { useId, useState } from 'react';
import { computeTimer, formatDuration, type Snapshot } from '@stagehand/shared';
import { useHub, useServerNow } from '../store/context';
import type { ActionInput } from '../store/hub';
import { Button, ConfirmButton, ErrorNote, useTask } from './ui';

const STATUS_WORD = { ready: 'Ready to start', running: 'Running', paused: 'Paused', ended: 'Ended' } as const;

/** The workshop clock: its state and the time left (or over). */
export function Countdown({ snapshot }: { snapshot: Snapshot }) {
  const now = useServerNow();
  // The workshop is timed as a whole, so the timer is computed without parts.
  const t = computeTimer(snapshot.session.timer, [], snapshot.workshop.totalDurationSec, now);
  const total = t.status === 'ready' ? t.deadlineMs : t.totalRemainingMs;
  const extMin = Math.round(snapshot.session.timer.workshopExtensionSec / 60);
  return (
    <section className="clock" aria-label="Workshop timer" data-status={t.status}>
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
    </section>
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
