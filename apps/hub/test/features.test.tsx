import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CalendarCandidate, GoogleStatus, SessionAction, Snapshot } from '@stagehand/shared';
import { App } from '../src/App';
import { googleReachHint } from '../src/screens/Calendar';
import { HubProvider } from '../src/store/context';
import type { Hub } from '../src/store/hub';
import { FakeWebSocket, T0, makeAlert, makeAnswer, makeContext, makeHub, makeSnapshot, type Call, type Route } from './helpers';

/** A sign-in from before devices had rows; it has the same rights as any other. */
const OWNER = { clientId: null, token: 'owner_tok_0123456789' };

function mount(hub: Hub) {
  return render(
    <HubProvider hub={hub}>
      <App runtime={null} />
    </HubProvider>,
  );
}

function actions(calls: Call[]): SessionAction[] {
  return calls.filter((c) => c.url.endsWith('/actions')).map((c) => c.body as SessionAction);
}

function liveHub(snapshot: Snapshot, routes: Record<string, Route> = {}, config = {}) {
  const env = makeHub({
    config,
    routes: {
      'POST /api/sessions/sess1/actions': () => ({ body: { ok: true, duplicate: false, snapshot } }),
      'GET /api/sessions/sess1/snapshot': () => ({ body: snapshot }),
      ...routes,
    },
  });
  env.hub.store.set({ live: 'open' });
  env.hub.applySnapshot(snapshot);
  return env;
}

const google = (over: Partial<GoogleStatus> = {}): GoogleStatus => ({
  configured: true,
  connected: true,
  email: 'teacher@example.com',
  scopes: ['calendar.readonly', 'drive.readonly'],
  lastSyncAt: null,
  lastError: null,
  redirectUri: 'http://stagehand.test/api/google/callback',
  ...over,
});

const candidate = (over: Partial<CalendarCandidate> = {}): CalendarCandidate => ({
  eventId: 'ev1',
  title: 'Deploying with Docker — cohort 3',
  startsAt: T0 + 86_400_000,
  endsAt: T0 + 86_400_000 + 5_400_000,
  htmlLink: 'https://calendar.google.com/event?eid=1',
  meetingUrl: 'https://meet.google.com/abc-defg-hij',
  platform: 'meet',
  attendeeCount: 24,
  materialCount: 2,
  status: 'suggested',
  detection: { confidence: 0.92, reason: 'You are the organiser and the description has an agenda.' },
  proposal: {
    title: 'Deploying with Docker',
    totalDurationSec: 5400,
    sections: [
      { id: 'p1', title: 'Intro', plannedSec: 600, cue: '' },
      { id: 'p2', title: 'Build the image', plannedSec: 4800, cue: 'Show the Dockerfile' },
    ],
  },
  workshopId: null,
  updatedAt: T0,
  ...over,
});

const newWorkshop = () => {
  const s = makeSnapshot();
  return { workshop: { ...s.workshop, id: 'w2', title: 'Deploying with Docker (edited)' }, currentSession: null, clients: [] };
};

beforeEach(() => {
  FakeWebSocket.reset();
  localStorage.clear();
});
afterEach(() => cleanup());

