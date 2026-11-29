import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppSignInResponse, AuthMethodsResponse, GoogleStatus, PairedClient, WorkshopSummary } from '@stagehand/shared';
import { ApiRequestError, describeError } from '../api/client';
import { WorkshopFields, emptyDraft, validateDraft, workshopInput, type DraftErrors, type WorkshopDraft } from '../components/WorkshopForm';
import { BrowserLink, Button, ErrorNote, Field, Icon, LevelText, Logo, openBlankTab, openInBrowser, StatusMark, useTask } from '../components/ui';
import { bakedServerUrl, normalizeServerUrl } from '../config';
import { allStatuses, isGlassesConfirmed, bestGlasses } from '../status';
import { useHub, useHubState, useLocalNow } from '../store/context';
import { AI_DISCLOSURE } from './Settings';
import { PairingCodeCard, isUsableClient } from './Pairing';
import { CalendarScreen, CONNECT_DISCLOSURE } from './Calendar';

type StepId = 'connect' | 'signin' | 'workshop' | 'extension' | 'glasses' | 'start';

const STEP_NAME: Record<StepId, string> = {
  connect: 'Server',
  signin: 'Sign in',
  workshop: 'Choose a workshop',
  extension: 'Browser extension (optional)',
  glasses: 'Check the glasses',
  start: 'Start',
};

const ALL_STEPS: StepId[] = ['connect', 'signin', 'workshop', 'extension', 'glasses', 'start'];

/** How often the app asks whether the Google sign-in in the browser has finished. */
export const GOOGLE_POLL_MS = 2000;
const GOOGLE_POLL_MAX_MS = 10_000;

/** True when this page is served by the Stagehand server it would connect to. */
function servedByServer(serverUrl: string): boolean {
  return typeof location !== 'undefined' && Boolean(serverUrl) && normalizeServerUrl(serverUrl) === location.origin;
}

/** True when the package was built with this server address, so there is nothing to ask. */
function isBakedServer(serverUrl: string): boolean {
  const baked = bakedServerUrl();
  return Boolean(baked) && baked === serverUrl;
}

/** The name this device gets in the account's device list. */
export function deviceLabel(inEvenApp: boolean, ua = typeof navigator !== 'undefined' ? navigator.userAgent : ''): string {
  if (inEvenApp) return 'Phone (Even app)';
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad|iPod/i.test(ua) ? 'iPhone' : /Windows/i.test(ua) ? 'Windows' : /Mac OS X/i.test(ua) ? 'Mac' : /Linux/i.test(ua) ? 'Linux' : '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return os ? `${browser} on ${os}` : browser;
}

