import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_SETTINGS, SensitivitySettings, type Snapshot } from '@stagehand/shared';
import { ApiRequestError, describeError } from '../api/client';
import { aiStatus } from '../status';
import { Button, ConfirmButton, ErrorNote, StatusMark, Switch } from '../components/ui';
import { useHub, useHubState } from '../store/context';
import { DataSection } from './Data';
import { DevicesSection } from './Pairing';

type NumKey = {
  [K in keyof SensitivitySettings]: SensitivitySettings[K] extends number ? K : never;
}[keyof SensitivitySettings];

interface NumField {
  key: NumKey;
  /** Accessible name of the input (the visible sentence around it is the label for sighted users). */
  label: string;
  min: number;
  max: number;
}

/** One sentence per rule: "<name>: alert when [people] <verb> within [seconds] seconds". */
const RULES: { name: string; verb: string; people: NumField; window: NumField }[] = [
  {
    name: 'Audio, video or screen problems',
    verb: 'people report it within',
    people: { key: 'sessionProblemMinAuthors', label: 'Audio, video or screen problems: people', min: 1, max: 20 },
    window: { key: 'sessionProblemWindowSec', label: 'Audio, video or screen problems: seconds', min: 10, max: 600 },
  },
  {
    name: 'Shared blockers',
    verb: 'people are stuck on the same thing within',
    people: { key: 'blockerMinAuthors', label: 'Shared blockers: people', min: 2, max: 50 },
    window: { key: 'blockerWindowSec', label: 'Shared blockers: seconds', min: 10, max: 1800 },
  },
  {
    name: 'Repeated questions',
    verb: 'people ask the same thing within',
    people: { key: 'repeatedQuestionMinAuthors', label: 'Repeated questions: people', min: 2, max: 50 },
    window: { key: 'repeatedQuestionWindowSec', label: 'Repeated questions: seconds', min: 30, max: 3600 },
  },
];
const ACK: NumField = { key: 'ackCooldownSec', label: 'Quiet after Acknowledge: seconds', min: 0, max: 3600 };
const DISMISS: NumField = { key: 'dismissCooldownSec', label: 'Quiet after Dismiss: seconds', min: 0, max: 7200 };
const NUMBER_FIELDS: NumField[] = [...RULES.flatMap((r) => [r.people, r.window]), ACK, DISMISS];

/** Wait this long after the last change before saving. */
export const SETTINGS_SAVE_DELAY_MS = 600;

export const AI_DISCLOSURE =
  "Chat text from the captured meeting is sent to your Stagehand server and, when AI is enabled, to Anthropic's Claude (the configured AI provider) to classify and group messages. " +
  'If you connect Google Calendar or add materials, calendar event details, the Drive files linked or attached to them and the web pages you link are also sent to Claude to detect workshops, propose an agenda and draft answers. ' +
  'Student messages are treated as untrusted data; the AI cannot take actions, and nothing is posted to the meeting chat unless you approve it.';

function fromWorkshop(s: SensitivitySettings): SensitivitySettings {
  return { ...DEFAULT_SETTINGS, ...s };
}

function validate(form: SensitivitySettings, raw: Record<string, string>): { errors: Record<string, string>; settings: SensitivitySettings | null } {
  const errors: Record<string, string> = {};
  const next = { ...form };
  for (const f of NUMBER_FIELDS) {
    const n = Number(raw[f.key] ?? String(form[f.key]));
    if (!Number.isInteger(n) || n < f.min || n > f.max) errors[f.key] = `Whole number from ${f.min} to ${f.max}.`;
    else next[f.key] = n;
  }
  if (Object.keys(errors).length) return { errors, settings: null };
  const parsed = SensitivitySettings.safeParse(next);
  return parsed.success ? { errors, settings: parsed.data } : { errors: { form: 'Some values are out of range.' }, settings: null };
}

/**
 * Settings, plus the account's devices and the stored data. Workshop settings save by themselves;
 * the sections that need a run show `waiting` until there is one.
 */