describe('calendar tab', () => {
  it('is there on every signed-in device', () => {
    const env = liveHub(makeSnapshot());
    mount(env.hub);
    expect(screen.getByRole('button', { name: 'Calendar' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Materials' })).toBeInTheDocument();
  });

  it('shows server setup steps with the redirect URI when Google is not configured', async () => {
    const user = userEvent.setup();
    const env = liveHub(makeSnapshot(), { 'GET /api/google/status': () => ({ body: google({ configured: false, connected: false, email: null }) }) }, OWNER);
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Calendar' }));
    expect(await screen.findByText('Set up Google Calendar on the server')).toBeInTheDocument();
    expect(screen.getByText('http://stagehand.test/api/google/callback')).toBeInTheDocument();
    expect(screen.getByText('GOOGLE_CLIENT_ID')).toBeInTheDocument();
    expect(screen.getByText(/Google Drive API/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect Google Calendar' })).toBeNull();
  });

  it('connect: discloses access, opens Google in a new tab and picks up the connection when the user comes back', async () => {
    const user = userEvent.setup();
    let status = google({ connected: false, email: null });
    const env = liveHub(
      makeSnapshot(),
      {
        'GET /api/google/status': () => ({ body: status }),
        'POST /api/google/connect': () => ({ body: { authUrl: 'https://accounts.google.com/o/oauth2/auth?x=1' } }),
        'GET /api/calendar/candidates': () => ({ body: [] }),
      },
      OWNER,
    );
    const tab = { opener: {}, location: { href: '' }, close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Calendar' }));
    const disclosure = await screen.findByTestId('google-disclosure');
    expect(disclosure).toHaveTextContent(/read-only access/);
    expect(disclosure).toHaveTextContent(/Anthropic's Claude/);
    expect(disclosure).toHaveTextContent(/without your approval/);
    await user.click(screen.getByRole('button', { name: 'Connect Google Calendar' }));
    await waitFor(() => expect(tab.location.href).toBe('https://accounts.google.com/o/oauth2/auth?x=1'));
    expect(open).toHaveBeenCalledWith('', '_blank');
    expect(tab.opener).toBeNull();
    expect(screen.getByText(/Finish with Google in your browser, then come back here/)).toBeInTheDocument();
    // The way out when no tab could be opened (inside the Even app): the link itself, and a copy button.
    expect(screen.getByRole('link', { name: 'Open Google sign-in' })).toHaveAttribute('href', 'https://accounts.google.com/o/oauth2/auth?x=1');
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
    status = google();
    fireEvent(window, new Event('focus'));
    expect(await screen.findByText('teacher@example.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Scan calendar' })).toBeInTheDocument();
  });

  it('scan shows progress, lists suggestions first and other events collapsed; creating one sends a title and a length and switches workshops', async () => {
    const user = userEvent.setup();
    let finishScan: (v: { body: unknown }) => void = () => undefined;
    const env = liveHub(
      makeSnapshot(),
      {
        'GET /api/google/status': () => ({ body: google({ lastSyncAt: T0 }) }),
        'GET /api/calendar/candidates': () => ({ body: [] }),
        'POST /api/calendar/scan': () => new Promise((r) => (finishScan = r)),
        'POST /api/calendar/candidates/ev1/import': () => ({ body: newWorkshop() }),
        'GET /api/workshops/w2': () => ({ body: newWorkshop() }),
      },
      OWNER,
    );
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Calendar' }));
    expect(await screen.findByText('No events yet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Scan calendar' }));
    expect(await screen.findByTestId('scan-progress')).toHaveTextContent(/up to a minute/);
    expect(screen.getByRole('button', { name: 'Scanning…' })).toBeDisabled();
    finishScan({
      body: {
        candidates: [candidate({ eventId: 'ev2', title: 'Team lunch', status: 'not_workshop', detection: { confidence: 0.1, reason: 'Social event' }, proposal: null }), candidate()],
        scannedEvents: 2,
        ai: 'used',
      },
    });
    const cards = await screen.findAllByTestId('candidate');
    expect(cards[0]).toHaveTextContent('Deploying with Docker — cohort 3');
    expect(cards[0]).toHaveTextContent('Google Meet');
    expect(cards[0]).toHaveTextContent('24 attendees');
    expect(cards[0]).toHaveTextContent('92% likely a workshop');
    // The agenda prepared from the event is listed read-only, collapsed; there is nothing to edit here.
    const agenda = within(cards[0]!).getByText('Agenda (2)').closest('details')!;
    expect(agenda).not.toHaveAttribute('open');
    expect([...agenda.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['Intro', 'Build the image']);
    expect(agenda).not.toHaveTextContent(/min|Dockerfile/);
    expect(within(cards[0]!).queryByRole('button', { name: /agenda/i })).toBeNull();
    expect(within(cards[0]!).queryByRole('textbox')).toBeNull();
    expect(screen.getByText(/Scanned 2 events/)).toBeInTheDocument();
    const other = screen.getByText('Other events (1)').closest('details')!;
    expect(other).not.toHaveAttribute('open');
    expect(within(other).getByText('Team lunch')).toBeInTheDocument();

    await user.click(within(cards[0]!).getByRole('button', { name: 'Create workshop' }));
    await waitFor(() => expect(env.hub.state.config.workshopId).toBe('w2'));
    const imp = env.fetchMock.calls.find((c) => c.url.endsWith('/candidates/ev1/import'))!;
    expect(imp.body).toEqual({ proposal: { title: 'Deploying with Docker', totalDurationSec: 5400, sections: [] } });
    expect(screen.getByRole('button', { name: 'Live' })).toHaveAttribute('aria-current', 'page');
    env.hub.stop();
  });

  it('explains in plain words when Google sign-in cannot be finished from a phone, instead of offering a button that cannot work', async () => {
    const user = userEvent.setup();
    const status = google({ connected: false, email: null, redirectUri: 'http://192.168.1.4:8790/api/google/callback', redirectReachable: 'unsupported' });
    const env = liveHub(makeSnapshot(), { 'GET /api/google/status': () => ({ body: status }) });
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Calendar' }));
    const hint = await screen.findByTestId('google-unreachable');
    expect(hint).toHaveTextContent(/cannot be used for Google sign-in from a phone/);
    expect(hint).toHaveTextContent(/public HTTPS address/);
    expect(hint).toHaveTextContent('http://localhost:8790');
    expect(hint).toHaveTextContent(/on the computer that runs the server/);
    expect(screen.queryByRole('button', { name: 'Connect Google Calendar' })).toBeNull();
    expect(screen.getByTestId('google-disclosure')).toBeInTheDocument(); // what would be shared stays visible

    // A localhost-only server: fine in a browser on that computer, explained anywhere else.
    const local = google({ connected: false, redirectUri: 'http://localhost:8787/api/google/callback', redirectReachable: 'localhost' });
    expect(googleReachHint(local, 'http://192.168.1.4:8787', 'localhost')).toBeNull();
    expect(googleReachHint(local, 'http://192.168.1.4:8787', '192.168.1.4')).toMatch(/Open http:\/\/localhost:8787 there once/);
    expect(googleReachHint(google({ redirectReachable: 'public_https' }), 'https://stagehand.example.com', 'stagehand.example.com')).toBeNull();
    expect(googleReachHint(google(), 'http://stagehand.test', 'stagehand.test')).toBeNull(); // older servers do not say
  });

  it('waits for the first scan that a Google sign-in starts, and says why AI was not used for a scan', async () => {
    const user = userEvent.setup();
    let list: CalendarCandidate[] = [];
    const env = liveHub(makeSnapshot(), {
      'GET /api/google/status': () => ({ body: google() }), // connected, never scanned
      'GET /api/calendar/candidates': () => ({ body: list }),
      'POST /api/calendar/scan': () => ({ body: { candidates: list, scannedEvents: 1, ai: 'unavailable', aiReason: 'daily AI budget of this account is used up' } }),
    });
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Calendar' }));
    expect(await screen.findByTestId('first-scan')).toHaveTextContent(/Looking through your calendar for workshops/);
    expect(screen.queryByText('No events yet')).toBeNull();
    list = [candidate()];
    expect(await screen.findByTestId('candidate', undefined, { timeout: 6000 })).toHaveTextContent('Deploying with Docker — cohort 3');
    expect(screen.queryByTestId('first-scan')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Scan calendar' }));
    expect(await screen.findByText(/AI was not used \(daily AI budget of this account is used up\)/)).toBeInTheDocument();
    env.hub.stop();
  }, 10_000);

  it('an import never sends parts; imported events link to their workshop; Ignore moves an event to Other events', async () => {
    const user = userEvent.setup();
    const env = liveHub(
      makeSnapshot(),
      {
        'GET /api/google/status': () => ({ body: google({ lastSyncAt: T0 }) }),
        'GET /api/calendar/candidates': () => ({
          body: [candidate(), candidate({ eventId: 'ev3', title: 'Old cohort', status: 'imported', workshopId: 'w1' }), candidate({ eventId: 'ev4', title: 'Maybe a workshop' })],
        }),
        'POST /api/calendar/candidates/ev4/ignore': () => ({ body: { ok: true } }),
        'POST /api/calendar/candidates/ev1/import': () => ({ body: newWorkshop() }),
        'GET /api/workshops/w2': () => ({ body: newWorkshop() }),
      },
      OWNER,
    );
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Calendar' }));
    const imported = (await screen.findByText('Old cohort')).closest('article')!;
    expect(within(imported).getByText('Created')).toBeInTheDocument();
    expect(within(imported).getByRole('button', { name: 'Switch to this workshop' })).toBeInTheDocument();

    const maybe = screen.getByText('Maybe a workshop').closest('article')!;
    await user.click(within(maybe).getByRole('button', { name: 'Ignore' }));
    await waitFor(() => expect(screen.getByText('Other events (1)')).toBeInTheDocument());
    expect(env.fetchMock.calls.some((c) => c.method === 'POST' && c.url.endsWith('/candidates/ev4/ignore'))).toBe(true);

    const first = screen.getByText('Deploying with Docker — cohort 3').closest('article')!;
    await user.click(within(first).getByRole('button', { name: 'Create workshop' }));
    await waitFor(() => expect(env.hub.state.config.workshopId).toBe('w2'));
    expect(env.fetchMock.calls.find((c) => c.url.endsWith('/candidates/ev1/import'))!.body).toEqual({ proposal: { title: 'Deploying with Docker', totalDurationSec: 5400, sections: [] } });
    env.hub.stop();
  });
});

describe('materials', () => {
  it('every device sees the sources and the brief, and can edit them', async () => {
    const user = userEvent.setup();
    const env = liveHub(makeSnapshot({ context: { status: 'ready', sourceCount: 2, updatedAt: T0 } }), { 'GET /api/workshops/w1/context': () => ({ body: makeContext() }) });
    mount(env.hub);
    expect(screen.getByTestId('status-materials')).toHaveTextContent('2 sources');
    await user.click(screen.getByRole('button', { name: 'Materials' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Materials' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Workshop' })).toBeInTheDocument(); // title and length first, the sources below
    expect(screen.getByRole('heading', { name: 'Sources' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Agenda' })).toBeInTheDocument();
    const items = await screen.findAllByTestId('source');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Google Slides, from the calendar event');
    expect(within(items[0]!).getByRole('link', { name: 'Deploy slides' })).toHaveAttribute('href', 'https://docs.google.com/presentation/d/abc');
    expect(items[1]).toHaveTextContent('added by you');
    expect(items[1]).toHaveTextContent('Failed: HTTP 403');
    expect(screen.getByText(/drafted only from these materials/)).toBeInTheDocument();
    expect(screen.getByText("Claude's brief of these materials")).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Sources' })).getAllByRole('button', { name: /Remove/ })).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Rebuild' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add link' })).toBeInTheDocument();
  });

  it('adds a link and a note, and removes a source', async () => {
    const user = userEvent.setup();
    const env = liveHub(
      makeSnapshot(),
      {
        'GET /api/workshops/w1/context': () => ({ body: makeContext({ status: 'empty', sources: [], brief: null, updatedAt: null }) }),
        'POST /api/workshops/w1/context/sources': () => ({ body: makeContext({ status: 'building' }) }),
        'DELETE /api/workshops/w1/context/sources/src2': () => ({ body: makeContext({ sources: [makeContext().sources[0]!] }) }),
      },
      OWNER,
    );
    mount(env.hub);
    expect(screen.getByTestId('status-materials')).toHaveTextContent('None');
    await user.click(screen.getByRole('button', { name: 'Materials' }));
    expect(await screen.findByText('No materials yet', { selector: '.empty-title' })).toBeInTheDocument();
    const link = screen.getByLabelText('Link address');
    await user.type(link, 'not a url');
    await user.click(screen.getByRole('button', { name: 'Add link' }));
    expect(await screen.findByText('Enter a full link starting with https://')).toBeInTheDocument();
    await user.clear(link);
    await user.type(link, 'https://host.example/docs');
    await user.click(screen.getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(screen.getAllByTestId('source')).toHaveLength(2));
    expect(screen.getByTestId('materials-status')).toHaveTextContent(/Claude is reading 2 sources/);

    await user.click(screen.getByRole('radio', { name: 'Note' }));
    await user.type(screen.getByLabelText('Note title'), 'Common errors');
    await user.type(screen.getByLabelText('Note text'), 'EACCES: run with sudo');
    await user.click(screen.getByRole('button', { name: 'Add note' }));
    await waitFor(() => expect(env.fetchMock.calls.filter((c) => c.url.endsWith('/context/sources'))).toHaveLength(2));
    const posts = env.fetchMock.calls.filter((c) => c.url.endsWith('/context/sources')).map((c) => c.body);
    expect(posts).toEqual([
      { kind: 'link', url: 'https://host.example/docs' },
      { kind: 'note', title: 'Common errors', text: 'EACCES: run with sudo' },
    ]);

    await user.click(screen.getByRole('button', { name: 'Remove Host docs' }));
    await waitFor(() => expect(screen.getAllByTestId('source')).toHaveLength(1));
    expect(env.fetchMock.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/context/sources/src2'))).toBe(true);
  });
});

describe('answer drafts on alerts', () => {
  const withAnswer = (answer: ReturnType<typeof makeAnswer> | null, over: Partial<Snapshot> = {}) =>
    makeSnapshot({
      alerts: [makeAlert({ category: 'repeated_question', title: 'How do I deploy?', answer })],
      focusAlertId: 'a1',
      context: { status: 'ready', sourceCount: 2, updatedAt: T0 },
      ...over,
    });

  it('approves the draft unedited (no text sent) and shows its sources', async () => {
    const user = userEvent.setup();
    const env = liveHub(withAnswer(makeAnswer()));
    mount(env.hub);
    const card = screen.getByTestId('alert-card');
    const box = within(card).getByLabelText('Suggested answer');
    expect(box).toHaveValue(makeAnswer().text);
    expect(within(card).getByText(`${makeAnswer().text!.length}/500`)).toBeInTheDocument();
    expect(within(within(card).getByTestId('alert-details')).getByText('From: Deploy slides')).toBeInTheDocument();
    expect(within(card).getByText('Nothing is posted until you press Post to chat.')).toBeVisible();
    // While a draft waits, Post to chat is the one primary action; Acknowledge returns once it is posted or skipped.
    expect(within(card).getAllByRole('button').map((b) => b.textContent)).toEqual(['Post to chat', 'Skip answer', 'Dismiss']);
    expect(actions(env.fetchMock.calls)).toHaveLength(0); // never auto-approved
    await user.click(within(card).getByRole('button', { name: 'Post to chat' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)).toHaveLength(1));
    const a = actions(env.fetchMock.calls)[0]!;
    expect(a).toMatchObject({ type: 'approve_answer', alertId: 'a1' });
    expect(a).not.toHaveProperty('text');
  });

  it('approves an edited draft with the edited text', async () => {
    const user = userEvent.setup();
    const env = liveHub(withAnswer(makeAnswer()));
    mount(env.hub);
    const box = screen.getByLabelText('Suggested answer');
    await user.clear(box);
    await user.type(box, 'Use npm run deploy, see slide 4.');
    expect(screen.getByText('32/500')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Post to chat' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)[0]).toMatchObject({ type: 'approve_answer', alertId: 'a1', text: 'Use npm run deploy, see slide 4.' }));
  });

  it('skips a draft', async () => {
    const user = userEvent.setup();
    const env = liveHub(withAnswer(makeAnswer()));
    mount(env.hub);
    await user.click(within(screen.getByTestId('answer')).getByRole('button', { name: 'Skip answer' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)[0]).toMatchObject({ type: 'skip_answer', alertId: 'a1' }));
  });

  it('offers "Draft an answer" only with ready materials and AI on', async () => {
    const user = userEvent.setup();
    const env = liveHub(withAnswer(null));
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Draft an answer' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)[0]).toMatchObject({ type: 'request_answer', alertId: 'a1' }));
    cleanup();
    mount(liveHub(withAnswer(null, { context: { status: 'empty', sourceCount: 0, updatedAt: null } })).hub);
    expect(screen.queryByRole('button', { name: 'Draft an answer' })).toBeNull();
    cleanup();
    const noAi = withAnswer(null);
    mount(liveHub({ ...noAi, status: { ...noAi.status, ai: { ...noAi.status.ai, mode: 'disabled' } } }).hub);
    expect(screen.queryByRole('button', { name: 'Draft an answer' })).toBeNull();
    cleanup();
    mount(liveHub(withAnswer(null, { alerts: [makeAlert({ answer: null })] })).hub); // session problem
    expect(screen.queryByRole('button', { name: 'Draft an answer' })).toBeNull();
  });

  it('shows drafting / posting / posted honestly and retries a failed post', async () => {
    const user = userEvent.setup();
    mount(liveHub(withAnswer(makeAnswer({ status: 'drafting', text: null, glassesText: null }))).hub);
    expect(screen.getByTestId('answer')).toHaveTextContent('Drafting an answer from your materials');
    cleanup();
    mount(liveHub(withAnswer(makeAnswer({ status: 'posting' }))).hub);
    expect(screen.getByTestId('answer')).toHaveTextContent(/waiting for the browser extension/);
    expect(screen.getByTestId('answer')).not.toHaveTextContent('Posted in meeting chat');
    cleanup();
    mount(liveHub(withAnswer(makeAnswer({ status: 'posted' }))).hub);
    expect(screen.getByTestId('answer')).toHaveTextContent('Posted in meeting chat');
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeInTheDocument();
    cleanup();
    mount(liveHub(withAnswer(makeAnswer({ status: 'no_answer', text: null, reason: 'Not covered by the slides' }))).hub);
    expect(screen.getByTestId('answer')).toHaveTextContent('No answer in your materials: Not covered by the slides');
    cleanup();
    const env = liveHub(withAnswer(makeAnswer({ status: 'post_failed', reason: 'Chat input not found' })));
    mount(env.hub);
    expect(screen.getByTestId('answer')).toHaveTextContent('Could not post the answer: Chat input not found');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)[0]).toMatchObject({ type: 'approve_answer', alertId: 'a1' }));
  });
});

describe('settings', () => {
  it('saves the draftAnswers switch by itself and discloses what is sent to Anthropic', async () => {
    const user = userEvent.setup();
    let patched: unknown = null;
    const s = makeSnapshot();
    const env = liveHub(s, {
      'PATCH /api/workshops/w1': (c) => {
        patched = c.body;
        return { body: { workshop: s.workshop, currentSession: s.session, clients: [] } };
      },
      'GET /api/workshops/w1': () => ({ body: { workshop: s.workshop, currentSession: s.session, clients: [] } }),
    });
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(screen.getByText('What is sent to the AI?'));
    expect(screen.getByText(/calendar event details, the Drive files linked or attached to them and the web pages you link/)).toBeVisible();
    const sw = screen.getByRole('switch', { name: /Draft answers/ });
    expect(sw).toBeChecked();
    await user.click(sw);
    // Autosave: there is no Save button to press.
    expect(screen.queryByRole('button', { name: /Save/ })).toBeNull();
    await waitFor(() => expect(patched).toMatchObject({ settings: { draftAnswers: false }, expectedRevision: 3 }), { timeout: 3000 });
    await waitFor(() => expect(screen.getByTestId('save-state')).toHaveTextContent('Saved'));
    expect(sw).not.toBeChecked();
  });
});