export function Onboarding() {
  const hub = useHub();
  const st = useHubState();
  const signedIn = Boolean(st.config.token);
  // The server address is only asked for when nothing answers: not in a package with a built-in
  // address, and not when the Stagehand server itself serves this page.
  const [askServer, setAskServer] = useState(() => !signedIn && !isBakedServer(st.config.serverUrl) && !servedByServer(st.config.serverUrl));
  const initial: StepId = signedIn ? (st.config.workshopId ? 'glasses' : 'workshop') : askServer ? 'connect' : 'signin';
  const [step, setStep] = useState<StepId>(initial);
  const steps = askServer ? ALL_STEPS : ALL_STEPS.filter((s) => s !== 'connect');
  const idx = steps.indexOf(step);
  const next = () => setStep(steps[Math.min(idx + 1, steps.length - 1)]!);
  const back = () => setStep(steps[Math.max(idx - 1, 0)]!);
  const changeServer = () => {
    setAskServer(true);
    setStep('connect');
  };

  // Served by the Stagehand server itself: ask for the address only if it does not answer.
  const firstServerUrl = useRef(st.config.serverUrl);
  const [probing, setProbing] = useState(!signedIn && !isBakedServer(st.config.serverUrl) && servedByServer(st.config.serverUrl));
  useEffect(() => {
    if (!probing) return;
    let cancelled = false;
    hub
      .apiFor(firstServerUrl.current)
      .health()
      .then(
        () => undefined,
        () => {
          if (cancelled) return;
          setAskServer(true);
          setStep((s) => (s === 'signin' ? 'connect' : s));
        },
      )
      .finally(() => {
        if (!cancelled) setProbing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hub, probing]);

  // The extension is paired once to the account: a second workshop's setup must not ask again.
  const [devices, setDevices] = useState<PairedClient[] | null>(null);
  const deviceStep = step === 'workshop' || step === 'extension';
  useEffect(() => {
    if (!signedIn || !deviceStep) return;
    let cancelled = false;
    hub.api
      .listClients()
      .then((list) => {
        if (!cancelled) setDevices(list);
      })
      .catch(() => {
        // Unknown: fall back to offering a code.
        if (!cancelled) setDevices((d) => d ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, [hub, signedIn, deviceStep]);
  const extensions = (devices ?? []).filter((c) => c.kind === 'extension' && isUsableClient(c));

  const body = (s: StepId) => {
    switch (s) {
      case 'connect':
        return <ConnectStep onDone={() => setStep('signin')} />;
      case 'signin':
        return probing ? (
          <p className="muted" role="status">
            Checking this server…
          </p>
        ) : (
          // An account that already has a workshop (a second device) goes straight to the glasses check.
          <SignInStep onDone={(hasWorkshop) => setStep(hasWorkshop ? 'glasses' : 'workshop')} onChangeServer={changeServer} />
        );
      case 'workshop':
        return <WorkshopStep onDone={next} />;
      case 'extension':
        return <ExtensionStep devices={devices === null ? null : extensions} onBack={back} onNext={next} />;
      case 'glasses':
        return (
          <>
            <ConnectionTest />
            <StepNav onBack={back} onNext={next} />
          </>
        );
      case 'start':
        return <StartStep onBack={back} />;
    }
  };

  return (
    <main className="onboarding" id="main">
      <header className="onb-head">
        <p className="brand">
          <Logo size={26} />
          <span>Stagehand</span>
        </p>
        <h1>Set up your workshop</h1>
        <p className="lede">Chat problems and repeated questions, as one glanceable alert on your G2 glasses.</p>
      </header>
      <ol className="steps-seq" aria-label="Setup steps">
        {steps.map((s, i) => {
          // The extension step only earns its tick when an extension really is paired, not by being passed.
          const done = s === 'extension' ? extensions.length > 0 : i < idx;
          return (
            <li key={s} className={i === idx ? 'is-current' : done ? 'is-done' : undefined} aria-current={i === idx ? 'step' : undefined}>
              <div className="step-head">
                <span className="step-num">{done ? <><Icon name="check" /><span className="sr-only"> already done</span></> : i + 1}</span>
                <h2 className="step-name">{STEP_NAME[s]}</h2>
                {s === 'connect' && i < idx ? <span className="step-summary">{st.config.serverUrl}</span> : null}
                {s === 'connect' && i < idx && !signedIn ? (
                  <Button tone="quiet" className="btn-sm" onClick={() => setStep('connect')}>
                    Change server
                  </Button>
                ) : null}
              </div>
              {i === idx ? <div className="step-body">{body(s)}</div> : null}
            </li>
          );
        })}
      </ol>
      {signedIn && step !== 'connect' && step !== 'signin' && step !== 'start' ? (
        <p className="onb-foot">
          <Button tone="quiet" onClick={() => hub.updateConfig({ onboarded: true })}>
            Skip to live view
          </Button>
        </p>
      ) : null}
    </main>
  );
}

/** Optional: pair the browser extension, or show that the account already has one (no new code is made then). */
function ExtensionStep({ devices, onBack, onNext }: { devices: PairedClient[] | null; onBack: () => void; onNext: () => void }) {
  const why = (
    <p className="muted">
      The extension reads the meeting chat, so it lives in Chrome or Edge on the computer that runs Google Meet or Zoom, not on this phone. You can skip this and pair it
      later in Settings.
    </p>
  );
  if (devices === null) {
    return (
      <>
        {why}
        <p className="muted" role="status">
          Checking your devices…
        </p>
        <StepNav onBack={onBack} onNext={onNext} nextLabel="Skip for now" />
      </>
    );
  }
  if (devices.length > 0) {
    return (
      <>
        <p className="note note-ok" data-testid="already-paired-extension">
          Already paired: {devices.map((d) => d.label).join(', ')}. It follows whichever workshop you start.
        </p>
        <details className="pair-another">
          <summary>Pair another browser</summary>
          <PairingCodeCard kind="extension" />
        </details>
        <StepNav onBack={onBack} onNext={onNext} />
      </>
    );
  }
  return (
    <>
      {why}
      <PairingCodeCard kind="extension" />
      <p className="hint">To install it, load the Stagehand extension from this project into Chrome or Edge on that computer (the README has the steps).</p>
      <StepNav onBack={onBack} onNext={onNext} nextLabel="Skip for now" />
    </>
  );
}

function StepNav({ onBack, onNext, nextLabel = 'Continue' }: { onBack?: () => void; onNext: () => void; nextLabel?: string }) {
  return (
    <div className="form-actions">
      <Button tone="primary" className="cta" onClick={onNext}>
        {nextLabel}
      </Button>
      {onBack ? (
        <Button tone="quiet" onClick={onBack}>
          Back
        </Button>
      ) : null}
    </div>
  );
}

/** Development only: packages with a built-in address and pages served by the server never show this. */
export function ConnectStep({ onDone }: { onDone: () => void }) {
  const hub = useHub();
  const { config } = useHubState();
  const [url, setUrl] = useState(config.serverUrl);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const check = useTask(async (base: string) => {
    await hub.apiFor(base).health();
    hub.updateConfig({ serverUrl: base });
    onDone();
  });
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const base = normalizeServerUrl(url);
        if (!base) {
          setFieldError('Enter a server address like http://192.168.1.20:8787 or https://stagehand.example.com');
          return;
        }
        setFieldError(null);
        void check.run(base);
      }}
    >
      <Field label="Stagehand server address" error={fieldError} hint="On a phone, “localhost” is the phone itself. Use your computer's LAN address or an HTTPS address.">
        {(id, d) => (
          <input id={id} aria-describedby={d} type="url" inputMode="url" autoComplete="url" placeholder="http://192.168.1.20:8787" value={url} onChange={(e) => setUrl(e.target.value)} />
        )}
      </Field>
      <ErrorNote error={check.error} />
      <div className="form-actions">
        <button type="submit" className="btn btn-primary cta" disabled={check.pending}>
          {check.pending ? 'Connecting…' : 'Connect'}
        </button>
      </div>
    </form>
  );
}

type SignedIn = Pick<AppSignInResponse, 'token' | 'clientId' | 'workshopId' | 'workshopTitle'> & { email?: string | null };

/**
 * Sign in. With Google on the server that is one button: the consent opens in the system browser
 * (Google refuses embedded WebViews) and the app collects the result by polling. A setup code from
 * the server, or a code from a device that is already signed in, are the smaller alternatives.
 */
export function SignInStep({ onDone, onChangeServer }: { onDone: (hasWorkshop: boolean) => void; onChangeServer?: () => void }) {
  const hub = useHub();
  const { config, bridgeMode } = useHubState();
  const inEvenApp = bridgeMode === 'sdk';
  const api = useMemo(() => hub.apiFor(config.serverUrl), [hub, config.serverUrl]);
  const [methods, setMethods] = useState<AuthMethodsResponse | null>(null);
  const loadMethods = useTask(async () => {
    try {
      setMethods(await api.authMethods());
    } catch (e) {
      // A server from before Google sign-in: codes only.
      if (e instanceof ApiRequestError && e.status === 404) setMethods({ google: false, setupCode: true });
      else throw e;
    }
  });
  const { run: runLoadMethods } = loadMethods;
  useEffect(() => {
    void runLoadMethods();
  }, [runLoadMethods]);

  const finish = (r: SignedIn) => {
    hub.updateConfig({ token: r.token, clientId: r.clientId, email: r.email ?? null, workshopId: r.workshopId, workshopTitle: r.workshopTitle });
    onDone(Boolean(r.workshopId));
  };

  /* ------------------------------------------------------------ Google */
  const [phase, setPhase] = useState<'idle' | 'starting' | 'waiting'>('idle');
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [googleError, setGoogleError] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  // Bumping the generation abandons a running attempt: its replies are ignored and it stops polling.
  const generation = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const finishRef = useRef(finish);
  finishRef.current = finish;
  const stop = () => {
    generation.current += 1;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => stop, []);

  const startGoogle = async () => {
    stop();
    const mine = generation.current;
    const current = () => mine === generation.current;
    setGoogleError(null);
    setSlow(false);
    setPhase('starting');
    // In a browser, open the tab inside the click so the popup blocker allows it. Inside the Even app
    // a blank tab could replace the app, so only the finished address is opened.
    const tab = inEvenApp ? null : openBlankTab();
    const fail = (message: string) => {
      stop();
      setPhase('idle');
      setAuthUrl(null);
      setGoogleError(message);
    };
    let login;
    try {
      login = await api.googleLoginStart(deviceLabel(inEvenApp));
    } catch (e) {
      tab?.close();
      if (current()) fail(e instanceof ApiRequestError && e.status === 503 ? 'Google sign-in is not set up on this server. Use a setup code instead.' : describeError(e));
      return;
    }
    if (!current()) {
      tab?.close();
      return;
    }
    openInBrowser(login.authUrl, tab);
    setAuthUrl(login.authUrl);
    setPhase('waiting');
    // The poll secret stays in this closure: never stored, never shown.
    const { requestId, pollSecret } = login;
    let delay = GOOGLE_POLL_MS;
    const tick = async () => {
      if (!current()) return;
      try {
        const r = await api.googleLoginPoll(requestId, pollSecret);
        if (!current()) return;
        if (r.status === 'approved') {
          stop();
          setPhase('idle');
          setAuthUrl(null);
          finishRef.current(r);
          return;
        }
        if (r.status === 'denied') return fail(r.message || 'Google sign-in was not completed. Try again.');
        if (r.status === 'expired') return fail('That sign-in was not finished within 10 minutes. Start again.');
        delay = GOOGLE_POLL_MS;
        setSlow(false);
      } catch (e) {
        if (!current()) return;
        if (e instanceof ApiRequestError && e.status === 410) return fail('That sign-in was already used. Start again.');
        if (e instanceof ApiRequestError && e.status === 401) return fail('That sign-in request is no longer valid. Start again.');
        if (e instanceof ApiRequestError && e.status === 429) {
          // Asked to slow down: keep waiting, just check less often.
          delay = Math.min(delay * 2, GOOGLE_POLL_MAX_MS);
          setSlow(true);
        } else if (e instanceof ApiRequestError && !e.isNetwork && e.status < 500) {
          return fail(describeError(e));
        }
        // Network trouble or a server hiccup: the browser tab may still be open, so keep waiting.
      }
      timer.current = setTimeout(() => void tick(), delay);
    };
    timer.current = setTimeout(() => void tick(), GOOGLE_POLL_MS);
  };
  const cancelGoogle = () => {
    stop();
    setPhase('idle');
    setAuthUrl(null);
    setSlow(false);
  };

  /* ------------------------------------------------------------- codes */
  const [mode, setMode] = useState<'main' | 'setup' | 'device'>('main');
  const setup = useTask(async (code: string) => finish(await api.setupCode(code, deviceLabel(inEvenApp))));
  const fromDevice = useTask(async (code: string) => finish(await api.pair(code, deviceLabel(inEvenApp), 'plugin')));
  const setupForm = (
    <CodeForm
      key="setup"
      label="Setup code"
      hint="The server prints it when it starts for the first time, and “npm run bootstrap” prints a new one. Single use."
      submit="Sign in"
      task={setup}
    />
  );
  const deviceForm = (
    <CodeForm
      key="device"
      label="Code from another device"
      hint="On a device that is already signed in: Settings, Devices, “Add another device”. Single use, valid for 10 minutes."
      submit="Sign in"
      task={fromDevice}
    />
  );
  const choose = (m: 'main' | 'setup' | 'device') => {
    cancelGoogle();
    setGoogleError(null);
    setMode(m);
  };
  const changeServer = onChangeServer ? (
    <p className="signin-server">
      <Button tone="quiet" className="btn-sm" onClick={onChangeServer}>
        Change server
      </Button>
    </p>
  ) : null;

  if (!methods) {
    return (
      <div className="signin">
        {loadMethods.error ? (
          <>
            <ErrorNote error={loadMethods.error} />
            <div className="form-actions">
              <Button onClick={() => void loadMethods.run()} busy={loadMethods.pending}>
                Try again
              </Button>
            </div>
          </>
        ) : (
          <p className="muted" role="status">
            Checking how to sign in…
          </p>
        )}
        {changeServer}
      </div>
    );
  }

  const google = methods.google;
  return (
    <div className="signin">
      {mode === 'setup' ? (
        setupForm
      ) : mode === 'device' ? (
        deviceForm
      ) : google ? (
        <div className="signin-google">
          {phase === 'waiting' ? (
            <div className="note signin-wait" role="status" data-testid="google-waiting">
              <p>
                <strong>Waiting for you to finish in the browser…</strong>
              </p>
              <p>Sign in with Google there, then come back to this screen. It continues by itself.</p>
              {slow ? <p>Still waiting. The server asked this app to check less often.</p> : null}
              {authUrl ? <BrowserLink url={authUrl} label="Open Google sign-in" /> : null}
              <div className="form-actions">
                <Button onClick={cancelGoogle}>Cancel</Button>
              </div>
            </div>
          ) : (
            <>
              <ErrorNote error={googleError} />
              <div className="form-actions">
                <Button tone="primary" className="cta" onClick={() => void startGoogle()} busy={phase === 'starting'}>
                  {googleError ? 'Try again with Google' : 'Continue with Google'}
                </Button>
              </div>
              <p className="hint">Signs you in and connects your calendar in one step, so Stagehand can suggest your workshops. It opens in your browser.</p>
              <details className="disclosure-more">
                <summary>What Stagehand can see</summary>
                <div className="disclosure" data-testid="google-disclosure">
                  {CONNECT_DISCLOSURE.map((p) => (
                    <p key={p}>{p}</p>
                  ))}
                </div>
              </details>
            </>
          )}
        </div>
      ) : (
        setupForm
      )}
      <div className="signin-other">
        {mode !== 'main' ? (
          <Button tone="quiet" className="btn-sm" onClick={() => choose('main')}>
            {google ? 'Back to Continue with Google' : 'Use a setup code'}
          </Button>
        ) : null}
        {google && mode !== 'setup' ? (
          <Button tone="quiet" className="btn-sm" onClick={() => choose('setup')}>
            Use a setup code
          </Button>
        ) : null}
        {mode !== 'device' ? (
          <Button tone="quiet" className="btn-sm" onClick={() => choose('device')}>
            Use a code from another device
          </Button>
        ) : null}
      </div>
      {changeServer}
    </div>
  );
}

function CodeForm({ label, hint, submit, task }: { label: string; hint: string; submit: string; task: { run: (code: string) => Promise<unknown>; pending: boolean; error: string | null } }) {
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const c = code.trim();
        if (c.length < 6) {
          setFieldError('Codes are at least 6 characters.');
          return;
        }
        setFieldError(null);
        void task.run(c);
      }}
    >
      <Field label={label} error={fieldError} hint={hint}>
        {(id, d) => (
          <input id={id} aria-describedby={d} autoComplete="one-time-code" autoCapitalize="characters" autoCorrect="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} />
        )}
      </Field>
      <ErrorNote error={task.error} />
      <div className="form-actions">
        <button type="submit" className="btn btn-primary cta" disabled={task.pending}>
          {task.pending ? 'Checking…' : submit}
        </button>
      </div>
    </form>
  );
}

