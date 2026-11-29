import { useState } from 'react';
import type { Snapshot } from '@stagehand/shared';
import { ConfirmButton, ErrorNote, useTask } from '../components/ui';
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
              Permanently deletes “{snapshot.workshop.title}” with all its sessions, messages, alerts and questions. Your paired extension and phone stay
              paired and follow your next workshop.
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

