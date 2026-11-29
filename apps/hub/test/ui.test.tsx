import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SessionAction, Snapshot } from '@stagehand/shared';
import { App } from '../src/App';
import { HubProvider } from '../src/store/context';
import type { Hub } from '../src/store/hub';
import { applyLaunchParams } from '../src/launchParams';
import { startPreviewGlasses } from '../src/glasses/runtime';
import { FakeWebSocket, T0, makeAlert, makeHub, makeQuestion, makeSnapshot, type Call, type Route } from './helpers';

const running = (over: Partial<Snapshot> = {}) =>
  makeSnapshot(over, {
    status: 'running',
    timer: {
      startedAt: Date.now() - 60_000,
      endedAt: null,
      pauses: [],
      workshopExtensionSec: 0,
      sectionExtensionsSec: {},
      currentSectionIndex: 1,
      sectionLog: [
        { index: 0, atActiveMs: 0 },
        { index: 1, atActiveMs: 30_000 },
      ],
      firedMilestones: [],
    },
  });

const liveCapture: Snapshot['status']['capture'] = [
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

function mount(hub: Hub, withPreview = false) {
  const rt = withPreview ? startPreviewGlasses(hub, 0) : null;
  const r = render(
    <HubProvider hub={hub}>
      <App runtime={rt} />
    </HubProvider>,
  );
  return { ...r, rt };
}

function actions(calls: Call[]): SessionAction[] {
  return calls.filter((c) => c.url.endsWith('/actions')).map((c) => c.body as SessionAction);
}

function liveHub(snapshot: Snapshot, routes: Record<string, Route> = {}, config = {}) {
  let current = snapshot;
  const env = makeHub({
    config,
    routes: {
      'POST /api/sessions/sess1/actions': () => ({ body: { ok: true, duplicate: false, snapshot: current } }),
      'GET /api/sessions/sess1/snapshot': () => ({ body: current }),
      ...routes,
    },
  });
  env.hub.store.set({ live: 'open' });
  env.hub.applySnapshot(snapshot);
  return { ...env, set: (s: Snapshot) => ((current = s), env.hub.applySnapshot(s)) };
}

beforeEach(() => {
  FakeWebSocket.reset();
  localStorage.clear();
});
afterEach(() => cleanup());

describe('onboarding', () => {
  it('validates the server URL, checks health, signs in with a setup code and reaches workshop creation', async () => {
    const user = userEvent.setup();
    const { hub, fetchMock } = makeHub({
      config: { serverUrl: '', token: null, clientId: null, workshopId: null, onboarded: false },
      routes: {
        'GET /api/health': () => ({ body: { ok: true, version: '0.1.0', time: T0, ai: { mode: 'fallback', provider: 'anthropic', model: null } } }),
        'GET /api/auth/methods': () => ({ body: { google: false, setupCode: true } }),
        'POST /api/auth/setup-code': (c) =>
          (c.body as { code: string }).code === 'ABCD-EFGHJK'
            ? { body: { token: 'app_token_123456', clientId: 'cl7', kind: 'plugin', ownerId: 'o1', email: null, workshopId: null, workshopTitle: null, expiresAt: T0 + 1e9 } }
            : { status: 401, body: { error: 'invalid_code', message: 'That code is not valid.' } },
        'GET /api/workshops': () => ({ body: [] }),
      },
    });
    hub.store.set({ bridgeMode: 'none' });
    mount(hub);
    const url = screen.getByLabelText('Stagehand server address');
    await user.clear(url);
    await user.type(url, 'ftp://nope');
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText(/Enter a server address like/)).toBeInTheDocument();

    await user.clear(url);
    await user.type(url, '192.168.1.20:8787/');
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    // A successful check moves on by itself: one action per step.
    const code = await screen.findByLabelText('Setup code');
    expect(fetchMock.calls[0]!.url).toBe('http://192.168.1.20:8787/api/health');
    expect(hub.state.config.serverUrl).toBe('http://192.168.1.20:8787');
    expect(screen.getByText('http://192.168.1.20:8787')).toBeInTheDocument();
    await user.type(code, 'WRONG-CODE');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(/not authorised|not valid/i)).toBeInTheDocument();
    await user.clear(code);
    await user.type(code, 'ABCD-EFGHJK');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('button', { name: 'Create workshop' })).toBeInTheDocument();
    expect(hub.state.config).toMatchObject({ token: 'app_token_123456', clientId: 'cl7', email: null });
    // The setup code is redeemed into a device of its own (not the older token without a device).
    const redeem = fetchMock.calls.filter((c) => c.url.endsWith('/api/auth/setup-code'));
    expect(redeem.at(-1)!.body).toEqual({ code: 'ABCD-EFGHJK', label: expect.stringMatching(/\S/) });
    expect(fetchMock.calls.some((c) => c.url.endsWith('/api/auth/owner-login'))).toBe(false);
    expect(document.body.textContent).not.toMatch(/owner|plugin|dashboard/i);
    hub.stop();
  });

  it('shows a clear error when the server is unreachable', async () => {
    const user = userEvent.setup();
    const { hub } = makeHub({
      config: { serverUrl: '', token: null, clientId: null, workshopId: null, onboarded: false },
      routes: { 'GET /api/health': () => 'network-error' },
    });
    mount(hub);
    await user.type(screen.getByLabelText('Stagehand server address'), 'http://10.0.0.5:8787');
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Cannot reach the server at http:\/\/10.0.0.5:8787/);
  });

  it('signs in with a code from another device, and goes straight to the glasses check when the account has a workshop', async () => {
    const user = userEvent.setup();
    const { hub, fetchMock } = makeHub({
      config: { serverUrl: 'http://pc.lan:8787', token: null, clientId: null, workshopId: null, onboarded: false },
      routes: {
        'GET /api/health': () => ({ body: { ok: true, version: '0.1.0', time: T0 } }),
        'GET /api/auth/methods': () => ({ body: { google: true, setupCode: true } }),
        'POST /api/pair': () => ({ body: { token: 'plugin_tok_123456', clientId: 'cl1', kind: 'plugin', workshopId: 'w1', workshopTitle: 'Intro', expiresAt: T0 + 1e9 } }),
        'GET /api/workshops/w1': () => ({ body: { workshop: makeSnapshot().workshop, currentSession: makeSnapshot().session, clients: [] } }),
        'GET /api/sessions/sess1/snapshot': () => ({ body: makeSnapshot() }),
      },
    });
    hub.store.set({ bridgeMode: 'sdk' });
    mount(hub);
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    // Google is the main way in; the codes are the small alternatives under it.
    expect(await screen.findByRole('button', { name: 'Continue with Google' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use a setup code' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Use a code from another device' }));
    expect(screen.queryByRole('button', { name: 'Continue with Google' })).toBeNull();
    await user.type(screen.getByLabelText('Code from another device'), 'abc');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Codes are at least 6 characters.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Code from another device'), 'D-EFGH');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByTestId('check-glasses')).toBeInTheDocument();
    const pair = fetchMock.calls.find((c) => c.url.endsWith('/api/pair'))!;
    expect(pair.body).toEqual({ code: 'abcD-EFGH', kind: 'plugin', label: 'Phone (Even app)' });
    expect(hub.state.config).toMatchObject({ token: 'plugin_tok_123456', clientId: 'cl1', workshopId: 'w1' });
    expect(screen.getByTestId('glasses-confirmation')).toHaveTextContent(/not confirmed/);
    hub.stop();
  });

  it('only confirms glasses rendering when a plugin reported an SDK render that succeeded', async () => {
    const withPlugin = (glasses: Snapshot['status']['plugins'][number]['glasses']) =>
      makeSnapshot({
        status: {
          ...makeSnapshot().status,
          plugins: [{ clientId: 'p1', label: 'Phone', connected: true, lastSeenAt: T0, glasses }],
        },
      });
    const env = liveHub(withPlugin(null), {}, { onboarded: false });
    mount(env.hub);
    expect(screen.getByTestId('glasses-confirmation')).toHaveTextContent(/not confirmed/);
    const g = { renderMode: 'preview' as const, bridge: false, connectType: null, model: null, batteryLevel: null, isWearing: null, lastRenderAt: T0, lastRenderOk: true, lastRenderedAlertId: null };
    env.set({ ...withPlugin(g), seq: 2 });
    await waitFor(() => expect(screen.getByTestId('check-glasses')).toHaveTextContent('Preview only'));
    expect(screen.getByTestId('glasses-confirmation')).toHaveTextContent(/not confirmed/);
    env.set({ ...withPlugin({ ...g, renderMode: 'sdk', bridge: true, lastRenderOk: false }), seq: 3 });
    await waitFor(() => expect(screen.getByTestId('check-glasses')).toHaveTextContent('Render failed'));
    env.set({ ...withPlugin({ ...g, renderMode: 'sdk', bridge: true, connectType: 'connected', lastRenderOk: true }), seq: 4 });
    await waitFor(() => expect(screen.getByTestId('glasses-confirmation')).toHaveTextContent('Glasses rendering confirmed'));
  });
});

