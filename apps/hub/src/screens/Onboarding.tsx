import { useEffect, useRef, useState } from 'react';
import type { ClientKind, PairedClient, WorkshopSummary } from '@stagehand/shared';
import { AgendaForm, emptyDraft, validateDraft, type AgendaDraft, type DraftErrors } from '../components/AgendaForm';
import { Button, ErrorNote, Field, LevelText, Logo, StatusMark, useTask } from '../components/ui';
import { normalizeServerUrl } from '../config';
import { allStatuses, isGlassesConfirmed, bestGlasses } from '../status';
import { useHub, useHubState, useLocalNow } from '../store/context';
import { AI_DISCLOSURE } from './Settings';
import { PairingCodeCard, isUsableClient } from './Pairing';
import { CalendarScreen } from './Calendar';

type StepId = 'connect' | 'auth' | 'workshop' | 'extension' | 'plugin' | 'ready';

const STEP_NAME: Record<StepId, string> = {
  connect: 'Connect to server',
  auth: 'Sign in or pair',
  workshop: 'Choose a workshop',
  extension: 'Pair the extension',
  plugin: 'Connect the phone',
  ready: 'Check and start',
};

function stepsFor(role: 'owner' | 'plugin'): StepId[] {
  return role === 'owner' ? ['connect', 'auth', 'workshop', 'extension', 'plugin', 'ready'] : ['connect', 'auth', 'ready'];
}

/** True when this page is served by the Stagehand server it would connect to. */
function servedByServer(serverUrl: string): boolean {
  return typeof location !== 'undefined' && Boolean(serverUrl) && normalizeServerUrl(serverUrl) === location.origin;
}

