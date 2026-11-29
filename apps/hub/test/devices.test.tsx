import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Snapshot } from '@stagehand/shared';
import { App } from '../src/App';
import { startPreviewGlasses } from '../src/glasses/runtime';
import { applyLaunchParams } from '../src/launchParams';
import { HubProvider } from '../src/store/context';
import type { Hub } from '../src/store/hub';
import { FakeWebSocket, T0, flush, makeAlert, makeClient, makeHub, makePairResponse, makeSnapshot, type Call } from './helpers';

/** Snapshot of a second workshop (other id, title and session). */
function otherWorkshop(over: Partial<Snapshot> = {}): Snapshot {
  const s = makeSnapshot();
  return {
    ...s,
    seq: 1,
    workshop: { ...s.workshop, id: 'w2', title: 'Afternoon cohort' },
    session: { ...s.session, id: 'sess2', workshopId: 'w2' },
    ...over,
  };
}

function summaryOf(s: Snapshot) {
  return { workshop: s.workshop, currentSession: s.session, clients: [] };
}

function mount(hub: Hub, withPreview = false) {
  const rt = withPreview ? startPreviewGlasses(hub, 0) : null;
  render(
    <HubProvider hub={hub}>
      <App runtime={rt} />
    </HubProvider>,
  );
  return rt;
}

const posts = (calls: Call[], path: string) => calls.filter((c) => c.method === 'POST' && new URL(c.url).pathname === path);

/** A sign-in from before devices had rows: full rights, but no device id. */
const LEGACY = { token: 'owner_token_0123456789', clientId: null };
const ME = { kind: 'plugin', role: 'app', ownerId: 'o1', workshopId: 'w1', clientId: 'cl9', label: 'Chrome on Windows', email: 'teacher@example.com' };

beforeEach(() => {
  FakeWebSocket.reset();
  localStorage.clear();
});
afterEach(() => cleanup());

