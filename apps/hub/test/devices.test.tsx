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

const OWNER = { token: 'owner_token_0123456789', role: 'owner' as const };

beforeEach(() => {
  FakeWebSocket.reset();
  localStorage.clear();
});
afterEach(() => cleanup());

describe('plugin follows the active workshop', () => {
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

  it('a plugin whose stored workshop is stale looks up the active one over HTTP', async () => {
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

  it('no_workshop shows a calm waiting state on the phone and the glasses, then follows the first workshop', async () => {
    const env = makeHub({
      config: { workshopId: null, workshopTitle: null },
      routes: { 'GET /api/active-workshop': () => ({ body: { workshopId: null, workshopTitle: null } }) },
    });
    expect(env.hub.isReady()).toBe(true); // plugins need no workshop of their own
    env.hub.store.set({ bridgeMode: 'none' });
    const rt = mount(env.hub, true)!;
    env.hub.start();
    const ws = FakeWebSocket.last;
    ws.serverOpen();
    expect(ws.sent[0]).toMatchObject({ type: 'hello', workshopId: '' });
    ws.serverSend({ type: 'ready', serverTime: T0, clientTime: Date.now(), kind: 'plugin' });
    ws.serverSend({ type: 'no_workshop', message: 'No workshop yet. Create or import one in the dashboard.' });
    await flush();
    expect(env.hub.state.noWorkshop).toBe(true);
    expect(await screen.findByText('Waiting for a workshop')).toBeInTheDocument();
    expect(screen.getByText(/Create or import one on your computer/)).toBeInTheDocument();
    expect(screen.getByText('No workshop yet')).toBeInTheDocument();
    const page = rt.controller.currentPage();
    expect(page.kind).toBe('connecting');
    expect(page.body).toContain('Waiting for a workshop');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    ws.serverSend({ type: 'snapshot', snapshot: otherWorkshop() });
    await flush();
    expect(env.hub.state.noWorkshop).toBe(false);
    expect(env.hub.state.config.workshopId).toBe('w2');
    expect(rt.controller.currentPage().kind).toBe('home');
    await waitFor(() => expect(screen.queryByText('Waiting for a workshop')).not.toBeInTheDocument());
    rt.dispose();
    env.hub.stop();
  });

  it('?pair= works when the owner has no workshop yet', async () => {
    const env = makeHub({
      config: { serverUrl: '', token: null, role: null, workshopId: null, workshopTitle: null, onboarded: false },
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
    expect(env.hub.state.config).toMatchObject({ role: 'plugin', token: 'plugin_tok_123456', workshopId: null, onboarded: true });
    expect(env.hub.isReady()).toBe(true);
    expect(env.hub.state.notice?.text).toMatch(/Waiting for a workshop/);
    await waitFor(() => expect(env.hub.state.noWorkshop).toBe(true));
    env.hub.stop();
  });
});

describe('owner dashboard', () => {
  it('switching workshops posts /api/active-workshop so devices follow; failures are reported', async () => {
    let fail = false;
    const env = makeHub({
      config: OWNER,
      routes: {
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

    env.hub.updateConfig({ onboarded: true }); // no workshop change → no post
    await flush();
    expect(posts(env.fetchMock.calls, '/api/active-workshop')).toHaveLength(1);

    fail = true;
    env.hub.updateConfig({ workshopId: 'w3', workshopTitle: 'Evening' });
    await flush();
    expect(env.hub.state.notice).toMatchObject({ tone: 'error' });
    expect(env.hub.state.notice?.text).toMatch(/could not be switched to “Evening”/);
    env.hub.stop();
  });

  it('a phone never posts active-workshop when it adopts a workshop', async () => {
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
      config: { ...OWNER, workshopId: null, workshopTitle: null, onboarded: false },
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
      config: OWNER,
      routes: {
        'GET /api/active-workshop': () => ({ body: active }),
        'GET /api/workshops/w2': () => ({ body: { ...summaryOf(live), currentSession: { ...live.session, status: 'running' } } }),
        'GET /api/workshops/w1': () => ({ body: summaryOf(makeSnapshot()) }),
        'GET /api/sessions/sess1/snapshot': () => ({ body: makeSnapshot() }),
        'GET /api/clients': () => ({ body: [] }),
      },
    });
    const user = userEvent.setup();
    env.hub.store.set({ live: 'open' });
    env.hub.applySnapshot(makeSnapshot());
    await env.hub.loadActiveWorkshop();
    mount(env.hub);
    // On Live the line appears only while the devices are somewhere else.
    const line = screen.getByTestId('follow-line');
    expect(line).toHaveTextContent('Your extension and phone follow: Afternoon cohort');
    expect(line).toHaveTextContent(/running live/);

    active = { workshopId: 'w1', workshopTitle: 'Intro to Web Deploys' };
    env.hub.store.set({ activeWorkshop: { ...active, otherIsLive: null } });
    await waitFor(() => expect(screen.queryByTestId('follow-line')).not.toBeInTheDocument());
    // Settings → Devices always says which workshop they follow.
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByTestId('follow-line')).toHaveTextContent('Your extension and phone follow: Intro to Web Deploys');
    expect(screen.getByTestId('follow-line')).not.toHaveTextContent(/running live/);
  });

  it('Settings → Devices uses the account endpoints and lists devices with kind, label, last seen and revoke', async () => {
    const user = userEvent.setup();
    let clients = [makeClient(), makeClient({ id: 'cl2', kind: 'plugin', label: 'Even G2 phone', lastSeenAt: null })];
    const env = makeHub({
      config: OWNER,
      routes: {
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
    expect(screen.getByText('Pair once. Devices follow whichever workshop you start.')).toBeInTheDocument();
    const table = await screen.findByRole('list', { name: 'Paired devices' });
    expect(within(table).getByText(/Last seen never/)).toBeInTheDocument();
    expect(within(table).getByText('Chrome on laptop')).toBeInTheDocument();
    expect(within(table).getByText('Chat-capture extension')).toBeInTheDocument();
    expect(within(table).getByText('Even G2 phone')).toBeInTheDocument();
    expect(within(table).getByText('Even Hub phone plugin')).toBeInTheDocument();

    await user.click(within(screen.getByTestId('pair-card-plugin')).getByRole('button', { name: 'Generate pairing code' }));
    expect(await screen.findByText('WXYZ-2345')).toBeInTheDocument();
    expect(posts(env.fetchMock.calls, '/api/pairing-codes').map((c) => c.body)).toEqual([{ kind: 'plugin' }]);

    const row = within(table).getByText('Even G2 phone').closest('li')!;
    await user.click(within(row).getByRole('button', { name: 'Revoke' }));
    await user.click(await screen.findByRole('button', { name: 'Revoke Even G2 phone' }));
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Paired devices' })).getByText(/^Revoked/)).toBeInTheDocument());
    expect(env.fetchMock.calls.some((c) => /\/api\/workshops\/[^/]+\/(pairing-codes|clients)/.test(c.url))).toBe(false);
  });

  it('onboarding marks pairing steps done when the account already has a device of that kind', async () => {
    const user = userEvent.setup();
    const env = makeHub({
      config: { ...OWNER, workshopId: null, workshopTitle: null, onboarded: false },
      routes: {
        'GET /api/workshops': () => ({ body: [summaryOf(makeSnapshot())] }),
        'GET /api/workshops/w1': () => ({ body: summaryOf(makeSnapshot()) }),
        'GET /api/sessions/sess1/snapshot': () => ({ body: makeSnapshot() }),
        'GET /api/clients': () => ({
          body: [
            makeClient({ label: 'Chrome on laptop' }),
            makeClient({ id: 'cl3', label: 'Old Edge', revokedAt: T0 }),
            // A revoked phone does not count: the phone step still offers a code.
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
    expect(within(stepper).getByText('Pair the extension').closest('li')).toHaveTextContent('✓');
    expect(posts(env.fetchMock.calls, '/api/pairing-codes')).toHaveLength(0); // no code wasted

    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('PLUG-1234')).toBeInTheDocument();
    expect(posts(env.fetchMock.calls, '/api/pairing-codes').map((c) => c.body)).toEqual([{ kind: 'plugin' }]);
    expect(screen.queryByTestId('already-paired-plugin')).not.toBeInTheDocument();
    env.hub.stop();
  });
});
