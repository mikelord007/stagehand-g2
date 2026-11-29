import { useState } from 'react';
import type { Snapshot } from '@stagehand/shared';
import { ConfirmButton, ErrorNote, useTask } from '../components/ui';
import { useHub, useHubState } from '../store/context';

/** What is stored, and (owner only) deleting it. A section of Settings. */
export function DataSection({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const { config } = useHubState();
  const isOwner = config.role === 'owner';
  const [done, setDone] = useState<string | null>(null);
  const delMessages = useTask(async () => {
    await hub.api.deleteMessages(snapshot.session.id);
    setDone('Chat messages for this run were deleted.');
    await hub.refresh();
  });
  const delWorkshop = useTask(async () => {
    await hub.api.deleteWorkshop(snapshot.workshop.id);
    hub.updateConfig({ workshopId: null, workshopTitle: null, onboarded: false });
  });
  return (
    <section className="set-section" aria-labelledby="dt-title">
      <div className="set-intro">
        <h2 id="dt-title">Data</h2>
        <p className="hint">Kept on your Stagehand server until you delete it.</p>
      </div>
      <div className="set-body">
        <p>
          Stagehand stores public chat messages (display name, text, time) and the alerts and saved questions made from them. Private messages are never
          captured. Each run keeps at most its latest 5,000 messages.
        </p>
        <p className="muted" data-testid="message-count">
          This run holds {snapshot.messageCount} chat messages.
        </p>
        {isOwner ? (
          <ul className="danger-list">
            <li>
              <div>
                <p className="danger-title">Delete this run's chat</p>
                <p className="hint">Removes the messages and the message evidence on alerts. The timer and saved question text stay.</p>
              </div>
              <ConfirmButton confirmLabel="Delete all chat messages" onConfirm={() => void delMessages.run()} busy={delMessages.pending}>
                Delete chat messages
              </ConfirmButton>
            </li>
            <li>
              <div>
                <p className="danger-title">Delete workshop</p>
                <p className="hint">
                  Permanently deletes “{snapshot.workshop.title}” with all its runs, messages, alerts and questions. Paired devices stay paired.
                </p>
              </div>
              <ConfirmButton confirmLabel="Delete workshop permanently" onConfirm={() => void delWorkshop.run()} busy={delWorkshop.pending}>
                Delete workshop
              </ConfirmButton>
            </li>
          </ul>
        ) : (
          <p className="muted">Deleting data needs the owner dashboard on the computer.</p>
        )}
        <ErrorNote error={delMessages.error ?? delWorkshop.error} />
        {done ? <p role="status">{done}</p> : null}
      </div>
    </section>
  );
}
