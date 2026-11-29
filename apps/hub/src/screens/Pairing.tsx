import { useCallback, useEffect, useState } from 'react';
import type { ClientKind, PairedClient } from '@stagehand/shared';
import { Button, ConfirmButton, ErrorNote, timeAgo, useTask } from '../components/ui';
import { useHub, useHubState, useLocalNow } from '../store/context';

/** What a device in the list is. (`plugin` is the server's historical name for a signed-in app.) */
export const KIND_NAME: Record<ClientKind, string> = { extension: 'Browser extension', plugin: 'Stagehand app' };

const CARD: Record<ClientKind, { title: string; idle: string; get: string; again: string; steps: string[] }> = {
  extension: {
    title: 'Pair the browser extension',
    idle: 'It reads the meeting chat on the computer that runs Google Meet or Zoom.',
    get: 'Get an extension code',
    again: 'Get a new extension code',
    steps: [
      'Install the Stagehand extension in Chrome or Edge on the computer that runs the meeting.',
      'Open its popup, enter the server address and this code, then press Pair.',
      'Join the Google Meet or Zoom Web App meeting, open the chat panel and press Start in the popup.',
    ],
  },
  plugin: {
    title: 'Add another device',
    idle: 'Sign in another phone or a computer to this account without Google.',
    get: 'Get a sign-in code',
    again: 'Get a new sign-in code',
    steps: [
      'Open Stagehand on the other phone or computer.',
      'On the sign-in screen choose “Use a code from another device” and enter this code.',
      'It signs in to this account and can do everything this device can.',
    ],
  },
};

/** Signed in, not revoked and not expired. */
export function isUsableClient(c: PairedClient, now = Date.now()): boolean {
  return !c.revokedAt && c.expiresAt > now;
}

/** One-time code for the account: an extension code, or a sign-in code for another app device. */
export function PairingCodeCard({ kind, autoCreate = false }: { kind: ClientKind; autoCreate?: boolean }) {
  const hub = useHub();
  const { config } = useHubState();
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
  const card = CARD[kind];
  return (
    <div className="pair-card" data-testid={`pair-card-${kind}`}>
      <h3 className="pair-kind">{card.title}</h3>
      {live ? (
        <div className="pair-live">
          <p className="pair-code" aria-label={`Code ${code.code.split('').join(' ')}`}>
            {code.code}
          </p>
          <p className="pair-expiry" role="timer">
            Single use, expires in {Math.floor(left / 60000)}:{String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}
          </p>
          <ol className="steps-list">
            {card.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          {kind === 'extension' ? (
            <p className="pair-server">
              Server address: <strong>{config.serverUrl}</strong>
            </p>
          ) : null}
        </div>
      ) : (
        <p className="muted">{expired ? 'That code expired.' : card.idle}</p>
      )}
      <Button tone={live ? 'quiet' : 'plain'} onClick={() => void task.run()} busy={task.pending}>
        {code ? card.again : card.get}
      </Button>
      <ErrorNote error={task.error} />
    </div>
  );
}

/**
 * One quiet line saying which workshop the account's devices follow right now.
 * With `onlyWhenElsewhere` it stays silent while that is the workshop open here.
 */
export function FollowLine({ onlyWhenElsewhere = false }: { onlyWhenElsewhere?: boolean }) {
  const st = useHubState();
  const a = st.activeWorkshop;
  if (!st.config.token || !a) return null;
  if (!a.workshopId) {
    if (onlyWhenElsewhere) return null;
    return (
      <p className="follow-line" data-testid="follow-line">
        No workshop for your devices to follow yet.
      </p>
    );
  }
  const other = a.workshopId !== st.config.workshopId;
  if (onlyWhenElsewhere && !other) return null;
  return (
    <p className={`follow-line ${other ? 'is-elsewhere' : ''}`} data-testid="follow-line">
      Your devices follow: <strong>{a.workshopTitle ?? 'Untitled workshop'}</strong>
      {other ? (a.otherIsLive ? '. It is running live, so they stay with it until that run ends or you start this one.' : ', not the workshop open here.') : null}
    </p>
  );
}

/** The account's devices: this one, other signed-in apps and the browser extension. A section of Settings. */
export function DevicesSection() {
  const hub = useHub();
  const { config } = useHubState();
  const [clients, setClients] = useState<PairedClient[] | null>(null);
  const load = useTask(async () => setClients(await hub.api.listClients()));
  const { run: reload } = load;
  const refresh = useCallback(() => {
    void reload();
    void hub.loadActiveWorkshop();
    void hub.loadMe();
  }, [reload, hub]);
  useEffect(() => refresh(), [refresh]);
  const revoke = useTask(async (id: string) => {
    await hub.api.revokeClient(id);
    await reload();
  });
  const mine = config.clientId;
  const sorted = clients ? [...clients].sort((a, b) => Number(b.id === mine) - Number(a.id === mine)) : null;
  return (
    <section className="set-section" aria-labelledby="dv-title">
      <div className="set-intro">
        <h2 id="dv-title">Devices</h2>
        <p className="hint">Every device signed in to your account follows whichever workshop you start.</p>
      </div>
      <div className="set-body set-plain">
        <FollowLine />
        <div className="two-up">
          <PairingCodeCard kind="plugin" />
          <PairingCodeCard kind="extension" />
        </div>
        <div className="list-head">
          <h3 className="subhead" id="pc-title">
            Your devices
          </h3>
          <Button tone="quiet" className="btn-sm" onClick={refresh} busy={load.pending}>
            Refresh
          </Button>
        </div>
        <ErrorNote error={load.error ?? revoke.error} />
        {sorted === null ? (
          <p className="muted">Loading…</p>
        ) : sorted.length === 0 ? (
          <p className="muted">No devices listed yet. Get a code above for the browser extension or for another phone or computer.</p>
        ) : (
          <ul className="devices" aria-labelledby="pc-title">
            {sorted.map((c) => (
              <li key={c.id} className={c.revokedAt ? 'is-revoked' : undefined} data-testid="device">
                <div className="device-main">
                  <p className="device-name">
                    {c.label}
                    {c.id === mine ? (
                      <span className="tag tag-ok" data-testid="this-device">
                        This device
                      </span>
                    ) : null}
                  </p>
                  <p className="device-meta">
                    <span>{KIND_NAME[c.kind]}</span>
                    <span>Last seen {timeAgo(c.lastSeenAt)}</span>
                    <span>Expires {new Date(c.expiresAt).toLocaleDateString()}</span>
                  </p>
                </div>
                {c.revokedAt ? (
                  <span className="tag">Revoked {timeAgo(c.revokedAt)}</span>
                ) : c.id === mine ? null : (
                  <ConfirmButton confirmLabel={`Revoke ${c.label}`} description="That device is signed out of your account." onConfirm={() => void revoke.run(c.id)}>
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
