import { useCallback, useEffect, useState } from 'react';
import type { ClientKind, PairedClient } from '@stagehand/shared';
import { Button, ConfirmButton, Empty, ErrorNote, timeAgo, useTask } from '../components/ui';
import { useHub, useLocalNow } from '../store/context';

export const KIND_NAME: Record<ClientKind, string> = { extension: 'Chat-capture extension', plugin: 'Even Hub phone plugin' };

const INSTRUCTIONS: Record<ClientKind, string[]> = {
  extension: [
    'Install the Stagehand extension in Chrome or Edge on the computer running the meeting.',
    'Open its popup, enter the server address and this code, then press Pair.',
    'Join the Google Meet or Zoom Web App meeting, open the chat panel and press Start in the popup.',
  ],
  plugin: [
    'On your phone, open the Even app and launch Stagehand from Even Hub.',
    'Enter this code on the pairing screen (the server address is pre-filled in the package).',
    'Keep the Even app in the foreground during the workshop for the most reliable glasses updates.',
  ],
};

export function PairingCodeCard({ kind, workshopId, autoCreate = false }: { kind: ClientKind; workshopId: string; autoCreate?: boolean }) {
  const hub = useHub();
  const now = useLocalNow(1000);
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const task = useTask(async () => {
    const r = await hub.api.createPairingCode(workshopId, kind);
    // expiresAt is server time; convert to local for the countdown.
    setCode({ code: r.code, expiresAt: r.expiresAt - hub.state.clockOffset });
    return r;
  });
  const { run } = task;
  useEffect(() => {
    if (autoCreate) void run();
  }, [autoCreate, run]);
  const left = code ? Math.max(0, code.expiresAt - now) : 0;
  const expired = code !== null && left <= 0;
  return (
    <div className="pair-card" data-testid={`pair-card-${kind}`}>
      <h3 className="subhead">{KIND_NAME[kind]}</h3>
      {code && !expired ? (
        <>
          <p className="pair-code" aria-label={`Pairing code ${code.code.split('').join(' ')}`}>
            {code.code}
          </p>
          <p className="pair-expiry" role="timer">
            Single use · expires in {Math.floor(left / 60000)}:{String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}
          </p>
        </>
      ) : (
        <p className="muted">{expired ? 'That code expired. Generate a new one.' : 'Generate a one-time code, valid for 10 minutes.'}</p>
      )}
      <ol className="steps-list">
        {INSTRUCTIONS[kind].map((s) => (
          <li key={s}>{s}</li>
        ))}
      </ol>
      <Button tone={code && !expired ? 'quiet' : 'primary'} onClick={() => void task.run()} busy={task.pending}>
        {code ? 'Generate a new code' : 'Generate pairing code'}
      </Button>
      <ErrorNote error={task.error} />
    </div>
  );
}

export function PairingScreen({ workshopId }: { workshopId: string }) {
  const hub = useHub();
  const [clients, setClients] = useState<PairedClient[] | null>(null);
  const load = useTask(async () => setClients(await hub.api.listClients(workshopId)));
  const { run: reload } = load;
  const refresh = useCallback(() => void reload(), [reload]);
  useEffect(() => refresh(), [refresh]);
  const revoke = useTask(async (id: string) => {
    await hub.api.revokeClient(id);
    await reload();
  });
  return (
    <section className="screen" aria-labelledby="pr-title">
      <div className="screen-head">
        <h1 id="pr-title">Pairing</h1>
        <Button tone="quiet" onClick={refresh} busy={load.pending}>
          Refresh list
        </Button>
      </div>
      <div className="two-up">
        <PairingCodeCard kind="extension" workshopId={workshopId} />
        <PairingCodeCard kind="plugin" workshopId={workshopId} />
      </div>
      <section className="panel" aria-labelledby="pc-title">
        <h2 className="panel-title" id="pc-title">
          Paired devices
        </h2>
        <ErrorNote error={load.error ?? revoke.error} />
        {clients === null ? (
          <p className="muted">Loading…</p>
        ) : clients.length === 0 ? (
          <Empty title="Nothing paired yet">
            <p>Generate a code above for the chat-capture extension and the phone plugin.</p>
          </Empty>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Device</th>
                <th scope="col">Kind</th>
                <th scope="col">Last seen</th>
                <th scope="col">Expires</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {clients.map((c) => (
                <tr key={c.id} className={c.revokedAt ? 'is-revoked' : undefined}>
                  <td>{c.label}</td>
                  <td>{KIND_NAME[c.kind]}</td>
                  <td>{timeAgo(c.lastSeenAt)}</td>
                  <td>{new Date(c.expiresAt).toLocaleDateString()}</td>
                  <td>
                    {c.revokedAt ? (
                      <span className="badge">Revoked {timeAgo(c.revokedAt)}</span>
                    ) : (
                      <ConfirmButton confirmLabel={`Revoke ${c.label}`} onConfirm={() => void revoke.run(c.id)}>
                        Revoke
                      </ConfirmButton>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </section>
  );
}
