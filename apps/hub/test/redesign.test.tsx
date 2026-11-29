import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GlassesStatus, Snapshot } from '@stagehand/shared';
import { App } from '../src/App';
import { allStatuses, chipText, materialsStatus, summariseStatuses } from '../src/status';
import { HubProvider } from '../src/store/context';
import type { Hub } from '../src/store/hub';
import { FakeWebSocket, T0, makeClient, makeHub, makeSnapshot, type Route } from './helpers';

/** A sign-in from before devices had rows; it has the same rights as any other. */
const OWNER = { clientId: null, token: 'owner_tok_0123456789' };

function mount(hub: Hub) {
  return render(
    <HubProvider hub={hub}>
      <App runtime={null} />
    </HubProvider>,
  );
}

function liveHub(snapshot: Snapshot, routes: Record<string, Route> = {}, config = {}) {
  const env = makeHub({
    config,
    routes: {
      'GET /api/sessions/sess1/snapshot': () => ({ body: snapshot }),
      'GET /api/workshops/w1': () => ({ body: { workshop: snapshot.workshop, currentSession: snapshot.session, clients: [] } }),
      ...routes,
    },
  });
  env.hub.store.set({ live: 'open' });
  env.hub.applySnapshot(snapshot);
  return env;
}

const capturing: Snapshot['status']['capture'] = [
  {
    clientId: 'c1',
    label: 'Chrome',
    platform: 'meet',
    state: 'capturing',
    detail: '',
    lastHeartbeatAt: T0,
    lastMessageObservedAt: T0,
    bufferedCount: 0,
    droppedCount: 0,
    skippedPrivate: 0,
    skippedAmbiguous: 0,
    stale: false,
  },
];

const sdkGlasses: GlassesStatus = {
  renderMode: 'sdk',
  bridge: true,
  connectType: 'connected',
  model: 'g2',
  batteryLevel: 80,
  isWearing: true,
  lastRenderAt: T0,
  lastRenderOk: true,
  lastRenderedAlertId: null,
};

const withStatus = (over: Partial<Snapshot['status']>, rest: Partial<Snapshot> = {}): Snapshot => {
  const s = makeSnapshot(rest);
  return { ...s, status: { ...s.status, ...over } };
};

const phone = (glasses: GlassesStatus | null, connected = true): Snapshot['status']['plugins'] => [{ clientId: 'p1', label: 'Phone', connected, lastSeenAt: T0, glasses }];

beforeEach(() => {
  FakeWebSocket.reset();
  localStorage.clear();
});
afterEach(() => cleanup());