describe('live view', () => {
  it('session controls send the right actions; section and workshop extensions are separate', async () => {
    const user = userEvent.setup();
    const env = liveHub(running());
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Pause' }));
    await user.click(screen.getByRole('button', { name: 'More' }));
    const sectionGroup = screen.getByRole('group', { name: 'Add time to this section' });
    await user.click(within(sectionGroup).getByRole('button', { name: '+5 min' }));
    const workshopGroup = screen.getByRole('group', { name: 'Add time to the workshop' });
    await user.click(within(workshopGroup).getByRole('button', { name: '+10 min' }));
    await user.click(screen.getByRole('button', { name: 'Next section' }));
    await user.click(screen.getByRole('button', { name: 'Previous section' }));
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.click(screen.getByRole('button', { name: 'End workshop' }));
    expect(actions(env.fetchMock.calls).map((a) => a.type)).not.toContain('end'); // needs confirmation
    await user.click(screen.getByRole('button', { name: 'End workshop now' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)).toHaveLength(6));
    const sent = actions(env.fetchMock.calls);
    expect(sent.map((a) => a.type)).toEqual(['pause', 'extend_section', 'extend_workshop', 'next_section', 'prev_section', 'end']);
    expect(sent[1]).toMatchObject({ seconds: 300 });
    expect(sent[2]).toMatchObject({ seconds: 600 });
    expect(new Set(sent.map((a) => a.clientActionId)).size).toBe(6);
    expect(env.fetchMock.calls.find((c) => c.url.endsWith('/actions'))!.headers.Authorization).toBe('Bearer tok_plugin_0123456789');
  });

  it('keeps one primary control and Next section on the page; everything else is in More', async () => {
    const user = userEvent.setup();
    const env = liveHub(running());
    mount(env.hub);
    const controls = screen.getByRole('region', { name: 'Session controls' });
    expect(within(controls).getAllByRole('button').map((b) => b.textContent)).toEqual(['Pause', 'Next section', 'More']);
    const more = within(controls).getByRole('button', { name: 'More' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('group', { name: 'More session controls' })).toBeNull();

    await user.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    const menu = screen.getByRole('group', { name: 'More session controls' });
    expect(within(menu).getAllByRole('button').map((b) => b.textContent)).toEqual(['+1 min', '+5 min', '+5 min', '+10 min', 'Previous section', 'End workshop']);
    expect(within(menu).getByText('Adding time to a section does not move the workshop end.')).toBeInTheDocument();
    await user.click(within(screen.getByRole('group', { name: 'Add time to this section' })).getByRole('button', { name: '+1 min' }));
    await user.click(within(screen.getByRole('group', { name: 'Add time to the workshop' })).getByRole('button', { name: '+5 min' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)).toHaveLength(2));
    expect(actions(env.fetchMock.calls)).toMatchObject([
      { type: 'extend_section', seconds: 60 },
      { type: 'extend_workshop', seconds: 300 },
    ]);
    // Adding time keeps the menu open (it is often pressed twice); Escape closes it.
    expect(screen.getByRole('group', { name: 'More session controls' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'More session controls' })).toBeNull();
  });

  it('an ended run offers only Start a new run', () => {
    const env = liveHub(makeSnapshot({}, { status: 'ended', timer: { ...running().session.timer, endedAt: Date.now() } }));
    mount(env.hub);
    const controls = screen.getByRole('region', { name: 'Session controls' });
    expect(within(controls).getAllByRole('button').map((b) => b.textContent)).toEqual(['Start a new run']);
  });

  it('starts a ready workshop', async () => {
    const user = userEvent.setup();
    const env = liveHub(makeSnapshot());
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Start workshop' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)[0]).toMatchObject({ type: 'start' }));
  });

  it('renders alert evidence as plain text (no HTML injection), with recovery marks', async () => {
    const user = userEvent.setup();
    const alert = makeAlert({
      classifiedBy: 'fallback',
      evidence: [
        { id: 'e1', authorName: '<b>Mallory</b>', text: '<script>window.__pwned = 1</script><img src=x onerror=alert(1)>', observedAt: T0, isRecovery: false },
        { id: 'e2', authorName: 'Ana', text: 'works now!', observedAt: T0 + 1000, isRecovery: true },
      ],
    });
    const env = liveHub(running({ alerts: [alert], focusAlertId: 'a1', status: { ...makeSnapshot().status, capture: liveCapture } }));
    const { container } = mount(env.hub);
    const card = screen.getByTestId('alert-card');
    expect(within(card).getByText('<script>window.__pwned = 1</script><img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(within(card).getByText('<b>Mallory</b>')).toBeInTheDocument();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
    expect(within(card).getByText('Says it works now')).toBeInTheDocument();
    // AI fallback stays visible on the card itself, not only inside Details.
    expect(within(card).getByTestId('fallback-tag')).toHaveTextContent('Rules (AI fallback)');
    expect(within(card).getByTestId('fallback-tag')).toBeVisible();
    expect(within(card).getByText('3 people')).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: 'Acknowledge' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)[0]).toMatchObject({ type: 'ack_alert', alertId: 'a1' }));
  });

  it('keeps provenance in a Details disclosure and shows the latest two messages until asked for all', async () => {
    const user = userEvent.setup();
    const evidence = ['first', 'second', 'third'].map((text, i) => ({ id: `e${i}`, authorName: `P${i}`, text: `${text} report`, observedAt: T0 + i * 1000, isRecovery: false }));
    const alert = makeAlert({ classifiedBy: 'ai', evidence, identityNote: 'Counted by display name — names are not verified identities.', recoveredAuthorCount: 1 });
    const env = liveHub(running({ alerts: [alert], focusAlertId: 'a1', status: { ...makeSnapshot().status, capture: liveCapture } }));
    mount(env.hub);
    const card = screen.getByTestId('alert-card');
    expect(within(card).queryByTestId('fallback-tag')).toBeNull(); // grouped by AI: no tag
    expect(within(card).getByRole('heading', { name: 'Audio issue' })).toBeInTheDocument();
    expect(within(card).getAllByRole('button').map((b) => b.textContent)).toEqual(['Show all 3', 'Acknowledge', 'Dismiss']);

    expect(within(card).queryByText('first report')).toBeNull();
    expect(within(card).getByText('second report')).toBeInTheDocument();
    expect(within(card).getByText('third report')).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: 'Show all 3' }));
    expect(within(card).getByText('first report')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Show fewer' })).toHaveAttribute('aria-expanded', 'true');

    const details = within(card).getByTestId('alert-details');
    expect(details).not.toHaveAttribute('open');
    await user.click(within(details).getByText('Details'));
    expect(details).toHaveAttribute('open');
    expect(within(details).getByText('Grouped by AI')).toBeVisible();
    expect(within(details).getByText(/^First seen /)).toBeVisible();
    expect(within(details).getByText('1 now say it works')).toBeVisible();
    expect(within(details).getByText('Counted by display name — names are not verified identities.')).toBeVisible();
  });

  it('a fallback-grouped alert says so in Details as well as on its tag', async () => {
    const env = liveHub(running({ alerts: [makeAlert({ classifiedBy: 'fallback' })], focusAlertId: 'a1' }));
    mount(env.hub);
    const card = screen.getByTestId('alert-card');
    expect(within(card).getByTestId('fallback-tag')).toHaveTextContent('Rules (AI fallback)');
    expect(within(within(card).getByTestId('alert-details')).getByText('Grouped by Rules (AI fallback)')).toBeInTheDocument();
  });

  it('lists ordinary chat questions separately with a Save question button', async () => {
    const user = userEvent.setup();
    const q = makeAlert({ id: 'qa', category: 'question', title: 'Question', evidence: [{ id: 'm', authorName: 'Cy', text: 'Is the repo public?', observedAt: T0, isRecovery: false }] });
    const env = liveHub(running({ alerts: [q], focusAlertId: null, status: { ...makeSnapshot().status, capture: liveCapture } }));
    mount(env.hub);
    expect(screen.getByText('Chat is quiet')).toBeInTheDocument();
    const item = screen.getByTestId('chat-question');
    expect(item).toHaveTextContent('Is the repo public?');
    await user.click(within(item).getByRole('button', { name: 'Save question' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)[0]).toMatchObject({ type: 'save_question', alertId: 'qa', text: null }));
  });

  it('distinguishes OFFLINE/reconnecting from a quiet workshop', async () => {
    const env = liveHub(running({ status: { ...makeSnapshot().status, capture: liveCapture } }));
    mount(env.hub);
    expect(screen.getByText('Chat is quiet')).toBeInTheDocument();
    expect(screen.queryByTestId('offline-banner')).toBeNull();
    env.hub.store.set({ live: 'reconnecting', offlineSince: Date.now(), nextRetryAt: Date.now() + 4000 });
    expect(await screen.findByTestId('offline-banner')).toHaveTextContent('Offline, reconnecting');
    expect(screen.getByText('No live updates')).toBeInTheDocument();
    expect(screen.queryByText('Chat is quiet')).toBeNull();
    expect(screen.getByTestId('status-backend')).toHaveTextContent('Offline');
  });

  it('shows the labelled browser preview and drives it with emulated gestures', async () => {
    const user = userEvent.setup();
    const env = liveHub(makeSnapshot());
    mount(env.hub, true);
    // Never presented as the real thing: the label is always visible, the simulator buttons are tucked away.
    expect(screen.getByTestId('preview-label')).toHaveTextContent('Browser preview, not real glasses');
    expect(screen.getByTestId('preview-label')).toBeVisible();
    const tryIt = screen.getByText('Try the controls').closest('details')!;
    expect(tryIt).not.toHaveAttribute('open');
    await user.click(screen.getByText('Try the controls'));
    expect(within(tryIt).getAllByRole('button').map((b) => b.textContent)).toEqual(['Scroll up', 'Scroll down', 'Tap', 'Double-tap']);
    await user.click(within(tryIt).getByRole('button', { name: 'Tap' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)[0]).toMatchObject({ type: 'start' }));
  });

  it('prompts to sign in again on 401', async () => {
    const user = userEvent.setup();
    const env = liveHub(makeSnapshot(), {
      'POST /api/sessions/sess1/actions': () => ({ status: 401, body: { error: 'unauthorized', message: 'Token revoked' } }),
    });
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Start workshop' }));
    expect(await screen.findByText('This device is signed out.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign in again' }));
    expect(env.hub.state.config.token).toBeNull();
    expect(await screen.findByRole('heading', { name: 'Set up your workshop' })).toBeInTheDocument();
  });
});

