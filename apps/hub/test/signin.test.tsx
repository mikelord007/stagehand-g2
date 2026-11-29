import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { GlassesStatus } from '@stagehand/shared';
import { STORAGE_KEY, loadConfig } from '../src/config';
import { GOOGLE_POLL_MS, SignInStep, deviceLabel } from '../src/screens/Onboarding';
import { HubProvider } from '../src/store/context';
import { Hub } from '../src/store/hub';
import { FakeWebSocket, T0, asWsImpl, makeHub, makeSnapshot, mockFetch, type Call, type Route } from './helpers';

const SERVER = 'https://stagehand.example.com';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth?state=abc';
const SECRET = 'poll_secret_0123456789abcdef';
const START = { requestId: 'req_12345678', pollSecret: SECRET, authUrl: AUTH_URL, expiresAt: T0 + 600_000 };
const APPROVED = {
  status: 'approved',
  token: 'shp_google_token_0001',
  clientId: 'cli_phone',
  kind: 'plugin',
  ownerId: 'own_1',
  email: 'teacher@example.com',
  workshopId: null,
  workshopTitle: null,
  expiresAt: T0 + 1e9,
};
const SIGNED_OUT = { serverUrl: SERVER, token: null, clientId: null, email: null, workshopId: null, workshopTitle: null, onboarded: false };

type PollAnswer = { status?: number; body: unknown };

/** A signed-out hub whose Google sign-in polls are answered from `answers`, in order (the last one repeats). */
function signedOut(answers: PollAnswer[], routes: Record<string, Route> = {}, google = true) {
  const queue = [...answers];
  const env = makeHub({
    config: SIGNED_OUT,
    routes: {
      'GET /api/auth/methods': () => ({ body: { google, setupCode: true } }),
      'POST /api/auth/google/start': () => ({ body: START }),
      'POST /api/auth/google/poll': () => (queue.length > 1 ? queue.shift()! : (queue[0] ?? { body: { status: 'pending' } })),
      'GET /api/active-workshop': () => ({ body: { workshopId: null, workshopTitle: null } }),
      ...routes,
    },
  });
  const polls = () => env.fetchMock.calls.filter((c) => c.url.endsWith('/api/auth/google/poll'));
  return { ...env, polls };
}

/** Let pending promises settle and move the fake clock. */
const tick = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

async function mountStep(env: { hub: Hub }, inEvenApp = false) {
  env.hub.store.set({ bridgeMode: inEvenApp ? 'sdk' : 'none' });
  const onDone = vi.fn();
  const onChangeServer = vi.fn();
  render(
    <HubProvider hub={env.hub}>
      <SignInStep onDone={onDone} onChangeServer={onChangeServer} />
    </HubProvider>,
  );
  await tick();
  return { onDone, onChangeServer };
}

const fakeTab = () => ({ opener: {} as unknown, closed: false, location: { href: '' }, close: vi.fn() });

