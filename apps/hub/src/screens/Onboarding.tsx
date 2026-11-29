import { useEffect, useState } from 'react';
import type { ClientKind, PairedClient, WorkshopSummary } from '@stagehand/shared';
import type { HealthResponse } from '../api/client';
import { AgendaForm, emptyDraft, validateDraft, type AgendaDraft, type DraftErrors } from '../components/AgendaForm';
import { Button, ErrorNote, Field, LevelText, StatusMark, useTask } from '../components/ui';
import { normalizeServerUrl } from '../config';
import { allStatuses, isGlassesConfirmed, bestGlasses } from '../status';
import { useHub, useHubState, useLocalNow } from '../store/context';
import { AI_DISCLOSURE } from './Settings';
import { PairingCodeCard, isUsableClient } from './Pairing';
import { CalendarScreen } from './Calendar';

type StepId = 'connect' | 'auth' | 'workshop' | 'extension' | 'plugin' | 'test' | 'start';

const STEP_NAME: Record<StepId, string> = {
  connect: 'Connect to server',
  auth: 'Sign in or pair',
  workshop: 'Create workshop',
  extension: 'Pair the extension',
  plugin: 'Connect the phone plugin',
  test: 'Connection test',
  start: 'Start',
};

function stepsFor(role: 'owner' | 'plugin'): StepId[] {
  return role === 'owner' ? ['connect', 'auth', 'workshop', 'extension', 'plugin', 'test', 'start'] : ['connect', 'auth', 'test', 'start'];
}