describe('saved questions', () => {
  it('marks answered, defers and reopens — never automatically', async () => {
    const user = userEvent.setup();
    const env = liveHub(running({ savedQuestions: [makeQuestion(), makeQuestion({ id: 'q2', text: 'Deferred one', status: 'deferred' })] }));
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: /Questions/ }));
    const item = screen.getByTestId('question');
    expect(item).toHaveTextContent('How do I set env vars on the host?');
    await user.click(within(item).getByText(/Original messages/));
    expect(within(item).getByText('how do env vars work?')).toBeVisible();
    await user.click(within(item).getByRole('button', { name: 'Mark answered' }));
    await user.click(within(item).getByRole('button', { name: 'Defer' }));
    await user.click(screen.getByRole('tab', { name: /Deferred/ }));
    await user.click(within(screen.getByTestId('question')).getByRole('button', { name: 'Reopen' }));
    await waitFor(() => expect(actions(env.fetchMock.calls)).toHaveLength(3));
    expect(actions(env.fetchMock.calls).map((a) => a.type === 'question_status' && [a.questionId, a.status])).toEqual([
      ['q1', 'answered'],
      ['q1', 'deferred'],
      ['q2', 'open'],
    ]);
  });
});

describe('agenda editor', () => {
  it('sends expectedRevision and shows a conflict on 409', async () => {
    const user = userEvent.setup();
    let patched: unknown = null;
    const env = liveHub(makeSnapshot(), {
      'PATCH /api/workshops/w1': (c) => {
        patched = c.body;
        return { status: 409, body: { error: 'revision_conflict', message: 'Workshop was modified' } };
      },
    });
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Plan' }));
    const cue = screen.getAllByLabelText('Teaching cue (optional)')[1]!;
    await user.type(cue, 'Show the deploy log');
    await user.click(screen.getByRole('button', { name: 'Save agenda' }));
    expect(await screen.findByText(/Someone else changed this agenda/)).toBeInTheDocument();
    expect(patched).toMatchObject({ expectedRevision: 3, sections: [{ id: 's1' }, { id: 's2', cue: 'Show the deploy log' }, { id: 's3' }] });
    expect(screen.getByRole('button', { name: 'Load the latest agenda' })).toBeInTheDocument();
  });

  it('rejects cues over 80 characters before sending', async () => {
    const user = userEvent.setup();
    const env = liveHub(makeSnapshot());
    mount(env.hub);
    await user.click(screen.getByRole('button', { name: 'Plan' }));
    const cue = screen.getAllByLabelText('Teaching cue (optional)')[0]!;
    await user.clear(cue);
    await user.type(cue, 'x'.repeat(81));
    await user.click(screen.getByRole('button', { name: 'Save agenda' }));
    expect(await screen.findByText('Cue must be 80 characters or fewer.')).toBeInTheDocument();
    expect(env.fetchMock.calls.some((c) => c.method === 'PATCH')).toBe(false);
  });
});