export function SettingsScreen({ snapshot, waiting }: { snapshot: Snapshot | null; waiting?: ReactNode }) {
  const hub = useHub();
  const { config, me } = useHubState();
  return (
    <section className="screen settings" aria-labelledby="st-title">
      <div className="screen-head">
        <h1 id="st-title">Settings</h1>
      </div>
      {snapshot ? <WorkshopSettings key={snapshot.workshop.id} snapshot={snapshot} /> : <div className="set-waiting">{waiting}</div>}
      <DevicesSection />
      {snapshot ? <DataSection snapshot={snapshot} /> : null}
      <section className="set-section" aria-labelledby="dev-title">
        <div className="set-intro">
          <h2 id="dev-title">This device</h2>
        </div>
        <div className="set-body">
          <dl className="facts">
            <div>
              <dt>Server</dt>
              <dd>{config.serverUrl}</dd>
            </div>
            <div>
              <dt>Account</dt>
              <dd data-testid="account-email">{config.email ?? 'Signed in with a code (no Google account)'}</dd>
            </div>
            {me?.label ? (
              <div>
                <dt>Device name</dt>
                <dd>{me.label}</dd>
              </div>
            ) : null}
          </dl>
          <p className="hint">Signing out affects this device only. Your other devices stay signed in.</p>
          <ConfirmButton confirmLabel="Sign out of this device" description="This device only. Your other devices stay signed in." onConfirm={() => hub.signOut()}>
            Sign out
          </ConfirmButton>
        </div>
      </section>
    </section>
  );
}

