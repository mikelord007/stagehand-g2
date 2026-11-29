import { useCallback, useEffect, useRef, useState } from 'react';
import type { CalendarCandidate, CalendarScanResponse, GoogleStatus, WorkshopProposal } from '@stagehand/shared';
import { AgendaForm, draftFromWorkshop, validateDraft, type AgendaDraft, type DraftErrors } from '../components/AgendaForm';
import { BrowserLink, Button, ConfirmButton, Empty, ErrorNote, Loading, openBlankTab, openInBrowser, timeAgo, useTask } from '../components/ui';
import { useHub, useHubState, useLocalNow } from '../store/context';

/** How often the connect flow re-checks the status while the Google tab is open. */
const CONNECT_POLL_MS = 3000;
const CONNECT_POLL_MAX_MS = 10 * 60_000;

export const CONNECT_DISCLOSURE = [
  'Stagehand asks Google for read-only access to your calendar events and to the Drive files that are linked or attached to them. It cannot change or delete anything in your Google account.',
  "Event text, those materials and linked web pages are sent to Anthropic's Claude to spot the workshops you teach, propose an agenda and later draft answers to students' questions.",
  'Nothing is created or posted anywhere without your approval: you choose which events become workshops, and every answer waits for you to press Post to chat.',
];

export function whenText(startsAt: number, endsAt: number): string {
  const d = new Date(startsAt);
  const date = d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  const t = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const mins = Math.round((endsAt - startsAt) / 60_000);
  return `${date}, ${t(startsAt)}–${t(endsAt)} (${mins} min)`;
}

const OTHER_LABEL: Partial<Record<CalendarCandidate['status'], string>> = {
  pending: 'Not analysed yet',
  not_workshop: 'Not a workshop',
  ignored: 'Ignored',
};

/** After a Google sign-in the server starts a first scan by itself; wait for its result this long. */
const FIRST_SCAN_POLL_MS = 4000;
const FIRST_SCAN_POLL_MAX = 15;

/**
 * Why Google sign-in cannot be finished from where this app runs, or null when it can.
 * Google accepts only a public HTTPS address, or localhost in a browser on the server's own computer.
 */
export function googleReachHint(status: GoogleStatus, serverUrl: string, host = typeof location !== 'undefined' ? location.hostname : ''): string | null {
  const reach = status.redirectReachable;
  if (!reach || reach === 'public_https') return null;
  const onServerComputer = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (reach === 'localhost' && onServerComputer) return null;
  let port = '8787';
  for (const u of [status.redirectUri, serverUrl]) {
    try {
      if (u && new URL(u).port) {
        port = new URL(u).port;
        break;
      }
    } catch {
      /* not a URL */
    }
  }
  const local = `http://localhost:${port}`;
  if (reach === 'localhost') {
    return `Google sign-in for this server cannot be finished from a phone: it only works in a browser on the computer that runs the server. Open ${local} there once and connect the calendar; it then shows up here too.`;
  }
  return `This server's address cannot be used for Google sign-in from a phone, because Google only accepts a public HTTPS address. Until the server has one, set its address back to ${local} and open that once in a browser on the computer that runs the server to connect the calendar.`;
}

