import { useState } from 'react';
import { randomId, ReplayScenarioId, type Snapshot, type WorkshopInput } from '@stagehand/shared';
import { Button, ConfirmButton, ErrorNote, useTask } from '../components/ui';
import { useHub, useHubState } from '../store/context';

export function DataScreen({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const { config } = useHubState();
  const isOwner = config.role === 'owner';
  const [done, setDone] = useState<string | null>(null);
  const delMessages = useTask(async () => {
    await hub.api.deleteMessages(snapshot.session.id);
    setDone('Chat messages for this session were deleted.');
    await hub.refresh();
  });
  const delWorkshop = useTask(async () => {
    await hub.api.deleteWorkshop(snapshot.workshop.id);
    hub.updateConfig({ workshopId: null, workshopTitle: null, onboarded: false });
  });
  return (
    <section className="screen" aria-labelledby="dt-title">
      <div className="screen-head">
        <h1 id="dt-title">Data</h1>
      </div>
      <section className="panel">
        <h2 className="panel-title">What is stored</h2>
        <p>
          Stagehand stores captured public chat messages (author display name, text, time) for this session on your Stagehand server, plus alerts and saved
          questions derived from them. Private or direct messages are never captured. Messages are kept until you delete them here or delete the workshop; each
          session keeps at most the most recent 5,000 messages.
        </p>
        <p className="muted">This session currently holds {snapshot.messageCount} chat messages.</p>
      </section>
      {isOwner ? (
        <>
          <section className="panel">
            <h2 className="panel-title">Delete this session's chat</h2>
            <p>Removes every captured chat message and the message evidence attached to alerts for this session. Timer and saved question text stay.</p>
            <ConfirmButton confirmLabel="Delete all chat messages" onConfirm={() => void delMessages.run()} busy={delMessages.pending}>
              Delete chat messages…
            </ConfirmButton>
            <ErrorNote error={delMessages.error} />
            {done ? <p role="status">{done}</p> : null}
          </section>
          <section className="panel panel-danger">
            <h2 className="panel-title">Delete workshop</h2>
            <p>
              Permanently deletes “{snapshot.workshop.title}” with all its sessions, messages, alerts, questions and paired devices. Paired devices stop
              working immediately.
            </p>
            <ConfirmButton confirmLabel="Delete workshop permanently" onConfirm={() => void delWorkshop.run()} busy={delWorkshop.pending}>
              Delete workshop…
            </ConfirmButton>
            <ErrorNote error={delWorkshop.error} />
          </section>
        </>
      ) : (
        <p className="note">Deleting data requires the owner dashboard on the computer.</p>
      )}
    </section>
  );
}

const SCENARIOS: Record<ReplayScenarioId, { name: string; what: string }> = {
  audio_complaints: { name: 'Audio complaints', what: 'Several people say they cannot hear you.' },
  deployment_blocker: { name: 'Deployment blocker', what: 'Students hit the same deploy error.' },
  recurring_question: { name: 'Recurring question', what: 'The same question is asked by different people.' },
  ordinary_chatter: { name: 'Ordinary chatter', what: 'Friendly chat that should NOT alert.' },
  recovery: { name: 'Recovery', what: 'A problem, then people say it works again.' },
  duplicate_messages: { name: 'Duplicate messages', what: 'The same messages delivered twice (dedupe check).' },
  ai_outage: { name: 'AI outage', what: 'Classification falls back to deterministic rules.' },
  disconnection: { name: 'Disconnection', what: 'Drops every live connection (phone, glasses, dashboard), then a screen-share problem arrives; clients must reconnect and recover it.' },
  full_demo: { name: 'Full demo', what: 'Audio complaints, then a shared deploy blocker, then a recurring question (about 1 minute).' },
};

export function accelerateDemoInput(): WorkshopInput {
  return {
    title: 'Stagehand demo (accelerated)',
    totalDurationSec: 6 * 60,
    sections: [
      { id: randomId('sec'), title: 'Intro & setup', plannedSec: 120, cue: 'Ask everyone to say hi in chat' },
      { id: randomId('sec'), title: 'Live coding', plannedSec: 120, cue: 'Share your editor, zoom in' },
      { id: randomId('sec'), title: 'Q&A', plannedSec: 120, cue: 'Open saved questions' },
    ],
  };
}

export function DemoScreen({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const { config } = useHubState();
  const [speed, setSpeed] = useState(4);
  const [last, setLast] = useState<string | null>(null);
  const replay = useTask(async (scenario: ReplayScenarioId) => {
    const r = await hub.api.replay(snapshot.session.id, scenario, speed);
    setLast(`Replaying “${SCENARIOS[scenario].name}” — ${r.messageCount} scripted messages at ${speed}× speed.`);
  });
  const demo = useTask(async () => {
    // `isDemo` is an optional extra accepted by POST /api/workshops (marks the run as a demo).
    const summary = await hub.api.createWorkshop({ ...accelerateDemoInput(), isDemo: true } as WorkshopInput);
    hub.updateConfig({ workshopId: summary.workshop.id, workshopTitle: summary.workshop.title, onboarded: true });
    hub.notify('ok', 'Demo workshop created: 6 minutes, three 2-minute sections.');
  });
  return (
    <section className="screen" aria-labelledby="dm-title">
      <div className="screen-head">
        <h1 id="dm-title">Demo &amp; replay</h1>
      </div>
      <p className="replay-banner" role="note">
        REPLAY / DEMO — uses scripted chat, not a live meeting. Replayed messages are stored and shown with a REPLAY badge.
      </p>
      <section className="panel">
        <h2 className="panel-title">Replay a scenario into this session</h2>
        <p className="hint">Scripted messages go through the real pipeline: ingestion, rules/AI grouping, alerts, glasses.</p>
        <label className="inline-field">
          Speed
          <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
            {[1, 2, 4, 8, 16].map((s) => (
              <option key={s} value={s}>
                {s}× {s === 1 ? '(real time)' : ''}
              </option>
            ))}
          </select>
        </label>
        <ul className="scenarios">
          {ReplayScenarioId.options.map((id) => (
            <li key={id}>
              <Button onClick={() => void replay.run(id)} disabled={replay.pending || snapshot.session.status === 'ended'}>
                {SCENARIOS[id].name}
              </Button>
              <span className="muted">{SCENARIOS[id].what}</span>
            </li>
          ))}
        </ul>
        {snapshot.session.status === 'ended' ? <p className="note">This session has ended. Start a new run from Live to replay.</p> : null}
        <ErrorNote error={replay.error} />
        {last ? <p role="status">{last}</p> : null}
      </section>
      <section className="panel">
        <h2 className="panel-title">New demo run (accelerated agenda)</h2>
        <p>Creates a separate 6-minute workshop with three 2-minute sections so section warnings and overtime appear within minutes.</p>
        {config.role === 'owner' ? (
          <Button tone="primary" onClick={() => void demo.run()} busy={demo.pending}>
            Create demo workshop
          </Button>
        ) : (
          <p className="note">Only the owner dashboard can create workshops. Paired devices are tied to one workshop.</p>
        )}
        <ErrorNote error={demo.error} />
      </section>
    </section>
  );
}
