import { useCallback, useEffect, useState } from 'react';
import type { ClientKind, PairedClient } from '@stagehand/shared';
import { Button, ConfirmButton, ErrorNote, timeAgo, useTask } from '../components/ui';
import { useHub, useHubState, useLocalNow } from '../store/context';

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

/** Paired, not revoked and not expired. */
export function isUsableClient(c: PairedClient, now = Date.now()): boolean {
  return !c.revokedAt && c.expiresAt > now;
}

/** Account-level pairing code: the device follows whichever workshop is active. */
export function PairingCodeCard({ kind, autoCreate = false }: { kind: ClientKind; autoCreate?: boolean }) {
  const hub = useHub();
  const now = useLocalNow(1000);
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const task = useTask(async () => {
    const r = await hub.api.createPairingCode(kind);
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
  const live = code !== null && !expired;
  return (
    <div className="pair-card" data-testid={`pair-card-${kind}`}>
      <h3 className="pair-kind">{KIND_NAME[kind]}</h3>
      {live ? (
        <div className="pair-live">
          <p className="pair-code" aria-label={`Pairing code ${code.code.split('').join(' ')}`}>
            {code.code}
          </p>
          <p className="pair-expiry" role="timer">
            Single use, expires in {Math.floor(left / 60000)}:{String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}
          </p>
          <ol className="steps-list">
            {INSTRUCTIONS[kind].map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        </div>
      ) : (
        <p className="muted">{expired ? 'That code expired.' : 'One-time code, valid for 10 minutes.'}</p>
      )}
      <Button tone={live ? 'quiet' : 'plain'} onClick={() => void task.run()} busy={task.pending}>
        {code ? 'Generate a new code' : 'Generate pairing code'}
      </Button>
      <ErrorNote error={task.error} />
    </div>
  );
}

/**
 * Owner: one quiet line saying which workshop the paired devices follow right now.
 * With `onlyWhenElsewhere` it stays silent while they follow the workshop open here.
 */
export function FollowLine({ onlyWhenElsewhere = false }: { onlyWhenElsewhere?: boolean }) {
  const st = useHubState();
  const a = st.activeWorkshop;
  if (st.config.role !== 'owner' || !a) return null;
  if (!a.workshopId) {
    if (onlyWhenElsewhere) return null;
    return (
      <p className="follow-line" data-testid="follow-line">
        No workshop for your extension and phone to follow yet.
      </p>
    );
  }
  const other = a.workshopId !== st.config.workshopId;
  if (onlyWhenElsewhere && !other) return null;
  return (
    <p className={`follow-line ${other ? 'is-elsewhere' : ''}`} data-testid="follow-line">
      Your extension and phone follow: <strong>{a.workshopTitle ?? 'Untitled workshop'}</strong>
      {other ? (a.otherIsLive ? '. It is running live, so they stay with it until that run ends or you start this one.' : ', not the workshop open here.') : null}
    </p>
  );
}

/** Owner: pair the extension and the phone once, see and revoke paired devices. A section of Settings. */
export function DevicesSection() {
  const hub = useHub();
  const [clients, setClients] = useState<PairedClient[] | null>(null);
  const load = useTask(async () => setClients(await hub.api.listClients()));
  const { run: reload } = load;
  const refresh = useCallback(() => {
    void reload();
    void hub.loadActiveWorkshop();
  }, [reload, hub]);
  useEffect(() => refresh(), [refresh]);
  const revoke = useTask(async (id: string) => {
    await hub.api.revokeClient(id);
    await reload();
  });
  return (
    <section className="set-section" aria-labelledby="dv-title">
      <div className="set-intro">
        <h2 id="dv-title">Devices</h2>
        <p className="hint">Pair once. Devices follow whichever workshop you start.</p>
      </div>
      <div className="set-body">
        <FollowLine />
        <div className="two-up">
          <PairingCodeCard kind="extension" />
          <PairingCodeCard kind="plugin" />
        </div>
        <div className="list-head">
          <h3 className="subhead" id="pc-title">
            Paired devices
          </h3>
          <Button tone="quiet" className="btn-sm" onClick={refresh} busy={load.pending}>
            Refresh
          </Button>
        </div>
        <ErrorNote error={load.error ?? revoke.error} />
        {clients === null ? (
          <p className="muted">Loading…</p>
        ) : clients.length === 0 ? (
          <p className="muted">Nothing paired yet. Generate a code above for the extension and for the phone.</p>
        ) : (
          <ul className="devices" aria-labelledby="pc-title">
            {clients.map((c) => (
              <li key={c.id} className={c.revokedAt ? 'is-revoked' : undefined} data-testid="device">
                <div className="device-main">
                  <p className="device-name">{c.label}</p>
                  <p className="device-meta">
                    <span>{KIND_NAME[c.kind]}</span>
                    <span>Last seen {timeAgo(c.lastSeenAt)}</span>
                    <span>Expires {new Date(c.expiresAt).toLocaleDateString()}</span>
                  </p>
                </div>
                {c.revokedAt ? (
                  <span className="tag">Revoked {timeAgo(c.revokedAt)}</span>
                ) : (
                  <ConfirmButton confirmLabel={`Revoke ${c.label}`} onConfirm={() => void revoke.run(c.id)}>
                    Revoke
                  </ConfirmButton>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