/** Import workshops from Google Calendar. `embedded` leaves out the page heading (inside the setup steps). */
export function CalendarScreen({ onOpenWorkshop, embedded = false }: { onOpenWorkshop: () => void; embedded?: boolean }) {
  const hub = useHub();
  const [status, setStatus] = useState<GoogleStatus | null>(null);
  const load = useTask(async () => {
    const s = await hub.api.googleStatus();
    setStatus(s);
    return s;
  });
  const { run: reload } = load;
  useEffect(() => {
    void reload();
  }, [reload]);

  const openWorkshop = useCallback(
    (workshopId: string, title: string) => {
      hub.updateConfig({ workshopId, workshopTitle: title });
      hub.notify('ok', `Switched to “${title}”.`);
      onOpenWorkshop();
    },
    [hub, onOpenWorkshop],
  );

  return (
    <section className="screen" aria-labelledby="cal-title">
      {embedded ? (
        <h3 className="sr-only" id="cal-title">
          Calendar
        </h3>
      ) : (
        <div className="screen-head">
          <h1 id="cal-title">Calendar</h1>
        </div>
      )}
      <ErrorNote error={load.error} />
      {!status ? (
        load.pending ? (
          <Loading>Checking Google Calendar…</Loading>
        ) : null
      ) : !status.configured ? (
        <NotConfigured status={status} />
      ) : !status.connected ? (
        <Connect status={status} onConnected={setStatus} recheck={reload} />
      ) : (
        <Connected status={status} onDisconnected={setStatus} onStatus={setStatus} onOpenWorkshop={openWorkshop} />
      )}
    </section>
  );
}

function NotConfigured({ status }: { status: GoogleStatus }) {
  return (
    <section className="block" aria-labelledby="cal-setup">
      <h2 className="block-title" id="cal-setup">
        Set up Google Calendar on the server
      </h2>
      <p className="muted">The server has no Google OAuth client yet. Set it up once:</p>
      <ol className="steps">
        <li>In the Google Cloud console, create an OAuth client of type “Web application”.</li>
        <li>Enable the Google Calendar API and the Google Drive API for that project.</li>
        <li>
          Add this as an authorized redirect URI:
          {status.redirectUri ? <code className="code-line">{status.redirectUri}</code> : <span className="muted"> (the server did not report one)</span>}
        </li>
        <li>
          In the server's <code>.env</code>, set <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code>.
        </li>
        <li>Restart the Stagehand server and reload this page.</li>
      </ol>
    </section>
  );
}