beforeEach(() => {
  FakeWebSocket.reset();
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('sign in with Google', () => {
  it('opens Google in the system browser, waits, and signs in when the browser is done', async () => {
    const env = signedOut([{ body: { status: 'pending' } }, { body: { status: 'pending' } }, { body: APPROVED }]);
    const tab = fakeTab();
    const open = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    const { onDone } = await mountStep(env);
    expect(env.fetchMock.calls.map((c) => c.url)).toEqual([`${SERVER}/api/auth/methods`]);
    expect(screen.queryByLabelText('Setup code')).toBeNull(); // Google first; the codes are one press away
    expect(screen.getByTestId('google-disclosure')).toHaveTextContent(/read-only access/);

    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    // The tab is opened inside the click (before the server answers), so popup blockers allow it.
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('', '_blank');
    await tick();
    expect(tab.location.href).toBe(AUTH_URL);
    expect(tab.opener).toBeNull();
    const start = env.fetchMock.calls.find((c) => c.url.endsWith('/api/auth/google/start'))!;
    expect(start.body).toEqual({ label: deviceLabel(false) });
    expect(start.headers.Authorization).toBeUndefined();

    const waiting = screen.getByTestId('google-waiting');
    expect(waiting).toHaveTextContent('Waiting for you to finish in the browser…');
    expect(screen.getByRole('link', { name: 'Open Google sign-in' })).toHaveAttribute('href', AUTH_URL);
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(env.polls()).toHaveLength(0); // the first poll comes after one interval

    await tick(GOOGLE_POLL_MS);
    expect(env.polls()).toHaveLength(1);
    expect(env.polls()[0]!.body).toEqual({ requestId: START.requestId, pollSecret: SECRET });
    expect(onDone).not.toHaveBeenCalled();
    await tick(GOOGLE_POLL_MS);
    expect(env.polls()).toHaveLength(2);
    await tick(GOOGLE_POLL_MS);
    expect(env.polls()).toHaveLength(3);

    expect(onDone).toHaveBeenCalledWith(false); // no workshop yet: on to choosing one
    expect(env.hub.state.config).toMatchObject({ token: APPROVED.token, clientId: 'cli_phone', email: 'teacher@example.com', workshopId: null });
    expect(env.hub.isReady()).toBe(true);
    // The token is collected exactly once: nothing polls after that.
    await tick(GOOGLE_POLL_MS * 5);
    expect(env.polls()).toHaveLength(3);
    // The poll secret lived in memory only.
    expect(JSON.stringify(env.saved)).not.toContain(SECRET);
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET);
    expect(document.body.innerHTML).not.toContain(SECRET);
    env.hub.stop();
  });

  it('an account that already has a workshop skips choosing one', async () => {
    const env = signedOut([{ body: { ...APPROVED, workshopId: 'w1', workshopTitle: 'Intro to Web Deploys' } }], { 'GET /api/active-workshop': () => ({ body: { workshopId: 'w1', workshopTitle: 'Intro to Web Deploys' } }) });
    vi.spyOn(window, 'open').mockReturnValue(fakeTab() as unknown as Window);
    const { onDone } = await mountStep(env);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    await tick(GOOGLE_POLL_MS);
    expect(onDone).toHaveBeenCalledWith(true);
    expect(env.hub.state.config).toMatchObject({ workshopId: 'w1', workshopTitle: 'Intro to Web Deploys' });
    // Signed in means following the account's active workshop, not pinned to the one in the answer.
    FakeWebSocket.last.serverOpen();
    expect(FakeWebSocket.last.sent[0]).toMatchObject({ type: 'hello', token: APPROVED.token, workshopId: '' });
    env.hub.stop();
  });

  it('inside the Even app no blank tab is opened; the link and Copy link are the way out', async () => {
    const env = signedOut([{ body: { status: 'pending' } }]);
    const open = vi.spyOn(window, 'open').mockReturnValue(null); // the WebView opens nothing
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    await mountStep(env, true);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    expect(open).not.toHaveBeenCalled(); // nothing blank that could replace the app
    await tick();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]![0]).toBe(AUTH_URL);
    expect(env.fetchMock.calls.find((c) => c.url.endsWith('/api/auth/google/start'))!.body).toEqual({ label: 'Phone (Even app)' });
    // Whether or not that worked, the user can always get to Google by hand.
    expect(screen.getByRole('link', { name: 'Open Google sign-in' })).toHaveAttribute('href', AUTH_URL);
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await tick();
    expect(writeText).toHaveBeenCalledWith(AUTH_URL);
    expect(screen.getByRole('button', { name: 'Link copied' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    // No clipboard either: the address is shown to copy by hand.
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await tick();
    expect(screen.getByLabelText('Link to copy')).toHaveValue(AUTH_URL);
  });

  it('declined at Google: a plain message and a way to try again', async () => {
    const env = signedOut([{ body: { status: 'pending' } }, { body: { status: 'denied', message: 'Google sign-in was cancelled.' } }]);
    vi.spyOn(window, 'open').mockReturnValue(fakeTab() as unknown as Window);
    const { onDone } = await mountStep(env);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    await tick(GOOGLE_POLL_MS);
    await tick(GOOGLE_POLL_MS);
    expect(screen.getByRole('alert')).toHaveTextContent('Google sign-in was cancelled.');
    expect(screen.queryByTestId('google-waiting')).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    expect(env.hub.state.config.token).toBeNull();
    await tick(GOOGLE_POLL_MS * 5);
    expect(env.polls()).toHaveLength(2); // stopped
    // Trying again starts a new request.
    fireEvent.click(screen.getByRole('button', { name: 'Try again with Google' }));
    await tick();
    expect(env.fetchMock.calls.filter((c) => c.url.endsWith('/api/auth/google/start'))).toHaveLength(2);
    expect(screen.getByTestId('google-waiting')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['expired', { body: { status: 'expired', message: 'Login request expired.' } }, /not finished within 10 minutes\. Start again\./],
    ['already collected (410)', { status: 410, body: { error: 'consumed', message: 'Already collected.' } }, /already used\. Start again\./],
    ['unknown request (401)', { status: 401, body: { error: 'invalid_login_request', message: 'Unknown login request.' } }, /no longer valid\. Start again\./],
  ] as [string, PollAnswer, RegExp][])('%s: says so, stops polling and offers a retry', async (_name, answer, message) => {
    const env = signedOut([answer]);
    vi.spyOn(window, 'open').mockReturnValue(fakeTab() as unknown as Window);
    const { onDone } = await mountStep(env);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    await tick(GOOGLE_POLL_MS);
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(screen.getByRole('button', { name: 'Try again with Google' })).toBeEnabled();
    await tick(GOOGLE_POLL_MS * 5);
    expect(env.polls()).toHaveLength(1);
    expect(onDone).not.toHaveBeenCalled();
    // A rejected sign-in attempt is not a signed-out device: no "sign in again" banner state.
    expect(env.hub.state.authProblem).toBeNull();
  });

  it('asked to slow down (429) or briefly offline: keeps waiting, checks less often, then signs in', async () => {
    const env = signedOut([{ status: 429, body: { error: 'rate_limited', message: 'Too many requests.' } }, { body: { status: 'pending' } }, { body: APPROVED }]);
    vi.spyOn(window, 'open').mockReturnValue(fakeTab() as unknown as Window);
    const { onDone } = await mountStep(env);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    await tick(GOOGLE_POLL_MS);
    expect(env.polls()).toHaveLength(1);
    expect(screen.getByTestId('google-waiting')).toHaveTextContent(/asked this app to check less often/);
    expect(screen.queryByRole('alert')).toBeNull();
    await tick(GOOGLE_POLL_MS);
    expect(env.polls()).toHaveLength(1); // backing off: not yet
    await tick(GOOGLE_POLL_MS);
    expect(env.polls()).toHaveLength(2);
    expect(screen.getByTestId('google-waiting')).not.toHaveTextContent(/check less often/);
    await tick(GOOGLE_POLL_MS);
    expect(onDone).toHaveBeenCalledWith(false);
    env.hub.stop();
  });

  it('Cancel stops polling at once; so does leaving the screen', async () => {
    const env = signedOut([{ body: { status: 'pending' } }]);
    vi.spyOn(window, 'open').mockReturnValue(fakeTab() as unknown as Window);
    const { onDone } = await mountStep(env);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    await tick(GOOGLE_POLL_MS);
    expect(env.polls()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('google-waiting')).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeEnabled();
    await tick(GOOGLE_POLL_MS * 10);
    expect(env.polls()).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    await tick(GOOGLE_POLL_MS);
    expect(env.polls()).toHaveLength(2);
    cleanup(); // unmount
    await tick(GOOGLE_POLL_MS * 10);
    expect(env.polls()).toHaveLength(2);
    expect(onDone).not.toHaveBeenCalled();
  });

  it('a late answer of a cancelled attempt never signs anyone in', async () => {
    let release: (v: PollAnswer) => void = () => undefined;
    const env = signedOut([], { 'POST /api/auth/google/poll': () => new Promise<PollAnswer>((r) => (release = r)) });
    vi.spyOn(window, 'open').mockReturnValue(fakeTab() as unknown as Window);
    const { onDone } = await mountStep(env);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    await tick(GOOGLE_POLL_MS); // the poll is in flight
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    release({ body: APPROVED });
    await tick();
    expect(onDone).not.toHaveBeenCalled();
    expect(env.hub.state.config.token).toBeNull();
  });

  it('when starting fails the tab is closed and the reason is shown', async () => {
    const tab = fakeTab();
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    const env = signedOut([], { 'POST /api/auth/google/start': () => ({ status: 429, body: { error: 'rate_limited', message: 'Too many requests.' } }) });
    await mountStep(env);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    expect(tab.close).toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Too many attempts. Wait a minute and try again.');
    expect(screen.getByRole('button', { name: 'Try again with Google' })).toBeEnabled();
    cleanup();

    const off = signedOut([], { 'POST /api/auth/google/start': () => ({ status: 503, body: { error: 'google_not_configured', message: 'Google is not configured.' } }) });
    await mountStep(off);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    expect(screen.getByRole('alert')).toHaveTextContent('Google sign-in is not set up on this server. Use a setup code instead.');
  });
});

describe('sign in with a code', () => {
  it('without Google on the server the setup code is the main way in', async () => {
    const calls: Call[] = [];
    const env = signedOut(
      [],
      {
        'POST /api/auth/setup-code': (c) => {
          calls.push(c);
          return { body: { ...APPROVED, status: undefined, token: 'shp_setup_token_0001', clientId: 'cli_setup', email: null } };
        },
      },
      false,
    );
    const { onDone, onChangeServer } = await mountStep(env);
    expect(screen.queryByRole('button', { name: 'Continue with Google' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use a setup code' })).toBeNull(); // it is already showing
    expect(screen.getByRole('button', { name: 'Use a code from another device' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Setup code'), { target: { value: ' abcde-fghjk ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await tick();
    expect(calls[0]!.body).toEqual({ code: 'abcde-fghjk', label: deviceLabel(false) });
    expect(calls[0]!.headers.Authorization).toBeUndefined();
    expect(env.hub.state.config).toMatchObject({ token: 'shp_setup_token_0001', clientId: 'cli_setup', email: null });
    expect(onDone).toHaveBeenCalledWith(false);
    expect(onChangeServer).not.toHaveBeenCalled();
    env.hub.stop();
  });

  it('with Google, a setup code and a code from another device are the smaller ways in; choosing one cancels a waiting Google sign-in', async () => {
    const env = signedOut([{ body: { status: 'pending' } }], {
      'GET /api/active-workshop': () => ({ body: { workshopId: 'w1', workshopTitle: 'Intro to Web Deploys' } }),
      'POST /api/pair': () => ({ body: { token: 'shp_device_token_0001', clientId: 'cli_second', kind: 'plugin', workshopId: 'w1', workshopTitle: 'Intro to Web Deploys', expiresAt: T0 + 1e9 } }),
      'POST /api/auth/setup-code': () => ({ status: 401, body: { error: 'code_expired', message: 'That code has expired. Get a new one.' } }),
    });
    vi.spyOn(window, 'open').mockReturnValue(fakeTab() as unknown as Window);
    const { onDone, onChangeServer } = await mountStep(env);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await tick();
    await tick(GOOGLE_POLL_MS);
    expect(env.polls()).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Use a setup code' }));
    await tick(GOOGLE_POLL_MS * 5);
    expect(env.polls()).toHaveLength(1); // the Google attempt was dropped
    fireEvent.change(screen.getByLabelText('Setup code'), { target: { value: 'ABCDE-FGHJK' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await tick();
    expect(screen.getByRole('alert')).toHaveTextContent('That code has expired. Get a new one.'); // the server's own words
    expect(env.hub.state.authProblem).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Use a code from another device' }));
    expect(screen.getByText(/Settings, Devices, “Add another device”/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Code from another device'), { target: { value: 'WXYZ-2345' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await tick();
    expect(env.fetchMock.calls.find((c) => c.url.endsWith('/api/pair'))!.body).toEqual({ code: 'WXYZ-2345', kind: 'plugin', label: deviceLabel(false) });
    expect(env.hub.state.config).toMatchObject({ token: 'shp_device_token_0001', clientId: 'cli_second', email: null, workshopId: 'w1' });
    expect(onDone).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole('button', { name: 'Back to Continue with Google' }));
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Change server' }));
    expect(onChangeServer).toHaveBeenCalledTimes(1);
    env.hub.stop();
  });

  it('names the device after where it runs', () => {
    expect(deviceLabel(true, 'anything')).toBe('Phone (Even app)');
    expect(deviceLabel(false, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36')).toBe('Chrome on Windows');
    expect(deviceLabel(false, 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Edg/130.0')).toBe('Edge on Windows');
    expect(deviceLabel(false, 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iPhone');
    expect(deviceLabel(false, '')).toBe('Browser');
  });
});

describe('sign-ins stored by older versions keep working', () => {
  const sdk: GlassesStatus = { renderMode: 'sdk', bridge: true, connectType: 'connected', model: 'g2', batteryLevel: 80, isWearing: true, lastRenderAt: T0, lastRenderOk: true, lastRenderedAlertId: null };
  const statuses = (ws: FakeWebSocket) => ws.sent.filter((m) => (m as { type: string }).type === 'client_status');
  const summary = { workshop: makeSnapshot().workshop, currentSession: makeSnapshot().session, clients: [] };

  function stored(role: 'owner' | 'plugin', me: Record<string, unknown>) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ serverUrl: SERVER, token: `tok_old_${role}_0123456789`, role, workshopId: 'w1', workshopTitle: 'Intro to Web Deploys', onboarded: true }));
    const config = loadConfig();
    const fetchMock = mockFetch({
      'GET /api/me': () => ({ body: me }),
      'GET /api/active-workshop': () => ({ body: { workshopId: 'w1', workshopTitle: 'Intro to Web Deploys' } }),
      'GET /api/workshops/w1': () => ({ body: summary }),
      'GET /api/sessions/sess1/snapshot': () => ({ body: makeSnapshot() }),
    });
    const saved: unknown[] = [];
    const hub = new Hub({ config, fetchImpl: fetchMock.impl, WebSocketImpl: asWsImpl(), persist: (c) => saved.push(c) });
    return { hub, config, fetchMock, saved };
  }

  it('a stored "plugin" sign-in is still signed in, learns its device id and reports the glasses', async () => {
    const env = stored('plugin', { kind: 'plugin', role: 'app', ownerId: 'o1', workshopId: 'w1', clientId: 'cli_old_phone', label: 'Even G2 phone', email: null });
    expect(env.config).toMatchObject({ token: 'tok_old_plugin_0123456789', clientId: null, email: null, workshopId: 'w1', onboarded: true });
    expect(env.config).not.toHaveProperty('role');
    expect(env.hub.isReady()).toBe(true); // no new sign-in
    env.hub.store.set({ bridgeMode: 'sdk' });
    env.hub.reportGlasses(sdk, null); // rendered before the socket was up
    env.hub.start();
    const ws = FakeWebSocket.last;
    ws.accept(makeSnapshot());
    expect(ws.sent[0]).toMatchObject({ type: 'hello', token: 'tok_old_plugin_0123456789', workshopId: '' });
    expect(statuses(ws)).toHaveLength(0); // no device id known yet
    await tick();
    expect(env.hub.state.config.clientId).toBe('cli_old_phone');
    expect(env.hub.state.me).toMatchObject({ role: 'app', label: 'Even G2 phone' });
    expect(statuses(ws).at(-1)).toMatchObject({ type: 'client_status', glasses: { renderMode: 'sdk', bridge: true, lastRenderOk: true } });
    env.hub.reportGlasses({ ...sdk, lastRenderOk: false }, 'oversize');
    expect(statuses(ws).at(-1)).toMatchObject({ glasses: { lastRenderOk: false } });
    env.hub.stop();
  });

  it('a stored "owner" sign-in keeps full use of the app; without a device id it just does not report glasses', async () => {
    const env = stored('owner', { kind: 'owner', role: 'app', ownerId: 'o1', workshopId: 'w1', clientId: null, label: null, email: 'teacher@example.com' });
    expect(env.hub.isReady()).toBe(true);
    env.hub.store.set({ bridgeMode: 'sdk' });
    env.hub.start();
    const ws = FakeWebSocket.last;
    ws.accept(makeSnapshot());
    expect(ws.sent[0]).toMatchObject({ type: 'hello', workshopId: '' }); // follows, like every device
    await tick();
    expect(env.hub.state.config).toMatchObject({ clientId: null, email: 'teacher@example.com' });
    env.hub.reportGlasses(sdk, null);
    expect(statuses(ws)).toHaveLength(0);
    expect(env.hub.state.glasses).toMatchObject({ renderMode: 'sdk' }); // still known locally
    expect(env.hub.state.authProblem).toBeNull();
    env.hub.stop();
  });

  it('a new sign-in reports with its device id, but a browser preview never claims to be the glasses', () => {
    const env = makeHub({ config: { clientId: 'cli_new' } });
    env.hub.store.set({ bridgeMode: 'none' });
    env.hub.start();
    const ws = FakeWebSocket.last;
    ws.accept(makeSnapshot());
    env.hub.reportGlasses({ ...sdk, renderMode: 'preview', bridge: false }, null);
    expect(statuses(ws)).toHaveLength(0);
    env.hub.store.set({ bridgeMode: 'sdk' });
    env.hub.reportGlasses(sdk, null);
    expect(statuses(ws)).toHaveLength(1);
    env.hub.stop();
  });
});