describe('launch params', () => {
  it('?server=&pair= redeems a device code, persists the token and strips the params', async () => {
    const { hub, fetchMock, saved } = makeHub({
      config: { serverUrl: '', token: null, clientId: null, workshopId: null, onboarded: false },
      routes: {
        'POST /api/pair': () => ({ body: { token: 'plugin_tok_999999', clientId: 'cl1', kind: 'plugin', workshopId: 'w9', workshopTitle: 'Demo', expiresAt: T0 + 1e9 } }),
        'GET /api/workshops/w9': () => ({ body: { workshop: makeSnapshot().workshop, currentSession: null, clients: [] } }),
      },
    });
    const replaced: string[] = [];
    const r = await applyLaunchParams(
      hub,
      { search: '?server=http://localhost:8787&pair=ABCD-EFGH', href: 'http://localhost:5173/?server=http://localhost:8787&pair=ABCD-EFGH' },
      { state: null, replaceState: (_s: unknown, _t: string, url?: string | URL | null) => void replaced.push(String(url)) },
    );
    expect(r).toBe('paired');
    expect(fetchMock.calls[0]).toMatchObject({ url: 'http://localhost:8787/api/pair', body: { code: 'ABCD-EFGH', kind: 'plugin', label: 'Phone (Even app)' } });
    expect(hub.state.config).toMatchObject({ serverUrl: 'http://localhost:8787', token: 'plugin_tok_999999', clientId: 'cl1', workshopId: 'w9', onboarded: true });
    expect(saved.at(-1)?.token).toBe('plugin_tok_999999');
    expect(replaced).toEqual(['/']);
    hub.stop();
  });

  it('ignores pair when a still-valid token is stored for that server; server alone prefills', async () => {
    const env = makeHub({ routes: { 'GET /api/me': () => ({ body: { kind: 'plugin', ownerId: 'o', workshopId: 'w1', clientId: 'c' } }) } });
    const r1 = await applyLaunchParams(env.hub, { search: '?server=http://stagehand.test&pair=ABCD-EFGH', href: 'http://x/' }, null);
    expect(r1).toBe('ignored');
    expect(env.fetchMock.calls.map((c) => c.url)).toEqual(['http://stagehand.test/api/me']);
    const env2 = makeHub({ config: { serverUrl: '', token: null, clientId: null, workshopId: null, onboarded: false } });
    const r2 = await applyLaunchParams(env2.hub, { search: '?server=10.0.0.2:8787', href: 'http://x/' }, null);
    expect(r2).toBe('prefilled');
    expect(env2.hub.state.config.serverUrl).toBe('http://10.0.0.2:8787');
  });
  it('redeems pair when the stored token for that server was rejected (e.g. database reset)', async () => {
    const env = makeHub({
      routes: {
        'GET /api/me': () => ({ status: 401, body: { error: 'unauthorized', message: 'nope' } }),
        'POST /api/pair': () => ({ body: { token: 'plugin_tok_new_0000', clientId: 'cl2', kind: 'plugin', workshopId: 'w2', workshopTitle: 'Fresh', expiresAt: T0 + 1e9 } }),
      },
    });
    const r = await applyLaunchParams(env.hub, { search: '?server=http://stagehand.test&pair=ABCD-EFGH', href: 'http://x/' }, null);
    expect(r).toBe('paired');
    expect(env.hub.state.config.token).toBe('plugin_tok_new_0000');
    env.hub.stop();
  });
});