function WorkshopStep({ onDone }: { onDone: () => void }) {
  const hub = useHub();
  const [list, setList] = useState<WorkshopSummary[] | null>(null);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [draft, setDraft] = useState<WorkshopDraft>(emptyDraft);
  const [errors, setErrors] = useState<DraftErrors | null>(null);
  const load = useTask(async () => setList(await hub.api.listWorkshops()));
  const { run: runLoad } = load;
  useEffect(() => {
    void runLoad();
    // Signing in with Google connects the calendar too; then its suggestions come first.
    hub.api.googleStatus().then(setGoogle, () => setGoogle(null));
  }, [runLoad, hub]);
  const create = useTask(async () => {
    const v = validateDraft(draft);
    setErrors(v.errors);
    if (!v.values) return;
    const s = await hub.api.createWorkshop(workshopInput(v.values));
    hub.updateConfig({ workshopId: s.workshop.id, workshopTitle: s.workshop.title });
    onDone();
  });
  const choose = (s: WorkshopSummary) => {
    hub.updateConfig({ workshopId: s.workshop.id, workshopTitle: s.workshop.title });
    onDone();
  };
  const some = Boolean(list && list.length);
  const calendarFirst = Boolean(google?.connected);
  const byHand = (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void create.run();
      }}
    >
      {calendarFirst ? null : <h3 className="subhead">{some ? 'Or create a new one' : 'Create a workshop'}</h3>}
      <WorkshopFields draft={draft} onChange={setDraft} errors={errors} />
      <ErrorNote error={create.error} />
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={create.pending}>
          {create.pending ? 'Creating…' : 'Create workshop'}
        </button>
      </div>
    </form>
  );
  return (
    <div className="workshop-step">
      {some ? (
        <div className="existing">
          <h3 className="subhead">Use an existing workshop</h3>
          <ul className="pick-list">
            {list!.map((s) => (
              <li key={s.workshop.id}>
                <Button onClick={() => choose(s)}>{s.workshop.title}</Button>
                <span className="muted">
                  {Math.round(s.workshop.totalDurationSec / 60)} min
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <ErrorNote error={load.error} />
      {calendarFirst ? (
        <>
          <div className="onboarding-calendar is-open" data-testid="calendar-first">
            <h3 className="subhead">From your calendar</h3>
            <CalendarScreen embedded onOpenWorkshop={onDone} />
          </div>
          <details className="by-hand">
            <summary>Create one by hand</summary>
            {byHand}
          </details>
        </>
      ) : (
        <>
          <details className="onboarding-calendar" open={list !== null && list.length === 0 && google !== null && google.configured}>
            <summary>Import from Google Calendar</summary>
            <CalendarScreen embedded onOpenWorkshop={onDone} />
          </details>
          {byHand}
        </>
      )}
    </div>
  );
}

/** Separate live checks. A backend socket alone is not proof of glasses rendering. */
export function ConnectionTest() {
  const st = useHubState();
  const now = useLocalNow(1000);
  const items = allStatuses(st, now);
  const g = bestGlasses(st.snapshot, st.glasses);
  const confirmed = isGlassesConfirmed(g);
  return (
    <div className="conn-test">
      <ul className="checks" aria-live="polite">
        {items.map((i) => (
          <li key={i.key} className={`check check-${i.level}`} data-testid={`check-${i.key}`}>
            <StatusMark level={i.level} />
            <div>
              <p className="check-title">
                {i.label}: <LevelText level={i.level} />
                <strong>{i.text}</strong>
              </p>
              {i.detail ? <p className="check-detail">{i.detail}</p> : null}
            </div>
          </li>
        ))}
      </ul>
      <p className={`note ${confirmed ? 'note-ok' : ''}`} data-testid="glasses-confirmation">
        {confirmed
          ? 'Glasses rendering confirmed: the phone reported a successful render through the Even SDK.'
          : 'Glasses rendering not confirmed yet. A server connection alone does not prove the glasses show anything: open Stagehand in the Even app with the glasses connected.'}
      </p>
      <p className="disclosure">{AI_DISCLOSURE}</p>
    </div>
  );
}

/** Last step: one way forward. */
function StartStep({ onBack }: { onBack?: () => void }) {
  const hub = useHub();
  const st = useHubState();
  const start = useTask(async () => {
    await hub.act({ type: 'start' });
    hub.updateConfig({ onboarded: true });
  });
  const canStart = st.snapshot?.session.status === 'ready';
  const title = st.snapshot?.workshop.title ?? st.config.workshopTitle;
  return (
    <>
      <p className="muted" data-testid="start-summary">
        {title ? (
          <>
            Ready: <strong>{title}</strong>. The timer starts when you press Start workshop, here or later in the live view.
          </>
        ) : (
          'No workshop is open yet. You can create one from the live view.'
        )}
      </p>
      <ErrorNote error={start.error} />
      <div className="form-actions">
        {canStart ? (
          <Button tone="primary" className="cta" onClick={() => void start.run()} busy={start.pending}>
            Start workshop
          </Button>
        ) : null}
        <Button tone={canStart ? 'plain' : 'primary'} className={canStart ? '' : 'cta'} onClick={() => hub.updateConfig({ onboarded: true })}>
          Open live view
        </Button>
        {onBack ? (
          <Button tone="quiet" onClick={onBack}>
            Back
          </Button>
        ) : null}
      </div>
    </>
  );
}