export function Onboarding() {
  const hub = useHub();
  const st = useHubState();
  const inPlugin = st.bridgeMode === 'sdk';
  const [role, setRole] = useState<'owner' | 'plugin'>(st.config.role ?? (inPlugin ? 'plugin' : 'owner'));
  const initial: StepId =
    st.config.token && (st.config.workshopId || st.config.role === 'plugin') ? 'ready' : st.config.token && st.config.role === 'owner' ? 'workshop' : 'connect';
  const [step, setStep] = useState<StepId>(initial);
  const steps = stepsFor(role);
  const idx = steps.indexOf(step);
  const next = () => setStep(steps[Math.min(idx + 1, steps.length - 1)]!);
  const back = () => setStep(steps[Math.max(idx - 1, 0)]!);

  // Served by the Stagehand server itself: if it answers, there is nothing to ask about the server.
  const firstServerUrl = useRef(st.config.serverUrl);
  const [probing, setProbing] = useState(initial === 'connect' && servedByServer(st.config.serverUrl));
  useEffect(() => {
    if (!probing) return;
    let cancelled = false;
    hub
      .apiFor(firstServerUrl.current)
      .health()
      .then(
        () => {
          if (!cancelled) setStep((s) => (s === 'connect' ? 'auth' : s));
        },
        () => undefined,
      )
      .finally(() => {
        if (!cancelled) setProbing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [hub, probing]);

  // Devices are paired once to the account: a second workshop's setup must not ask again.
  const [devices, setDevices] = useState<PairedClient[] | null>(null);
  const isOwner = st.config.role === 'owner' && Boolean(st.config.token);
  const pairingStep = step === 'workshop' || step === 'extension' || step === 'plugin';
  useEffect(() => {
    if (!isOwner || !pairingStep) return;
    let cancelled = false;
    hub.api
      .listClients()
      .then((list) => {
        if (!cancelled) setDevices(list);
      })
      .catch(() => {
        // Unknown: fall back to offering a pairing code.
        if (!cancelled) setDevices((d) => d ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, [hub, isOwner, pairingStep]);
  const pairedOf = (kind: ClientKind): PairedClient[] => (devices ?? []).filter((c) => c.kind === kind && isUsableClient(c));
  const alreadyPaired = (s: StepId) => (s === 'extension' || s === 'plugin') && pairedOf(s).length > 0;

  const body = (s: StepId) => {
    switch (s) {
      case 'connect':
        return probing ? (
          <p className="muted" role="status">
            Checking this server…
          </p>
        ) : (
          <ConnectStep onDone={next} />
        );
      case 'auth':
        return <AuthStep role={role} setRole={setRole} inPlugin={inPlugin} onDone={(r) => setStep(r === 'owner' ? 'workshop' : 'ready')} />;
      case 'workshop':
        return <WorkshopStep onDone={next} />;
      case 'extension':
      case 'plugin':
        return <DeviceStep key={s} kind={s} devices={devices === null ? null : pairedOf(s)} onBack={back} onNext={next} />;
      case 'ready':
        return <ReadyStep onBack={role === 'owner' ? back : undefined} />;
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
          // A pairing step only earns its tick when a device really is paired, not by being passed.
          const done = s === 'extension' || s === 'plugin' ? alreadyPaired(s) : i < idx;
          return (
            <li key={s} className={i === idx ? 'is-current' : done ? 'is-done' : undefined} aria-current={i === idx ? 'step' : undefined}>
              <div className="step-head">
                <span className="step-num">{done ? <>✓<span className="sr-only"> already done</span></> : i + 1}</span>
                <h2 className="step-name">{STEP_NAME[s]}</h2>
                {s === 'connect' && i < idx ? <span className="step-summary">{st.config.serverUrl}</span> : null}
                {s === 'connect' && i < idx && !st.config.token ? (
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
      {step !== 'connect' && step !== 'auth' && step !== 'ready' && hub.isReady() ? (
        <p className="onb-foot">
          <Button tone="quiet" onClick={() => hub.updateConfig({ onboarded: true })}>
            Skip to live view
          </Button>
        </p>
      ) : null}
    </main>
  );
}

/** Pair the extension / phone, or show that the account already has one (no new code is generated then). */
function DeviceStep({ kind, devices, onBack, onNext }: { kind: ClientKind; devices: PairedClient[] | null; onBack: () => void; onNext: () => void }) {
  if (devices === null) {
    return (
      <>
        <p className="muted" role="status">
          Checking your paired devices…
        </p>
        <StepNav onBack={onBack} onNext={onNext} />
      </>
    );
  }
  if (devices.length > 0) {
    return (
      <>
        <p className="note note-ok" data-testid={`already-paired-${kind}`}>
          Already paired: {devices.map((d) => d.label).join(', ')}. It follows whichever workshop you start.
        </p>
        <details className="pair-another">
          <summary>Pair another {kind === 'extension' ? 'browser' : 'phone'}</summary>
          <PairingCodeCard kind={kind} />
        </details>
        <StepNav onBack={onBack} onNext={onNext} />
      </>
    );
  }
  return (
    <>
      <p className="muted">Pair once. It follows whichever workshop you start, and you can also do this later in Settings.</p>
      <PairingCodeCard kind={kind} autoCreate />
      <StepNav onBack={onBack} onNext={onNext} />
    </>
  );
}

function StepNav({ onBack, onNext }: { onBack?: () => void; onNext: () => void }) {
  return (
    <div className="form-actions">
      <Button tone="primary" onClick={onNext}>
        Continue
      </Button>
      {onBack ? (
        <Button tone="quiet" onClick={onBack}>
          Back
        </Button>
      ) : null}
    </div>
  );
}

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
      <Field label="Stagehand server address" error={fieldError} hint="On a phone, “localhost” is the phone itself. Use your computer's LAN address or an HTTPS tunnel.">
        {(id, d) => (
          <input id={id} aria-describedby={d} type="url" inputMode="url" autoComplete="url" placeholder="http://192.168.1.20:8787" value={url} onChange={(e) => setUrl(e.target.value)} />
        )}
      </Field>
      <ErrorNote error={check.error} />
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={check.pending}>
          {check.pending ? 'Connecting…' : 'Connect'}
        </button>
      </div>
    </form>
  );
}

export function AuthStep({
  role,
  setRole,
  inPlugin,
  onDone,
}: {
  role: 'owner' | 'plugin';
  setRole: (r: 'owner' | 'plugin') => void;
  inPlugin: boolean;
  onDone: (role: 'owner' | 'plugin') => void;
}) {
  const hub = useHub();
  const { config } = useHubState();
  const [code, setCode] = useState('');
  const [label, setLabel] = useState(inPlugin ? 'Even G2 phone' : 'Browser');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const login = useTask(async (c: string) => {
    const api = hub.apiFor(config.serverUrl);
    if (role === 'owner') {
      const r = await api.ownerLogin(c);
      hub.updateConfig({ token: r.token, role: 'owner', workshopId: null, workshopTitle: null });
    } else {
      const r = await api.pair(c, label.trim() || 'phone', 'plugin');
      hub.updateConfig({ token: r.token, role: 'plugin', workshopId: r.workshopId, workshopTitle: r.workshopTitle });
    }
    onDone(role);
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const c = code.trim();
        if (c.length < 6) {
          setFieldError('Codes are at least 6 characters.');
          return;
        }
        setFieldError(null);
        void login.run(c);
      }}
    >
      <div className="segmented" role="radiogroup" aria-label="How is this device used?">
        <label className={role === 'owner' ? 'is-on' : undefined}>
          <input type="radio" name="role" checked={role === 'owner'} onChange={() => setRole('owner')} />
          Owner dashboard (computer)
        </label>
        <label className={role === 'plugin' ? 'is-on' : undefined}>
          <input type="radio" name="role" checked={role === 'plugin'} onChange={() => setRole('plugin')} />
          Pair this phone (Even plugin)
        </label>
      </div>
      {role === 'owner' ? (
        <Field label="Owner login code" error={fieldError} hint="Printed once by “npm run bootstrap” on the server. Single use.">
          {(id, d) => <input id={id} aria-describedby={d} autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} />}
        </Field>
      ) : (
        <>
          <Field label="Plugin pairing code" error={fieldError} hint="Generate it on the owner dashboard under Settings, Devices.">
            {(id, d) => (
              <input id={id} aria-describedby={d} autoComplete="one-time-code" autoCapitalize="characters" value={code} onChange={(e) => setCode(e.target.value)} />
            )}
          </Field>
          <Field label="Name for this device" hint="Shown in the owner's device list.">
            {(id, d) => <input id={id} aria-describedby={d} value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} />}
          </Field>
        </>
      )}
      <ErrorNote error={login.error} />
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={login.pending}>
          {login.pending ? 'Checking…' : role === 'owner' ? 'Sign in' : 'Pair phone'}
        </button>
      </div>
    </form>
  );
}

function WorkshopStep({ onDone }: { onDone: () => void }) {
  const hub = useHub();
  const [list, setList] = useState<WorkshopSummary[] | null>(null);
  const [draft, setDraft] = useState<AgendaDraft>(emptyDraft);
  const [errors, setErrors] = useState<DraftErrors | null>(null);
  const load = useTask(async () => setList(await hub.api.listWorkshops()));
  const { run: runLoad } = load;
  useEffect(() => {
    void runLoad();
  }, [runLoad]);
  const create = useTask(async () => {
    const v = validateDraft(draft);
    setErrors(v.errors);
    if (!v.input) return;
    const s = await hub.api.createWorkshop(v.input);
    hub.updateConfig({ workshopId: s.workshop.id, workshopTitle: s.workshop.title });
    onDone();
  });
  const choose = (s: WorkshopSummary) => {
    hub.updateConfig({ workshopId: s.workshop.id, workshopTitle: s.workshop.title });
    onDone();
  };
  return (
    <div className="workshop-step">
      {list && list.length ? (
        <div className="existing">
          <h3 className="subhead">Use an existing workshop</h3>
          <ul className="pick-list">
            {list.map((s) => (
              <li key={s.workshop.id}>
                <Button onClick={() => choose(s)}>{s.workshop.title}</Button>
                <span className="muted">
                  {Math.round(s.workshop.totalDurationSec / 60)} min, {s.workshop.sections.length} sections
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <ErrorNote error={load.error} />
      <details className="onboarding-calendar" open={list !== null && list.length === 0}>
        <summary>Import from Google Calendar</summary>
        <CalendarScreen onOpenWorkshop={onDone} />
      </details>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create.run();
        }}
      >
        <h3 className="subhead">{list && list.length ? 'Or create a new one' : 'Create a workshop'}</h3>
        <AgendaForm draft={draft} onChange={setDraft} errors={errors} />
        <ErrorNote error={create.error} />
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={create.pending}>
            {create.pending ? 'Creating…' : 'Create workshop'}
          </button>
        </div>
      </form>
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

/** Last step: the connection checks, then one way forward. */
function ReadyStep({ onBack }: { onBack?: () => void }) {
  const hub = useHub();
  const st = useHubState();
  const start = useTask(async () => {
    await hub.act({ type: 'start' });
    hub.updateConfig({ onboarded: true });
  });
  const canStart = st.snapshot?.session.status === 'ready';
  return (
    <>
      <ConnectionTest />
      <ErrorNote error={start.error} />
      <div className="form-actions">
        {canStart ? (
          <Button tone="primary" onClick={() => void start.run()} busy={start.pending}>
            Start workshop
          </Button>
        ) : null}
        <Button tone={canStart ? 'plain' : 'primary'} onClick={() => hub.updateConfig({ onboarded: true })}>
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