export function Onboarding() {
  const hub = useHub();
  const st = useHubState();
  const inPlugin = st.bridgeMode === 'sdk';
  const [role, setRole] = useState<'owner' | 'plugin'>(st.config.role ?? (inPlugin ? 'plugin' : 'owner'));
  const initial: StepId =
    st.config.token && (st.config.workshopId || st.config.role === 'plugin') ? 'test' : st.config.token && st.config.role === 'owner' ? 'workshop' : 'connect';
  const [step, setStep] = useState<StepId>(initial);
  const steps = stepsFor(role);
  const idx = steps.indexOf(step);
  const next = () => setStep(steps[Math.min(idx + 1, steps.length - 1)]!);
  const back = () => setStep(steps[Math.max(idx - 1, 0)]!);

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

  return (
    <main className="onboarding" id="main">
      <header className="onb-head">
        <p className="brand">Stagehand</p>
        <h1>Set up your workshop</h1>
        <p className="lede">Chat complaints and repeated questions, condensed to one glanceable alert on your G2 glasses.</p>
      </header>
      <ol className="stepper" aria-label="Setup steps">
        {steps.map((s, i) => (
          <li
            key={s}
            className={i === idx ? 'is-current' : i < idx || alreadyPaired(s) ? 'is-done' : undefined}
            aria-current={i === idx ? 'step' : undefined}
          >
            <span className="step-num">{alreadyPaired(s) ? <>✓<span className="sr-only"> already done</span></> : i + 1}</span>
            <span className="step-name">{STEP_NAME[s]}</span>
          </li>
        ))}
      </ol>
      <section className="onb-body panel" aria-labelledby="step-title">
        <h2 id="step-title" className="panel-title">
          {idx + 1}. {STEP_NAME[step]}
        </h2>
        {step === 'connect' ? <ConnectStep onDone={next} /> : null}
        {step === 'auth' ? <AuthStep role={role} setRole={setRole} inPlugin={inPlugin} onDone={(r) => setStep(r === 'owner' ? 'workshop' : 'test')} /> : null}
        {step === 'workshop' ? <WorkshopStep onDone={next} /> : null}
        {step === 'extension' || step === 'plugin' ? (
          <DeviceStep key={step} kind={step} devices={devices === null ? null : pairedOf(step)} onBack={back} onNext={next} />
        ) : null}
        {step === 'test' ? (
          <>
            <ConnectionTest />
            <StepNav onBack={role === 'owner' ? back : undefined} onNext={next} nextLabel="Continue" />
          </>
        ) : null}
        {step === 'start' ? <StartStep /> : null}
      </section>
      {step !== 'connect' && step !== 'auth' ? (
        <p className="onb-foot">
          <Button tone="quiet" onClick={() => hub.updateConfig({ onboarded: true })} disabled={!hub.isReady()}>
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
        <StepNav onBack={onBack} onNext={onNext} nextLabel="Continue" />
      </>
    );
  }
  if (devices.length > 0) {
    return (
      <>
        <p className="note note-ok" data-testid={`already-paired-${kind}`}>
          <span aria-hidden="true">✓ </span>
          Already paired: {devices.map((d) => d.label).join(', ')}. It follows whichever workshop you start, so there is nothing to do here.
        </p>
        <details className="pair-another">
          <summary>Pair another {kind === 'extension' ? 'browser' : 'phone'}</summary>
          <PairingCodeCard kind={kind} />
        </details>
        <StepNav onBack={onBack} onNext={onNext} nextLabel="Continue" />
      </>
    );
  }
  return (
    <>
      <p className="muted">Pair once — the extension and phone follow whichever workshop you start.</p>
      <PairingCodeCard kind={kind} autoCreate />
      <StepNav onBack={onBack} onNext={onNext} nextLabel="Continue" skip />
    </>
  );
}

function StepNav({ onBack, onNext, nextLabel, skip }: { onBack?: () => void; onNext: () => void; nextLabel: string; skip?: boolean }) {
  return (
    <div className="form-actions">
      {onBack ? (
        <Button tone="quiet" onClick={onBack}>
          Back
        </Button>
      ) : null}
      <Button tone="primary" onClick={onNext}>
        {nextLabel}
      </Button>
      {skip ? <span className="muted">You can do this later under Pairing.</span> : null}
    </div>
  );
}

export function ConnectStep({ onDone }: { onDone: () => void }) {
  const hub = useHub();
  const { config } = useHubState();
  const [url, setUrl] = useState(config.serverUrl);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const check = useTask(async (base: string) => {
    const h = await hub.apiFor(base).health();
    setHealth(h);
    hub.updateConfig({ serverUrl: base });
    return h;
  });
  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setHealth(null);
        const base = normalizeServerUrl(url);
        if (!base) {
          setFieldError('Enter a server address like http://192.168.1.20:8787 or https://stagehand.example.com');
          return;
        }
        setFieldError(null);
        void check.run(base);
      }}
    >
      <Field
        label="Stagehand server address"
        error={fieldError}
        hint="On a phone, “localhost” is the phone itself: use your computer's LAN address (e.g. http://192.168.1.20:8787) or an HTTPS tunnel."
      >
        {(id, d) => (
          <input id={id} aria-describedby={d} type="url" inputMode="url" autoComplete="url" placeholder="http://192.168.1.20:8787" value={url} onChange={(e) => setUrl(e.target.value)} />
        )}
      </Field>
      <ErrorNote error={check.error} />
      {health ? (
        <p className="note note-ok" role="status">
          Connected to Stagehand {health.version}. AI: {health.ai?.mode ?? 'unknown'}
          {health.ai?.model ? ` (${health.ai.model})` : ''}.
        </p>
      ) : null}
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={check.pending}>
          {check.pending ? 'Checking…' : 'Check connection'}
        </button>
        {health ? (
          <Button tone="primary" onClick={onDone}>
            Continue
          </Button>
        ) : null}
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
          <Field label="Plugin pairing code" error={fieldError} hint="Generate it on the owner dashboard under Pairing → Even Hub phone plugin.">
            {(id, d) => (
              <input id={id} aria-describedby={d} autoComplete="one-time-code" autoCapitalize="characters" value={code} onChange={(e) => setCode(e.target.value)} />
            )}
          </Field>
          <Field label="Name for this device" hint="Shown in the owner's paired-devices list.">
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
    <div>
      <details className="panel onboarding-calendar" open={list !== null && list.length === 0}>
        <summary className="subhead">Import from Google Calendar</summary>
        <CalendarScreen onOpenWorkshop={onDone} />
      </details>
      {list && list.length ? (
        <div className="existing">
          <h3 className="subhead">Use an existing workshop</h3>
          <ul className="pick-list">
            {list.map((s) => (
              <li key={s.workshop.id}>
                <Button onClick={() => choose(s)}>{s.workshop.title}</Button>
                <span className="muted">
                  {Math.round(s.workshop.totalDurationSec / 60)} min · {s.workshop.sections.length} sections
                </span>
              </li>
            ))}
          </ul>
          <h3 className="subhead">Or create a new one</h3>
        </div>
      ) : null}
      <ErrorNote error={load.error} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create.run();
        }}
      >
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
          ? 'Glasses rendering confirmed: the phone plugin reported a successful render through the Even SDK.'
          : 'Glasses rendering not confirmed yet. A backend connection alone is not proof that the glasses show anything — open Stagehand in the Even app with the glasses connected.'}
      </p>
      <p className="disclosure">{AI_DISCLOSURE}</p>
    </div>
  );
}

function StartStep() {
  const hub = useHub();
  const st = useHubState();
  const start = useTask(async () => {
    await hub.act({ type: 'start' });
    hub.updateConfig({ onboarded: true });
  });
  const ready = st.snapshot?.session.status === 'ready';
  return (
    <div>
      <p>You are set. The glasses show the countdown, the current section and its cue, and one alert at a time.</p>
      <ErrorNote error={start.error} />
      <div className="form-actions">
        {ready ? (
          <Button tone="primary" onClick={() => void start.run()} busy={start.pending}>
            Start workshop now
          </Button>
        ) : null}
        <Button tone={ready ? 'plain' : 'primary'} onClick={() => hub.updateConfig({ onboarded: true })}>
          Open live view
        </Button>
      </div>
    </div>
  );
}