describe('status line', () => {
  it('says "All set" in one quiet line when chat, server, AI, phone and glasses are fine', async () => {
    const user = userEvent.setup();
    const env = liveHub(withStatus({ capture: capturing, plugins: phone(sdkGlasses) }));
    mount(env.hub);
    const summary = screen.getByTestId('status-summary');
    expect(summary).toHaveTextContent('All set');
    expect(summary).toHaveTextContent('Chat live, glasses on');
    expect(screen.queryByTestId(/^chip-/)).toBeNull();
    expect(screen.getByTestId('status-spoken')).toHaveTextContent('All set. Chat live, glasses on.');

    // The full six-item detail is one press away, with the same labels as before.
    const details = summary.closest('details')!;
    expect(details).not.toHaveAttribute('open');
    await user.click(summary);
    expect(details).toHaveAttribute('open');
    const list = screen.getByRole('list', { name: 'System status' });
    expect(within(list).getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual([
      'status-capture',
      'status-backend',
      'status-ai',
      'status-plugin',
      'status-glasses',
      'status-materials',
    ]);
    expect(screen.getByTestId('status-glasses')).toHaveTextContent('Rendering');
    expect(screen.getByTestId('status-glasses')).toHaveTextContent('Rendered through the Even SDK on G2.');
    expect(screen.getByTestId('status-capture')).toHaveTextContent('Chat capture');
  });

  it('shows only the items that need attention as chips', () => {
    const s = withStatus({ ai: { ...makeSnapshot().status.ai, mode: 'fallback', reason: 'timeout' }, plugins: phone({ ...sdkGlasses, renderMode: 'preview', bridge: false }) });
    const env = liveHub(s);
    mount(env.hub);
    const summary = screen.getByTestId('status-summary');
    expect(summary).not.toHaveTextContent('All set');
    expect(screen.getByTestId('chip-capture')).toHaveTextContent('Chat: not connected');
    expect(screen.getByTestId('chip-ai')).toHaveTextContent('AI: rules only');
    // A browser preview never counts as the glasses rendering.
    expect(screen.getByTestId('chip-glasses')).toHaveTextContent('Glasses: preview only');
    expect(screen.queryByTestId('chip-backend')).toBeNull();
    // A browser that is signed in is not the phone: only the app inside the Even app drives the glasses.
    expect(screen.getByTestId('chip-plugin')).toHaveTextContent('Phone: not open');
    expect(screen.queryByTestId('chip-materials')).toBeNull(); // informational only
    expect(screen.getByTestId('chip-ai').className).toContain('chip-warn');
    expect(screen.getByTestId('status-spoken')).toHaveTextContent(/^Needs attention: /);
  });

  it('a phone that is not open gets one chip; the unconfirmed glasses are implied by it', () => {
    const env = liveHub(withStatus({ capture: capturing }));
    mount(env.hub);
    expect(screen.getByTestId('chip-plugin')).toHaveTextContent('Phone: not open');
    expect(screen.getByTestId('status-plugin')).toHaveTextContent('Open Stagehand in the Even app on your phone to drive the glasses.');
    expect(screen.queryByTestId('chip-glasses')).toBeNull();
    expect(screen.queryByTestId('chip-capture')).toBeNull();
    expect(screen.getByTestId('status-glasses')).toHaveTextContent('Not confirmed'); // still honest in the detail
  });

  it('summariseStatuses orders by severity and words chips compactly', () => {
    const env = liveHub(withStatus({ capture: [{ ...capturing[0]!, stale: true }], plugins: phone(null) }, { context: { status: 'failed', sourceCount: 1, updatedAt: T0 } }));
    const st = env.hub.state;
    const sum = summariseStatuses([...allStatuses(st), materialsStatus(st.snapshot)]);
    expect(sum.allSet).toBe(false);
    expect(sum.worst).toBe('error');
    expect(sum.attention.map(chipText)).toEqual(['Chat: stale', 'Materials: not ready', 'Phone: not open']);
    // A phone that reported through the Even app and then went away is "offline", not "not open".
    const away = liveHub(withStatus({ capture: capturing, plugins: phone(sdkGlasses, false) })).hub.state;
    expect(summariseStatuses(allStatuses(away)).attention.map(chipText)).toEqual(['Phone: offline']);

    const fine = liveHub(withStatus({ capture: capturing, plugins: phone(sdkGlasses) })).hub.state;
    expect(summariseStatuses([...allStatuses(fine), materialsStatus(fine.snapshot)])).toMatchObject({ allSet: true, worst: 'ok', attention: [] });
    // SDK bridge present but the last render failed: never "all set".
    const failed = liveHub(withStatus({ capture: capturing, plugins: phone({ ...sdkGlasses, lastRenderOk: false }) })).hub.state;
    expect(summariseStatuses(allStatuses(failed)).attention.map(chipText)).toEqual(['Glasses: render failed']);
  });
});

describe('navigation', () => {
  it('has the same four tabs on every signed-in device, with aria-current on the active one, and Settings behind the header', async () => {
    const user = userEvent.setup();
    const names = () => within(screen.getByRole('navigation', { name: 'Tabs' })).getAllByRole('button').map((b) => b.textContent);
    mount(liveHub(makeSnapshot(), { 'GET /api/workshops': () => ({ body: [] }) }, OWNER).hub);
    expect(names()).toEqual(['Live', 'Questions', 'Materials', 'Calendar']);
    expect(screen.getByRole('button', { name: 'Live' })).toHaveAttribute('aria-current', 'page');
    await user.click(screen.getByRole('button', { name: 'Materials' }));
    expect(screen.getByRole('button', { name: 'Materials' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Live' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('heading', { level: 1, name: 'Materials' })).toBeInTheDocument();
    // Settings opens from the header, replaces the tabs with a way back, and returns to the tab it came from.
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Tabs' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('button', { name: 'Materials' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { level: 1, name: 'Materials' })).toBeInTheDocument();
    cleanup();
    mount(liveHub(makeSnapshot()).hub);
    expect(names()).toEqual(['Live', 'Questions', 'Materials', 'Calendar']);
  });

  it('has the workshop as the header title; a tap opens the list of workshops in a sheet', async () => {
    const user = userEvent.setup();
    const snap = makeSnapshot();
    const other = { ...snap.workshop, id: 'w-other', title: 'Deploying with Docker' };
    const { hub } = liveHub(snap, { 'GET /api/workshops': () => ({ body: [{ workshop: snap.workshop, currentSession: snap.session, clients: [] }, { workshop: other, currentSession: null, clients: [] }] }), 'GET /api/workshops/w-other': () => ({ body: { workshop: other, currentSession: null, clients: [] } }) }, OWNER);
    mount(hub);
    const title = await screen.findByRole('button', { name: `Workshop: ${snap.workshop.title}` });
    await user.click(title);
    const sheet = await screen.findByRole('dialog', { name: 'Workshops' });
    const rows = await within(sheet).findAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining(snap.workshop.title), expect.stringContaining('Deploying with Docker')]);
    expect(within(rows[0]!).getByRole('button')).toHaveAttribute('aria-current', 'true');
    expect(within(sheet).getByRole('button', { name: 'New workshop or calendar import' })).toBeInTheDocument();
    // Escape closes it without changing anything; picking a row switches the workshop.
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(hub.state.config.workshopId).toBe(snap.workshop.id);
    await user.click(title);
    await user.click(within(await screen.findByRole('dialog', { name: 'Workshops' })).getByRole('button', { name: /Deploying with Docker/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(hub.state.config.workshopTitle).toBe('Deploying with Docker');
  });

  it('asks again in a sheet before a destructive action, and Cancel leaves everything as it was', async () => {
    const user = userEvent.setup();
    const { hub } = liveHub(makeSnapshot(), { 'GET /api/workshops': () => ({ body: [] }), 'GET /api/clients': () => ({ body: [] }) }, OWNER);
    mount(hub);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    await user.click(await screen.findByRole('button', { name: 'Sign out' }));
    const sheet = screen.getByRole('alertdialog', { name: 'Sign out?' });
    expect(sheet).toHaveAccessibleDescription('This device only. Your other devices stay signed in.');
    expect(within(sheet).getAllByRole('button').map((b) => b.textContent)).toEqual(['Sign out of this device', 'Cancel']);
    await user.click(within(sheet).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(hub.state.config.token).toBe(OWNER.token);
  });
});

describe('settings', () => {
  const patchRoute = (onPatch: (body: unknown) => { status?: number; body?: unknown } | void) => {
    const s = makeSnapshot();
    return {
      'PATCH /api/workshops/w1': (c: { body: unknown }) => onPatch(c.body) ?? { body: { workshop: { ...s.workshop, revision: 4 }, currentSession: s.session, clients: [] } },
    } as Record<string, Route>;
  };

  it('autosaves a sensitivity number after a short pause, as one request', async () => {
    const user = userEvent.setup();
    const patches: unknown[] = [];
    const env = liveHub(makeSnapshot(), patchRoute((b) => void patches.push(b)));
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    // Sentence rows: "Alert when [2] people report it within [45] seconds."
    const people = screen.getByRole('textbox', { name: 'Audio, video or screen problems: people' });
    const seconds = screen.getByRole('textbox', { name: 'Audio, video or screen problems: seconds' });
    expect(people.closest('li')).toHaveTextContent('Audio, video or screen problems');
    expect(people.closest('p')).toHaveTextContent(/Alert when\s+people report it within\s+seconds\./);
    expect(screen.getByRole('textbox', { name: 'Quiet after Dismiss: seconds' })).toBeInTheDocument();
    await user.clear(seconds);
    await user.type(seconds, '90');
    expect(patches).toHaveLength(0); // debounced, not per keystroke
    await waitFor(() => expect(patches).toHaveLength(1), { timeout: 3000 });
    expect(patches[0]).toMatchObject({ expectedRevision: 3, settings: { sessionProblemWindowSec: 90, sessionProblemMinAuthors: Number((people as HTMLInputElement).value) } });
    await waitFor(() => expect(screen.getByTestId('save-state')).toHaveTextContent('Saved'));

    // The next change builds on the revision the server returned.
    await user.click(screen.getByRole('switch', { name: 'Show single questions on the glasses' }));
    await waitFor(() => expect(patches).toHaveLength(2), { timeout: 3000 });
    expect(patches[1]).toMatchObject({ expectedRevision: 4, settings: { ordinaryQuestionsOnGlasses: true, sessionProblemWindowSec: 90 } });
  });

  it('does not save an out-of-range value and says what is allowed', async () => {
    const user = userEvent.setup();
    const patches: unknown[] = [];
    const env = liveHub(makeSnapshot(), patchRoute((b) => void patches.push(b)));
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const people = screen.getByRole('textbox', { name: 'Shared blockers: people' });
    await user.clear(people);
    await user.type(people, '1');
    expect(await screen.findByText('Shared blockers: people. Whole number from 2 to 50.')).toBeInTheDocument();
    expect(people).toHaveAttribute('aria-invalid', 'true');
    await new Promise((r) => setTimeout(r, 900));
    expect(patches).toHaveLength(0);
    expect(screen.getByTestId('save-state')).toHaveTextContent('Not saved yet');
    await user.type(people, '0'); // 10
    await waitFor(() => expect(patches).toHaveLength(1), { timeout: 3000 });
    expect(patches[0]).toMatchObject({ settings: { blockerMinAuthors: 10 } });
    expect(screen.queryByText(/Whole number from/)).toBeNull();
  });

  it('reports a conflict instead of retrying, and reloads the latest values on request', async () => {
    const user = userEvent.setup();
    let calls = 0;
    const env = liveHub(
      makeSnapshot(),
      patchRoute(() => {
        calls += 1;
        return { status: 409, body: { error: 'revision_conflict', message: 'Workshop was modified' } };
      }),
    );
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    const ai = screen.getByRole('switch', { name: 'Use AI to group messages' });
    await user.click(ai);
    expect(ai).not.toBeChecked();
    expect(await screen.findByText(/Settings were changed elsewhere/, undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByTestId('save-state')).toHaveTextContent('Not saved');
    await new Promise((r) => setTimeout(r, 900));
    expect(calls).toBe(1); // no retry loop
    await user.click(screen.getByRole('button', { name: 'Reload settings' }));
    expect(ai).toBeChecked();
    expect(screen.queryByText(/Settings were changed elsewhere/)).toBeNull();
  });

  it('Devices and Data are inside Settings, with confirmed deletes', async () => {
    const user = userEvent.setup();
    const deleted: string[] = [];
    const env = liveHub(
      makeSnapshot({ messageCount: 42 }),
      {
        'GET /api/clients': () => ({ body: [makeClient()] }),
        'GET /api/workshops': () => ({ body: [] }),
        'DELETE /api/sessions/sess1/messages': (c) => {
          deleted.push(c.url);
          return { body: { ok: true, deleted: 42 } };
        },
      },
      OWNER,
    );
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['AI', 'Alerts', 'Devices', 'Data', 'This device']);
    expect(screen.getByTestId('pair-card-extension')).toBeInTheDocument();
    expect(screen.getByTestId('pair-card-plugin')).toBeInTheDocument();
    expect(await screen.findByText('Chrome on laptop')).toBeInTheDocument();
    expect(screen.getByTestId('message-count')).toHaveTextContent('This run holds 42 chat messages.');
    expect(screen.getByRole('button', { name: 'Delete workshop' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Delete chat messages' }));
    expect(deleted).toHaveLength(0); // needs confirmation
    await user.click(screen.getByRole('button', { name: 'Delete all chat messages' }));
    await waitFor(() => expect(deleted).toHaveLength(1));
    expect(await screen.findByText('Chat messages for this run were deleted.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    env.hub.stop();
  });

  it('a phone gets the whole of Settings: there is no restricted view', async () => {
    const user = userEvent.setup();
    const env = liveHub(makeSnapshot(), { 'GET /api/clients': () => ({ body: [makeClient({ id: 'cl1', kind: 'plugin', label: 'Phone (Even app)' })] }) });
    env.hub.store.set({ bridgeMode: 'sdk' });
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['AI', 'Alerts', 'Devices', 'Data', 'This device']);
    expect(screen.getByTestId('pair-card-plugin')).toBeInTheDocument();
    expect(screen.getByTestId('pair-card-extension')).toBeInTheDocument();
    expect(await screen.findByTestId('this-device')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete chat messages' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete workshop' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
    expect(screen.getByTestId('account-email')).toHaveTextContent('Signed in with a code (no Google account)');
    expect(document.body.textContent).not.toMatch(/owner|plugin|dashboard|unpair/i);
  });

  it('Devices stays reachable when the open workshop has no run', async () => {
    const user = userEvent.setup();
    const env = makeHub({ config: OWNER, routes: { 'GET /api/clients': () => ({ body: [makeClient()] }), 'GET /api/workshops': () => ({ body: [] }) } });
    env.hub.store.set({ live: 'open', noSession: true });
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(['Devices', 'This device']);
    expect(screen.getByText('No active run for this workshop')).toBeInTheDocument();
    expect(await screen.findByText('Chrome on laptop')).toBeInTheDocument();
  });
});

describe('onboarding', () => {
  const fresh = { token: null, clientId: null, workshopId: null, workshopTitle: null, onboarded: false };
  const health = { ok: true, version: '0.1.0', time: T0, ai: { mode: 'ai', provider: 'anthropic', model: null } };
  const codesOnly = { 'GET /api/auth/methods': () => ({ body: { google: false, setupCode: true } }) };
  afterEach(() => vi.unstubAllEnvs());

  it('skips the server step when the app is served by a Stagehand server that answers', async () => {
    const user = userEvent.setup();
    const env = makeHub({ config: { ...fresh, serverUrl: location.origin }, routes: { 'GET /api/health': () => ({ body: health }), ...codesOnly } });
    env.hub.store.set({ bridgeMode: 'none' });
    mount(env.hub);
    // Straight to sign-in, without pressing anything.
    expect(await screen.findByLabelText('Setup code')).toBeInTheDocument();
    expect(env.fetchMock.calls.map((c) => c.url)).toEqual([`${location.origin}/api/health`, `${location.origin}/api/auth/methods`]);
    expect(screen.queryByLabelText('Stagehand server address')).toBeNull();
    // The server is not even a step: setup starts at signing in.
    const steps = screen.getByRole('list', { name: 'Setup steps' });
    expect(within(steps).queryByText('Server')).toBeNull();
    const signIn = within(steps).getByRole('heading', { name: 'Sign in' }).closest('li')!;
    expect(signIn).toHaveAttribute('aria-current', 'step');
    expect(signIn).toHaveTextContent(/^1/);

    // The server address is still reachable, as a small link for development.
    await user.click(screen.getByRole('button', { name: 'Change server' }));
    expect(screen.getByLabelText('Stagehand server address')).toHaveValue(location.origin);
    expect(screen.queryByLabelText('Setup code')).toBeNull();
  });

  it('never asks for the server in a package that has its address built in', async () => {
    vi.stubEnv('VITE_DEFAULT_SERVER_URL', 'https://stagehand.example.com/');
    const env = makeHub({ config: { ...fresh, serverUrl: 'https://stagehand.example.com' }, routes: codesOnly });
    env.hub.store.set({ bridgeMode: 'sdk' });
    mount(env.hub);
    expect(await screen.findByLabelText('Setup code')).toBeInTheDocument();
    // Not even a health check first: the sign-in options are the first request.
    expect(env.fetchMock.calls.map((c) => c.url)).toEqual(['https://stagehand.example.com/api/auth/methods']);
    expect(screen.queryByLabelText('Stagehand server address')).toBeNull();
    expect(within(screen.getByRole('list', { name: 'Setup steps' })).queryByText('Server')).toBeNull();
    expect(screen.getByRole('button', { name: 'Change server' })).toBeInTheDocument();
  });

  it('says so when the built-in server does not answer, with a way to retry', async () => {
    vi.stubEnv('VITE_DEFAULT_SERVER_URL', 'https://stagehand.example.com');
    let up = false;
    const env = makeHub({
      config: { ...fresh, serverUrl: 'https://stagehand.example.com' },
      routes: { 'GET /api/auth/methods': () => (up ? { body: { google: true, setupCode: true } } : 'network-error') },
    });
    const user = userEvent.setup();
    mount(env.hub);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Cannot reach the server at https:\/\/stagehand.example.com/);
    up = true;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Continue with Google' })).toBeInTheDocument();
  });

  it('asks for the server when the same origin does not answer, or when the server is elsewhere', async () => {
    const down = makeHub({ config: { ...fresh, serverUrl: location.origin }, routes: { 'GET /api/health': () => 'network-error' } });
    mount(down.hub);
    expect(await screen.findByLabelText('Stagehand server address')).toHaveValue(location.origin);
    expect(screen.queryByLabelText('Setup code')).toBeNull();
    cleanup();

    const elsewhere = makeHub({ config: { ...fresh, serverUrl: 'http://pc.lan:8787' }, routes: { 'GET /api/health': () => ({ body: health }) } });
    mount(elsewhere.hub);
    expect(screen.getByLabelText('Stagehand server address')).toHaveValue('http://pc.lan:8787');
    await new Promise((r) => setTimeout(r, 50));
    expect(elsewhere.fetchMock.calls).toHaveLength(0); // nothing is probed until Connect is pressed
  });

  it('the last two steps show the checks, then one way forward', async () => {
    const user = userEvent.setup();
    const env = liveHub(makeSnapshot(), { 'POST /api/sessions/sess1/actions': () => ({ body: { ok: true, duplicate: false, snapshot: makeSnapshot() } }) }, { onboarded: false });
    mount(env.hub);
    expect(screen.getByRole('heading', { name: 'Check the glasses' })).toBeInTheDocument();
    expect(screen.getByTestId('check-backend')).toHaveTextContent('Online');
    // The AI disclosure stays in onboarding.
    expect(screen.getByText(/Anthropic's Claude \(the configured AI provider\)/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('heading', { name: 'Start' }).closest('li')).toHaveAttribute('aria-current', 'step');
    expect(screen.getByTestId('start-summary')).toHaveTextContent('Ready: Intro to Web Deploys');
    await user.click(screen.getByRole('button', { name: 'Start workshop' }));
    await waitFor(() => expect(env.hub.state.config.onboarded).toBe(true));
    expect(env.fetchMock.calls.find((c) => c.url.endsWith('/actions'))!.body).toMatchObject({ type: 'start' });
  });
});