function Connect({ status, onConnected, recheck }: { status: GoogleStatus; onConnected: (s: GoogleStatus) => void; recheck: () => Promise<unknown> }) {
  const hub = useHub();
  const { config, bridgeMode } = useHubState();
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const unreachable = googleReachHint(status, config.serverUrl);
  const connect = useTask(async () => {
    // In a browser, open the tab inside the click so the popup blocker allows it, then point it at Google.
    // Inside the Even app a blank tab could replace the app, so only the finished address is opened.
    const tab = bridgeMode === 'sdk' ? null : openBlankTab();
    try {
      const r = await hub.api.googleConnect();
      setAuthUrl(r.authUrl);
      openInBrowser(r.authUrl, tab);
      setWaiting(true);
    } catch (e) {
      tab?.close();
      throw e;
    }
  });
  const poll = useTask(async () => {
    const s = await hub.api.googleStatus();
    if (s.connected) {
      setWaiting(false);
      onConnected(s);
    }
    return s;
  });
  const { run: runPoll } = poll;
  useEffect(() => {
    if (!waiting) return;
    const started = Date.now();
    const check = () => {
      if (Date.now() - started > CONNECT_POLL_MAX_MS) setWaiting(false);
      else void runPoll();
    };
    const id = setInterval(check, CONNECT_POLL_MS);
    const onFocus = () => check();
    const onVisible = () => document.visibilityState === 'visible' && check();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(id);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [waiting, runPoll]);

  return (
    <section className="block" aria-labelledby="cal-connect">
      <h2 className="block-title" id="cal-connect">
        Connect Google Calendar
      </h2>
      <p>Find the workshops you teach and create them here with a proposed agenda and their materials.</p>
      <div className="disclosure" data-testid="google-disclosure">
        {CONNECT_DISCLOSURE.map((p) => (
          <p key={p}>{p}</p>
        ))}
      </div>
      {status.lastError ? <p className="note">Last attempt: {status.lastError}</p> : null}
      <ErrorNote error={connect.error} />
      {unreachable ? (
        <p className="note" data-testid="google-unreachable">
          {unreachable}
        </p>
      ) : (
        <div className="form-actions">
          <Button tone="primary" onClick={() => void connect.run()} busy={connect.pending}>
            Connect Google Calendar
          </Button>
          {waiting ? (
            <Button tone="quiet" onClick={() => void recheck()}>
              Check again
            </Button>
          ) : null}
        </div>
      )}
      {waiting ? (
        <div className="note" role="status">
          <p>Finish with Google in your browser, then come back here. This page updates by itself.</p>
          {authUrl ? <BrowserLink url={authUrl} label="Open Google sign-in" /> : null}
        </div>
      ) : null}
      <ErrorNote error={poll.error} />
    </section>
  );
}

function Connected({
  status,
  onDisconnected,
  onStatus,
  onOpenWorkshop,
}: {
  status: GoogleStatus;
  onDisconnected: (s: GoogleStatus) => void;
  onStatus: (s: GoogleStatus) => void;
  onOpenWorkshop: (workshopId: string, title: string) => void;
}) {
  const hub = useHub();
  const now = useLocalNow(1000);
  const [candidates, setCandidates] = useState<CalendarCandidate[] | null>(null);
  const [lastScan, setLastScan] = useState<CalendarScanResponse | null>(null);
  const scanStarted = useRef<number | null>(null);
  const list = useTask(async () => setCandidates(await hub.api.calendarCandidates()));
  const { run: loadList } = list;
  useEffect(() => {
    void loadList();
  }, [loadList]);
  const scan = useTask(async () => {
    scanStarted.current = Date.now();
    try {
      const r = await hub.api.calendarScan();
      setCandidates(r.candidates);
      setLastScan(r);
      // lastSyncAt / lastError changed on the server.
      onStatus(await hub.api.googleStatus().catch(() => status));
    } finally {
      scanStarted.current = null;
    }
  });
  const disconnect = useTask(async () => {
    await hub.api.googleDisconnect();
    onDisconnected({ ...status, connected: false, email: null, scopes: [], lastError: null });
  });
  const update = (c: CalendarCandidate) => setCandidates((cs) => (cs ?? []).map((x) => (x.eventId === c.eventId ? c : x)));
  // Signing in with Google starts a first scan on the server; its events arrive a little later.
  const firstScan = candidates !== null && candidates.length === 0 && status.lastSyncAt === null && !status.lastError && !lastScan;
  const [firstTries, setFirstTries] = useState(0);
  const waitingFirst = firstScan && firstTries < FIRST_SCAN_POLL_MAX && !scan.pending;
  useEffect(() => {
    if (!waitingFirst) return;
    const id = setTimeout(() => {
      setFirstTries((n) => n + 1);
      void loadList();
      void hub.api.googleStatus().then(onStatus, () => undefined);
    }, FIRST_SCAN_POLL_MS);
    return () => clearTimeout(id);
  }, [waitingFirst, firstTries, loadList, hub, onStatus]);

  const all = candidates ?? [];
  const suggested = all.filter((c) => c.status === 'suggested').sort((a, b) => a.startsAt - b.startsAt);
  const imported = all.filter((c) => c.status === 'imported').sort((a, b) => a.startsAt - b.startsAt);
  const others = all.filter((c) => c.status !== 'suggested' && c.status !== 'imported').sort((a, b) => a.startsAt - b.startsAt);
  const elapsed = scan.pending && scanStarted.current ? Math.floor((now - scanStarted.current) / 1000) : 0;

  return (
    <>
      <section className="block cal-account" aria-labelledby="cal-acct">
        <h2 className="sr-only" id="cal-acct">
          Google account
        </h2>
        <dl className="facts">
          <div>
            <dt>Connected as</dt>
            <dd>{status.email ?? 'Unknown account'}</dd>
          </div>
          <div>
            <dt>Last scan</dt>
            <dd>{timeAgo(status.lastSyncAt, now)}</dd>
          </div>
          <div>
            <dt>Access</dt>
            <dd>Read-only: events and linked Drive files</dd>
          </div>
        </dl>
        {status.lastError ? <p className="note note-error">Last error: {status.lastError}</p> : null}
        <div className="form-actions">
          <Button tone="primary" onClick={() => void scan.run()} busy={scan.pending}>
            {scan.pending ? 'Scanning…' : 'Scan calendar'}
          </Button>
          <ConfirmButton confirmLabel="Disconnect Google" description="Stagehand stops reading your calendar." onConfirm={() => void disconnect.run()} busy={disconnect.pending}>
            Disconnect
          </ConfirmButton>
        </div>
        {scan.pending ? (
          <p className="note scan-progress" role="status" data-testid="scan-progress">
            Claude is reading your upcoming events and their materials. This can take up to a minute{elapsed >= 5 ? ` (${elapsed} s so far)` : ''}.
          </p>
        ) : null}
        {lastScan && !scan.pending ? (
          <p className="note" role="status">
            Scanned {lastScan.scannedEvents} {lastScan.scannedEvents === 1 ? 'event' : 'events'}.
            {lastScan.ai === 'unavailable'
              ? ` AI was not used${lastScan.aiReason ? ` (${lastScan.aiReason})` : ''}, so events could not be analysed; you can still create workshops from them under Other events.`
              : ''}
          </p>
        ) : null}
        <ErrorNote error={scan.error ?? disconnect.error} />
      </section>

      <ErrorNote error={list.error} />
      {candidates === null ? null : all.length === 0 ? (
waitingFirst ? (
          <p className="note" role="status" data-testid="first-scan">
            Looking through your calendar for workshops. This can take up to a minute.
          </p>
        ) : (
          <Empty icon="calendar" title="No events yet">
            <p>Press Scan calendar to look for workshops in your upcoming events.</p>
          </Empty>
        )
      ) : (
        <>
          <h2 className="subhead">Suggested workshops ({suggested.length})</h2>
          {suggested.length === 0 ? <p className="muted">None of the scanned events looks like a workshop you teach.</p> : null}
          <div className="candidates">
            {suggested.map((c) => (
              <CandidateCard key={c.eventId} c={c} onUpdate={update} onOpenWorkshop={onOpenWorkshop} />
            ))}
          </div>
          {imported.length ? (
            <>
              <h2 className="subhead">Created ({imported.length})</h2>
              <div className="candidates">
                {imported.map((c) => (
                  <CandidateCard key={c.eventId} c={c} onUpdate={update} onOpenWorkshop={onOpenWorkshop} />
                ))}
              </div>
            </>
          ) : null}
          {others.length ? (
            <details className="other-events">
              <summary>Other events ({others.length})</summary>
              <div className="candidates">
                {others.map((c) => (
                  <CandidateCard key={c.eventId} c={c} onUpdate={update} onOpenWorkshop={onOpenWorkshop} />
                ))}
              </div>
            </details>
          ) : null}
        </>
      )}
    </>
  );
}

function CandidateCard({
  c,
  onUpdate,
  onOpenWorkshop,
}: {
  c: CalendarCandidate;
  onUpdate: (c: CalendarCandidate) => void;
  onOpenWorkshop: (workshopId: string, title: string) => void;
}) {
  const hub = useHub();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<AgendaDraft | null>(() => (c.proposal ? draftFromWorkshop(c.proposal) : null));
  const [errors, setErrors] = useState<DraftErrors | null>(null);
  const importTask = useTask(async (proposal: WorkshopProposal | undefined) => {
    const r = await hub.api.importCandidate(c.eventId, proposal ? { proposal } : {});
    onUpdate({ ...c, status: 'imported', workshopId: r.workshop.id });
    onOpenWorkshop(r.workshop.id, r.workshop.title);
  });
  const ignore = useTask(async () => {
    await hub.api.ignoreCandidate(c.eventId);
    onUpdate({ ...c, status: 'ignored' });
  });
  const create = () => {
    if (editing && draft) {
      const v = validateDraft(draft);
      setErrors(v.errors);
      if (!v.input) return;
      void importTask.run({ title: v.input.title, totalDurationSec: v.input.totalDurationSec, sections: v.input.sections });
    } else {
      // Unedited: the server uses Claude's proposal as is.
      void importTask.run(undefined);
    }
  };
  const busy = importTask.pending || ignore.pending;
  const titleId = `cand-${c.eventId}`;
  return (
    <article className={`candidate ${c.status === 'suggested' ? 'is-suggested' : ''}`} aria-labelledby={titleId} data-testid="candidate">
      <h3 className="candidate-title" id={titleId}>
        {c.title || 'Untitled event'}
      </h3>
      <p className="candidate-meta">
        <span>{whenText(c.startsAt, c.endsAt)}</span>
        {c.platform ? <span>{c.platform === 'meet' ? 'Google Meet' : 'Zoom'}</span> : null}
        <span>
          {c.attendeeCount} {c.attendeeCount === 1 ? 'attendee' : 'attendees'}
        </span>
        {c.materialCount ? (
          <span>
            {c.materialCount} {c.materialCount === 1 ? 'material' : 'materials'}
          </span>
        ) : null}
        {c.status === 'imported' ? <span className="tag tag-ok">Created</span> : null}
        {OTHER_LABEL[c.status] ? <span className="tag">{OTHER_LABEL[c.status]}</span> : null}
        {c.htmlLink && /^https:\/\//i.test(c.htmlLink) ? (
          <a href={c.htmlLink} target="_blank" rel="noopener noreferrer">
            Open in Google Calendar
          </a>
        ) : null}
      </p>
      {c.detection ? (
        <p className="candidate-reason">
          <strong>{Math.round(c.detection.confidence * 100)}% likely a workshop.</strong> {c.detection.reason}
        </p>
      ) : null}

      {c.status === 'suggested' && c.proposal && draft ? (
        editing ? (
          <AgendaForm draft={draft} errors={errors} onChange={setDraft} />
        ) : (
          <div>
            <p className="proposal-head">Proposed agenda, {Math.round(c.proposal.totalDurationSec / 60)} min</p>
            <ol className="proposal">
              {c.proposal.sections.map((s) => (
                <li key={s.id}>
                  <span className="proposal-min">{Math.round((s.plannedSec / 60) * 10) / 10} min</span>
                  <span className="proposal-title">{s.title}</span>
                  {s.cue ? <span className="proposal-cue">{s.cue}</span> : null}
                </li>
              ))}
            </ol>
          </div>
        )
      ) : null}

      {c.status === 'imported' ? (
        c.workshopId ? (
          <div className="form-actions">
            <Button onClick={() => onOpenWorkshop(c.workshopId!, c.title)}>Switch to this workshop</Button>
          </div>
        ) : null
      ) : (
        <div className="form-actions">
          <Button tone={c.status === 'suggested' ? 'primary' : 'plain'} onClick={create} busy={importTask.pending} disabled={busy}>
            {c.status === 'suggested' ? 'Create workshop' : 'Create workshop anyway'}
          </Button>
          {c.status === 'suggested' && c.proposal ? (
            <Button
              tone="quiet"
              disabled={busy}
              onClick={() => {
                if (editing) {
                  setDraft(draftFromWorkshop(c.proposal!));
                  setErrors(null);
                }
                setEditing(!editing);
              }}
            >
              {editing ? 'Use the proposal as is' : 'Edit agenda'}
            </Button>
          ) : null}
          {c.status === 'suggested' || c.status === 'pending' ? (
            <Button tone="quiet" onClick={() => void ignore.run()} busy={ignore.pending} disabled={busy}>
              Ignore
            </Button>
          ) : null}
        </div>
      )}
      {importTask.pending ? (
        <p className="muted" role="status">
          Creating the workshop and collecting its materials…
        </p>
      ) : null}
      <ErrorNote error={importTask.error ?? ignore.error} />
    </article>
  );
}