/** AI switches and alert sensitivity for one workshop. Every change is saved after a short pause. */
function WorkshopSettings({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const w = snapshot.workshop;
  const [form, setForm] = useState<SensitivitySettings>(() => fromWorkshop(w.settings));
  const [raw, setRaw] = useState<Record<string, string>>({});
  // `edit` counts user changes; everything up to `savedEdit` is on the server.
  const [edit, setEdit] = useState(0);
  const [savedEdit, setSavedEdit] = useState(0);
  const [failedEdit, setFailedEdit] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ text: string; conflict: boolean } | null>(null);
  const [fieldErr, setFieldErr] = useState<Record<string, string>>({});
  const dirty = edit !== savedEdit;

  /** The workshop revision this form reflects. */
  const known = useRef(w.revision);
  const latest = useRef(w);
  latest.current = w;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  /** The change waiting for the debounce, so it can still be sent if the screen closes first. */
  const queued = useRef<SensitivitySettings | null>(null);

  // Follow remote changes while there are no unsaved edits here.
  useEffect(() => {
    if (w.revision <= known.current || dirtyRef.current) return;
    known.current = w.revision;
    setForm(fromWorkshop(w.settings));
    setRaw({});
  }, [w.revision, w.settings]);

  const send = (settings: SensitivitySettings) =>
    hub.api.patchWorkshop(w.id, { settings, expectedRevision: Math.max(known.current, latest.current.revision) });

  useEffect(() => {
    if (!dirty || saving || failedEdit === edit) return;
    const v = validate(form, raw);
    setFieldErr(v.errors);
    queued.current = v.settings;
    if (!v.settings) return;
    const settings = v.settings;
    const at = edit;
    const t = setTimeout(() => {
      queued.current = null;
      setSaving(true);
      setError(null);
      send(settings)
        .then((r) => {
          known.current = r.workshop.revision;
          setSavedEdit((s) => Math.max(s, at));
          void hub.refresh();
        })
        .catch((e: unknown) => {
          setFailedEdit(at);
          setError({ text: describeError(e), conflict: e instanceof ApiRequestError && e.status === 409 });
        })
        .finally(() => setSaving(false));
    }, SETTINGS_SAVE_DELAY_MS);
    return () => clearTimeout(t);
    // `form` and `raw` only change together with `edit`.
  }, [edit, savedEdit, saving, failedEdit]);

  // Leaving the screen inside the pause must not lose the change.
  useEffect(
    () => () => {
      const settings = queued.current;
      if (!settings) return;
      send(settings).then(
        () => void hub.refresh(),
        (e: unknown) => hub.notify('error', `Settings were not saved: ${describeError(e)}`),
      );
    },
    [],
  );

  const change = (patch: Partial<SensitivitySettings>) => {
    setForm((f) => ({ ...f, ...patch }));
    setEdit((e) => e + 1);
  };
  const reload = () => {
    known.current = latest.current.revision;
    setForm(fromWorkshop(latest.current.settings));
    setRaw({});
    setFieldErr({});
    setError(null);
    setFailedEdit(null);
    setSavedEdit(edit);
  };
  const num = (f: NumField) => (
    <input
      className="num"
      inputMode="numeric"
      aria-label={f.label}
      aria-invalid={fieldErr[f.key] ? true : undefined}
      value={raw[f.key] ?? String(form[f.key])}
      onChange={(e) => {
        setRaw((r) => ({ ...r, [f.key]: e.target.value }));
        setEdit((n) => n + 1);
      }}
    />
  );
  const rowError = (...fields: NumField[]) => {
    const bad = fields.find((f) => fieldErr[f.key]);
    return bad ? (
      <p className="field-error" role="alert">
        {bad.label}. {fieldErr[bad.key]}
      </p>
    ) : null;
  };
  const ai = aiStatus(snapshot);
  const invalid = Object.keys(fieldErr).length > 0;
  const state = saving ? 'Saving…' : error ? 'Not saved' : dirty ? (invalid ? 'Not saved yet' : '') : savedEdit > 0 ? 'Saved' : '';

  return (
    <>
      <p className={`save-state ${error ? 'is-error' : ''}`} role="status" data-testid="save-state">
        {state}
      </p>
      {error ? (
        <ErrorNote error={error.conflict ? 'Settings were changed elsewhere, so this change was not saved.' : `Could not save: ${error.text}`}>
          {' '}
          {error.conflict ? (
            <Button tone="quiet" className="btn-sm" onClick={reload}>
              Reload settings
            </Button>
          ) : (
            <Button tone="quiet" className="btn-sm" onClick={() => setFailedEdit(null)}>
              Try again
            </Button>
          )}
        </ErrorNote>
      ) : null}

      <section className="set-section" aria-labelledby="ai-title">
        <div className="set-intro">
          <h2 id="ai-title">AI</h2>
          <p className="ai-state">
            <StatusMark level={ai.level} /> Now: <strong>{ai.text}</strong>
          </p>
        </div>
        <div className="set-body">
          <Switch
            label="Use AI to group messages"
            hint="Rules always run. With AI off, only the rules sort the chat."
            checked={form.aiEnabled}
            onChange={(v) => change({ aiEnabled: v })}
          />
          <Switch
            label="Draft answers from your materials"
            hint="Needs AI. Nothing is posted until you press Post to chat."
            checked={form.draftAnswers}
            disabled={!form.aiEnabled}
            onChange={(v) => change({ draftAnswers: v })}
          />
          {ai.detail ? <p className="hint">{ai.detail}</p> : null}
          <details className="disclosure-more">
            <summary>What is sent to the AI?</summary>
            <p className="disclosure">{AI_DISCLOSURE}</p>
          </details>
        </div>
      </section>

      <section className="set-section" aria-labelledby="sens-title">
        <div className="set-intro">
          <h2 id="sens-title">Alerts</h2>
          <p className="hint">Fewer people or a longer time means more alerts. People are counted by display name, which is not a verified identity.</p>
        </div>
        <div className="set-body">
          <ul className="rules">
            {RULES.map((r) => (
              <li key={r.name} className="rule">
                <p className="rule-name">{r.name}</p>
                <p className="sentence">
                  <span className="num-field" data-caption="People">
                    <span className="sentence-text">Alert when </span>
                    {num(r.people)}
                  </span>
                  <span className="num-field" data-caption="Within (seconds)">
                    <span className="sentence-text"> {r.verb} </span>
                    {num(r.window)}
                    <span className="sentence-text"> seconds.</span>
                  </span>
                </p>
                {rowError(r.people, r.window)}
              </li>
            ))}
            <li className="rule">
              <p className="rule-name">Quiet periods</p>
              <p className="sentence">
                <span className="num-field" data-caption="After Acknowledge (s)">
                  <span className="sentence-text">Stay quiet for </span>
                  {num(ACK)}
                  <span className="sentence-text"> seconds after Acknowledge</span>
                </span>
                <span className="num-field" data-caption="After Dismiss (s)">
                  <span className="sentence-text"> and </span>
                  {num(DISMISS)}
                  <span className="sentence-text"> seconds after Dismiss.</span>
                </span>
              </p>
              {rowError(ACK, DISMISS)}
            </li>
          </ul>
          {fieldErr.form ? (
            <p className="field-error" role="alert">
              {fieldErr.form}
            </p>
          ) : null}
          <Switch
            label="Show single questions on the glasses"
            hint="Otherwise they stay in this app."
            checked={form.ordinaryQuestionsOnGlasses}
            onChange={(v) => change({ ordinaryQuestionsOnGlasses: v })}
          />
        </div>
      </section>
    </>
  );
}