describe('following the active workshop', () => {
  it('adopts a snapshot for a new workshop on the same socket and resets the glasses view', async () => {
    const first = makeSnapshot({ alerts: [makeAlert()], focusAlertId: 'a1' });
    const env = makeHub({
      routes: {
        'GET /api/workshops/w1': () => ({ body: summaryOf(first) }),
        'GET /api/sessions/sess1/snapshot': () => ({ body: first }),
      },
    });
    const rt = startPreviewGlasses(env.hub, 0);
    env.hub.start();
    FakeWebSocket.last.accept(first);
    await flush();
    // A stored workshop id never pins the socket: the hello asks for the active workshop.
    expect(FakeWebSocket.last.sent[0]).toMatchObject({ type: 'hello', workshopId: '' });
    expect(rt.controller.viewState.page).toBe('alert');

    FakeWebSocket.last.serverSend({ type: 'snapshot', snapshot: otherWorkshop() });
    await flush();
    expect(env.hub.state.config).toMatchObject({ workshopId: 'w2', workshopTitle: 'Afternoon cohort' });
    expect(env.saved.at(-1)).toMatchObject({ workshopId: 'w2' });
    expect(env.hub.state.snapshot?.session.id).toBe('sess2');
    expect(env.hub.state.loadError).toBeNull();
    expect(FakeWebSocket.instances).toHaveLength(1); // no reconnect, no error
    expect(rt.controller.viewState.page).toBe('home');
    expect(rt.controller.currentPage().kind).toBe('home');
    rt.dispose();
    env.hub.stop();
  });

  it('a device whose stored workshop is stale looks up the active one over HTTP', async () => {
    const w2 = otherWorkshop();
    const env = makeHub({
      routes: {
        'GET /api/active-workshop': () => ({ body: { workshopId: 'w2', workshopTitle: 'Afternoon cohort' } }),
        'GET /api/workshops/w2': () => ({ body: summaryOf(w2) }),
        'GET /api/sessions/sess2/snapshot': () => ({ body: w2 }),
      },
    });
    await env.hub.refresh();
    expect(env.hub.state.config.workshopId).toBe('w2');
    expect(env.hub.state.snapshot?.workshop.id).toBe('w2');
    expect(env.fetchMock.calls.some((c) => c.url.endsWith('/api/workshops/w1'))).toBe(false);
  });

  it('no_workshop shows a calm empty state in the app and on the glasses, then follows the first workshop', async () => {
    const env = makeHub({
      config: { workshopId: null, workshopTitle: null },
      routes: { 'GET /api/active-workshop': () => ({ body: { workshopId: null, workshopTitle: null } }) },
    });
    expect(env.hub.isReady()).toBe(true); // signed in is enough: no workshop of its own is needed
    env.hub.store.set({ bridgeMode: 'none' });
    const rt = mount(env.hub, true)!;
    env.hub.start();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    expect(ws.sent[0]).toMatchObject({ type: 'hello', workshopId: '' });
    ws.serverSend({ type: 'ready', serverTime: T0, clientTime: Date.now(), kind: 'plugin' });
    ws.serverSend({ type: 'no_workshop', message: 'No workshop yet.' });
    await flush();
    expect(env.hub.state.noWorkshop).toBe(true);
    expect(await screen.findByText('No workshop yet')).toBeInTheDocument();
    expect(screen.getByText(/Create one, or import it from your calendar/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create a workshop' })).toBeInTheDocument();
    const page = rt.controller.currentPage();
    expect(page.kind).toBe('connecting');
    expect(page.body).toContain('Waiting for a workshop');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    ws.serverSend({ type: 'snapshot', snapshot: otherWorkshop() });
    await flush();
    expect(env.hub.state.noWorkshop).toBe(false);
    expect(env.hub.state.config.workshopId).toBe('w2');
    expect(rt.controller.currentPage().kind).toBe('home');
    await waitFor(() => expect(screen.queryByText('No workshop yet')).not.toBeInTheDocument());
    rt.dispose();
    env.hub.stop();
  });

  it('?pair= works when the account has no workshop yet', async () => {
    const env = makeHub({
      config: { serverUrl: '', token: null, clientId: null, workshopId: null, workshopTitle: null, onboarded: false },
      routes: {
        'POST /api/pair': () => ({ body: makePairResponse({ workshopId: null, workshopTitle: null }) }),
        'GET /api/active-workshop': () => ({ body: { workshopId: null, workshopTitle: null } }),
      },
    });
    const replaced: string[] = [];
    const r = await applyLaunchParams(
      env.hub,
      { search: '?server=http://localhost:8787&pair=ABCD-EFGH', href: 'http://localhost:5173/?server=http://localhost:8787&pair=ABCD-EFGH' },
      { state: null, replaceState: (_s: unknown, _t: string, url?: string | URL | null) => void replaced.push(String(url)) },
    );
    expect(r).toBe('paired');
    expect(env.hub.state.config).toMatchObject({ clientId: 'cl1', token: 'plugin_tok_123456', workshopId: null, onboarded: true });
    expect(env.hub.isReady()).toBe(true);
    expect(env.hub.state.notice?.text).toMatch(/No workshop yet/);
    await waitFor(() => expect(env.hub.state.noWorkshop).toBe(true));
    env.hub.stop();
  });
});

describe('workshops and devices', () => {
  it('switching workshops posts /api/active-workshop so every device follows; failures are reported', async () => {
    let fail = false;
    const env = makeHub({
      config: LEGACY,
      routes: {
        'GET /api/workshops/*': () => ({ body: summaryOf(otherWorkshop()) }),
        'GET /api/sessions/sess2/snapshot': () => ({ body: otherWorkshop() }),
        'GET /api/active-workshop': () => ({ body: { workshopId: 'w2', workshopTitle: 'Afternoon cohort' } }),
        'POST /api/active-workshop': (c) =>
          fail
            ? { status: 500, body: { error: 'boom', message: 'Server error' } }
            : { body: { workshopId: (c.body as { workshopId: string }).workshopId, workshopTitle: 'Afternoon cohort' } },
      },
    });
    env.hub.updateConfig({ workshopId: 'w2', workshopTitle: 'Afternoon cohort' });
    await flush();
    expect(posts(env.fetchMock.calls, '/api/active-workshop').map((c) => c.body)).toEqual([{ workshopId: 'w2' }]);
    expect(env.hub.state.activeWorkshop).toMatchObject({ workshopId: 'w2', otherIsLive: null });
    // It became the active workshop, so this device keeps following instead of pinning its socket.
    expect(env.hub.state.following).toBe(true);
    FakeWebSocket.last.serverOpen();
    expect(FakeWebSocket.last.sent[0]).toMatchObject({ type: 'hello', workshopId: '' });

    env.hub.updateConfig({ onboarded: true }); // no workshop change → no post
    await flush();
    expect(posts(env.fetchMock.calls, '/api/active-workshop')).toHaveLength(1);

    fail = true;
    env.hub.updateConfig({ workshopId: 'w3', workshopTitle: 'Evening' });
    await flush();
    expect(env.hub.state.notice).toMatchObject({ tone: 'error' });
    expect(env.hub.state.notice?.text).toMatch(/could not be switched to “Evening”/);
    // Not confirmed as the active workshop: shown here on a socket of its own.
    FakeWebSocket.last.serverOpen();
    expect(FakeWebSocket.last.sent[0]).toMatchObject({ type: 'hello', workshopId: 'w3' });
    env.hub.stop();
  });

  it('while another workshop runs live the picked one is shown on its own socket, and following resumes when that run ends', async () => {
    const w2 = otherWorkshop();
    let active = { workshopId: 'w1', workshopTitle: 'Intro to Web Deploys' };
    const env = makeHub({
      routes: {
        'GET /api/active-workshop': () => ({ body: active }),
        'POST /api/active-workshop': () => ({ body: active }), // w1 is live, so the server keeps it active
        'GET /api/workshops/w1': () => ({ body: { ...summaryOf(makeSnapshot()), currentSession: { ...makeSnapshot().session, status: 'running' } } }),
        'GET /api/workshops/w2': () => ({ body: summaryOf(w2) }),
        'GET /api/sessions/sess2/snapshot': () => ({ body: w2 }),
      },
    });
    env.hub.start();
    FakeWebSocket.last.accept(makeSnapshot());
    await flush();
    env.hub.updateConfig({ workshopId: 'w2', workshopTitle: 'Afternoon cohort' });
    await flush();
    expect(env.hub.state.following).toBe(false);
    expect(env.hub.state.activeWorkshop).toMatchObject({ workshopId: 'w1', otherIsLive: true });
    const pinned = FakeWebSocket.last;
    pinned.serverOpen();
    expect(pinned.sent[0]).toMatchObject({ type: 'hello', workshopId: 'w2' });
    expect(env.hub.state.snapshot?.workshop.id).toBe('w2');
    // A late frame of the live workshop does not pull this device away.
    env.hub.applySnapshot(makeSnapshot({ seq: 9 }));
    expect(env.hub.state.snapshot?.workshop.id).toBe('w2');
    expect(env.hub.state.config.workshopId).toBe('w2');

    // The other run ends: the picked workshop is the active one now, so the socket follows again.
    active = { workshopId: 'w2', workshopTitle: 'Afternoon cohort' };
    await env.hub.loadActiveWorkshop();
    expect(env.hub.state.following).toBe(true);
    expect(FakeWebSocket.last).not.toBe(pinned);
    FakeWebSocket.last.serverOpen();
    expect(FakeWebSocket.last.sent[0]).toMatchObject({ type: 'hello', workshopId: '' });
    env.hub.stop();
  });

  it('a restart never pins the socket to the workshop that was stored', () => {
    const env = makeHub({ config: { workshopId: 'w-old', workshopTitle: 'Last week' } });
    env.hub.start();
    FakeWebSocket.last.serverOpen();
    expect(FakeWebSocket.last.sent[0]).toMatchObject({ type: 'hello', workshopId: '' });
    // A dropped connection reconnects the same way.
    env.hub.resume();
    expect(env.hub.state.following).toBe(true);
    env.hub.stop();
  });

  it('a device never posts active-workshop when it adopts a workshop', async () => {
    const env = makeHub({ routes: { 'GET /api/workshops/w1': () => ({ body: summaryOf(makeSnapshot()) }) } });
    env.hub.start();
    FakeWebSocket.last.accept(otherWorkshop());
    await flush();
    expect(posts(env.fetchMock.calls, '/api/active-workshop')).toHaveLength(0);
    env.hub.stop();
  });

  it('picking a workshop in onboarding makes it the active one', async () => {
    const user = userEvent.setup();
    const w2 = otherWorkshop();
    const env = makeHub({
      config: { ...LEGACY, workshopId: null, workshopTitle: null, onboarded: false },
      routes: {
        'GET /api/workshops': () => ({ body: [summaryOf(makeSnapshot()), summaryOf(w2)] }),
        'GET /api/clients': () => ({ body: [] }),
        'POST /api/active-workshop': () => ({ body: { workshopId: 'w2', workshopTitle: 'Afternoon cohort' } }),
        'POST /api/pairing-codes': () => ({ body: { code: 'ABCD-EFGH', kind: 'extension', expiresAt: Date.now() + 600_000 } }),
      },
    });
    mount(env.hub);
    await user.click(await screen.findByRole('button', { name: 'Afternoon cohort' }));
    await waitFor(() => expect(posts(env.fetchMock.calls, '/api/active-workshop').map((c) => c.body)).toEqual([{ workshopId: 'w2' }]));
    env.hub.stop();
  });

  it('shows which workshop devices follow, and notes when another workshop is running live', async () => {
    const live = otherWorkshop();
    let active = { workshopId: 'w2', workshopTitle: 'Afternoon cohort' };
    const env = makeHub({
      config: LEGACY,
      routes: {
        'GET /api/active-workshop': () => ({ body: active }),
        'GET /api/workshops/w2': () => ({ body: { ...summaryOf(live), currentSession: { ...live.session, status: 'running' } } }),
        'GET /api/workshops/w1': () => ({ body: summaryOf(makeSnapshot()) }),
        'GET /api/sessions/sess1/snapshot': () => ({ body: makeSnapshot() }),
        'GET /api/clients': () => ({ body: [] }),
      },
    });
    const user = userEvent.setup();
    env.hub.store.set({ live: 'open', following: false }); // w1 was opened here while w2 runs live
    env.hub.applySnapshot(makeSnapshot());
    await env.hub.loadActiveWorkshop();
    mount(env.hub);
    // On Live the line appears only while the devices are somewhere else.
    const line = screen.getByTestId('follow-line');
    expect(line).toHaveTextContent('Your devices follow: Afternoon cohort');
    expect(line).toHaveTextContent(/running live/);

    active = { workshopId: 'w1', workshopTitle: 'Intro to Web Deploys' };
    env.hub.store.set({ activeWorkshop: { ...active, otherIsLive: null } });
    await waitFor(() => expect(screen.queryByTestId('follow-line')).not.toBeInTheDocument());
    // Settings → Devices always says which workshop they follow.
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByTestId('follow-line')).toHaveTextContent('Your devices follow: Intro to Web Deploys');
    expect(screen.getByTestId('follow-line')).not.toHaveTextContent(/running live/);
  });

  it('Settings → Devices marks this device, adds devices and the extension by code, revokes others and signs out only here', async () => {
    const user = userEvent.setup();
    let clients = [
      makeClient(),
      makeClient({ id: 'cl2', kind: 'plugin', label: 'Even G2 phone', lastSeenAt: null }),
      makeClient({ id: 'cl9', kind: 'plugin', label: 'Chrome on Windows' }),
    ];
    const env = makeHub({
      config: { clientId: 'cl9' },
      routes: {
        'GET /api/me': () => ({ body: ME }),
        'POST /api/auth/logout': () => ({ body: { ok: true } }),
        'GET /api/clients': () => ({ body: clients }),
        'POST /api/pairing-codes': (c) => ({ body: { code: 'WXYZ-2345', kind: (c.body as { kind: string }).kind, expiresAt: Date.now() + 600_000 } }),
        'POST /api/clients/cl2/revoke': () => {
          clients = clients.map((c) => (c.id === 'cl2' ? { ...c, revokedAt: Date.now() } : c));
          return { body: { ok: true } };
        },
      },
    });
    env.hub.store.set({ live: 'open' });
    env.hub.applySnapshot(makeSnapshot());
    env.hub.store.set({ activeWorkshop: { workshopId: 'w1', workshopTitle: 'Intro to Web Deploys', otherIsLive: null } });
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('heading', { name: 'Devices' })).toBeInTheDocument();
    expect(screen.getByText('Every device signed in to your account follows whichever workshop you start.')).toBeInTheDocument();
    const table = await screen.findByRole('list', { name: 'Your devices' });
    expect(within(table).getByText(/Last seen never/)).toBeInTheDocument();
    expect(within(table).getByText('Chrome on laptop')).toBeInTheDocument();
    expect(within(table).getByText('Browser extension')).toBeInTheDocument();
    expect(within(table).getByText('Even G2 phone')).toBeInTheDocument();
    expect(within(table).getAllByText('Stagehand app')).toHaveLength(2);
    // This device comes first, is marked, and is not revoked from its own list (Sign out does that).
    const rows = within(table).getAllByTestId('device');
    expect(rows[0]).toHaveTextContent('Chrome on Windows');
    expect(within(rows[0]!).getByTestId('this-device')).toHaveTextContent('This device');
    expect(within(rows[0]!).queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
    expect(within(table).getAllByTestId('this-device')).toHaveLength(1);
    // The account, as the server reports it.
    await waitFor(() => expect(screen.getByTestId('account-email')).toHaveTextContent('teacher@example.com'));

    const add = screen.getByTestId('pair-card-plugin');
    expect(within(add).getByRole('heading', { name: 'Add another device' })).toBeInTheDocument();
    await user.click(within(add).getByRole('button', { name: 'Get a sign-in code' }));
    expect(await within(add).findByText('WXYZ-2345')).toBeInTheDocument();
    expect(within(add).getByText(/Use a code from another device/)).toBeInTheDocument();
    const ext = screen.getByTestId('pair-card-extension');
    expect(within(ext).getByRole('heading', { name: 'Pair the browser extension' })).toBeInTheDocument();
    await user.click(within(ext).getByRole('button', { name: 'Get an extension code' }));
    await waitFor(() => expect(posts(env.fetchMock.calls, '/api/pairing-codes').map((c) => c.body)).toEqual([{ kind: 'plugin' }, { kind: 'extension' }]));
    expect(await within(ext).findByText('http://stagehand.test')).toBeInTheDocument(); // the address the popup asks for

    const row = within(table).getByText('Even G2 phone').closest('li')!;
    await user.click(within(row).getByRole('button', { name: 'Revoke' }));
    await user.click(await screen.findByRole('button', { name: 'Revoke Even G2 phone' }));
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Your devices' })).getByText(/^Revoked/)).toBeInTheDocument());
    expect(env.fetchMock.calls.some((c) => /\/api\/workshops\/[^/]+\/(pairing-codes|clients)/.test(c.url))).toBe(false);

    // Sign out: this device only, after a confirmation.
    expect(screen.getByText(/Signing out affects this device only/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(posts(env.fetchMock.calls, '/api/auth/logout')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Sign out of this device' }));
    await waitFor(() => expect(posts(env.fetchMock.calls, '/api/auth/logout')).toHaveLength(1));
    expect(env.hub.state.config).toMatchObject({ token: null, clientId: null, email: null, onboarded: false });
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    // No leftovers of the old two-product wording anywhere on the way.
    expect(document.body.textContent).not.toMatch(/owner|plugin|dashboard/i);
  });

  it('onboarding ticks the extension step when the account already has one, and never asks to pair the phone', async () => {
    const user = userEvent.setup();
    const env = makeHub({
      config: { ...LEGACY, workshopId: null, workshopTitle: null, onboarded: false },
      routes: {
        'GET /api/workshops': () => ({ body: [summaryOf(makeSnapshot())] }),
        'GET /api/workshops/w1': () => ({ body: summaryOf(makeSnapshot()) }),
        'GET /api/sessions/sess1/snapshot': () => ({ body: makeSnapshot() }),
        'GET /api/clients': () => ({
          body: [
            makeClient({ label: 'Chrome on laptop' }),
            makeClient({ id: 'cl3', label: 'Old Edge', revokedAt: T0 }),
            makeClient({ id: 'cl2', kind: 'plugin', label: 'Lost phone', revokedAt: T0 }),
          ],
        }),
        'POST /api/active-workshop': () => ({ body: { workshopId: 'w1', workshopTitle: 'Intro to Web Deploys' } }),
        'POST /api/pairing-codes': (c) => ({ body: { code: 'PLUG-1234', kind: (c.body as { kind: string }).kind, expiresAt: Date.now() + 600_000 } }),
      },
    });
    mount(env.hub);
    await user.click(await screen.findByRole('button', { name: 'Intro to Web Deploys' }));

    const done = await screen.findByTestId('already-paired-extension');
    expect(done).toHaveTextContent('Already paired: Chrome on laptop');
    expect(done).not.toHaveTextContent('Old Edge');
    const stepper = screen.getByRole('list', { name: 'Setup steps' });
    expect(within(stepper).getByText('Browser extension (optional)').closest('li')).toHaveTextContent('already done');
    expect(posts(env.fetchMock.calls, '/api/pairing-codes')).toHaveLength(0); // no code wasted
    expect(within(stepper).getAllByRole('listitem').map((li) => li.querySelector('h2')?.textContent)).toEqual([
      'Sign in',
      'Choose a workshop',
      'Browser extension (optional)',
      'Check the glasses',
      'Start',
    ]);

    // Straight on to the glasses check: there is no step for pairing the phone.
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByTestId('glasses-confirmation')).toBeInTheDocument();
    expect(posts(env.fetchMock.calls, '/api/pairing-codes')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('button', { name: 'Open live view' })).toBeInTheDocument();
    env.hub.stop();
  });
});
