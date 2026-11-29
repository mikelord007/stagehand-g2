import { useEffect, useState } from 'react';
import { DEFAULT_SETTINGS, SensitivitySettings, type Snapshot } from '@stagehand/shared';
import { ApiRequestError } from '../api/client';
import { aiStatus } from '../status';
import { Button, ConfirmButton, ErrorNote, Field, StatusMark, useTask } from '../components/ui';
import { useHub, useHubState } from '../store/context';

type NumKey = {
  [K in keyof SensitivitySettings]: SensitivitySettings[K] extends number ? K : never;
}[keyof SensitivitySettings];

const NUMBER_FIELDS: { key: NumKey; label: string; hint: string; min: number; max: number; group: string }[] = [
  { group: 'Session problems (audio, video, screen share)', key: 'sessionProblemMinAuthors', label: 'Distinct people needed', hint: 'How many different people must report the same problem before you are alerted.', min: 1, max: 20 },
  { group: 'Session problems (audio, video, screen share)', key: 'sessionProblemWindowSec', label: '…within this many seconds', hint: 'Reports older than this window are not counted together.', min: 10, max: 600 },
  { group: 'Shared blockers (same error or step failing)', key: 'blockerMinAuthors', label: 'Distinct people needed', hint: 'How many people must be stuck on the same thing.', min: 2, max: 50 },
  { group: 'Shared blockers (same error or step failing)', key: 'blockerWindowSec', label: '…within this many seconds', hint: 'Time window for grouping blocker messages.', min: 10, max: 1800 },
  { group: 'Repeated questions', key: 'repeatedQuestionMinAuthors', label: 'Distinct people needed', hint: 'How many people must ask essentially the same question.', min: 2, max: 50 },
  { group: 'Repeated questions', key: 'repeatedQuestionWindowSec', label: '…within this many seconds', hint: 'Time window for matching repeated questions.', min: 30, max: 3600 },
  { group: 'Quiet periods', key: 'ackCooldownSec', label: 'After Acknowledge, stay quiet for (seconds)', hint: 'The same issue only alerts again after this long and only with new messages.', min: 0, max: 3600 },
  { group: 'Quiet periods', key: 'dismissCooldownSec', label: 'After Dismiss, stay quiet for (seconds)', hint: 'Dismissed issues need this long plus new evidence before they come back.', min: 0, max: 7200 },
];

export const AI_DISCLOSURE =
  "Chat text from the captured meeting is sent to your Stagehand server and, when AI is enabled, to Anthropic's Claude (the configured AI provider) to classify and group messages. " +
  'If you connect Google Calendar or add materials, calendar event details, the Drive files linked or attached to them and the web pages you link are also sent to Claude to detect workshops, propose an agenda and draft answers. ' +
  'Student messages are treated as untrusted data; the AI cannot take actions, and nothing is posted to the meeting chat unless you approve it.';

export function SettingsScreen({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const { config } = useHubState();
  const w = snapshot.workshop;
  const [form, setForm] = useState<SensitivitySettings>({ ...DEFAULT_SETTINGS, ...w.settings });
  const [raw, setRaw] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const [fieldErr, setFieldErr] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!dirty) {
      setForm({ ...DEFAULT_SETTINGS, ...w.settings });
      setRaw({});
    }
  }, [w.settings, dirty]);
  const save = useTask(async (settings: SensitivitySettings) => {
    await hub.api.patchWorkshop(w.id, { settings, expectedRevision: w.revision });
    setDirty(false);
    setSaved(true);
    await hub.refresh();
  });
  const conflict = save.errorObj instanceof ApiRequestError && save.errorObj.status === 409;
  const ai = aiStatus(snapshot);
  let lastGroup = '';

  const submit = () => {
    setSaved(false);
    const errs: Record<string, string> = {};
    const next = { ...form };
    for (const f of NUMBER_FIELDS) {
      const v = raw[f.key] ?? String(form[f.key]);
      const n = Number(v);
      if (!Number.isInteger(n) || n < f.min || n > f.max) errs[f.key] = `Whole number from ${f.min} to ${f.max}.`;
      else next[f.key] = n;
    }
    setFieldErr(errs);
    if (Object.keys(errs).length) return;
    const parsed = SensitivitySettings.safeParse(next);
    if (!parsed.success) {
      save.setError('Some values are out of range.');
      return;
    }
    void save.run(parsed.data);
  };

  return (
    <section className="screen" aria-labelledby="st-title">
      <div className="screen-head">
        <h1 id="st-title">Settings</h1>
      </div>

      <section className="panel" aria-labelledby="ai-title">
        <h2 className="panel-title" id="ai-title">
          AI classification
        </h2>
        <p className="disclosure">{AI_DISCLOSURE}</p>
        <p className="ai-state">
          <StatusMark level={ai.level} /> Current mode: <strong>{ai.text}</strong>
          {ai.detail ? ` — ${ai.detail}` : ''}
        </p>
        <label className="switch">
          <input
            type="checkbox"
            checked={form.aiEnabled}
            onChange={(e) => {
              setForm({ ...form, aiEnabled: e.target.checked });
              setDirty(true);
            }}
          />
          <span>Use AI to group messages (rules always run; with AI off, only deterministic rules classify chat)</span>
        </label>
        <label className="switch">
          <input
            type="checkbox"
            checked={form.draftAnswers}
            disabled={!form.aiEnabled}
            onChange={(e) => {
              setForm({ ...form, draftAnswers: e.target.checked });
              setDirty(true);
            }}
          />
          <span>
            Draft answers for repeated questions and shared blockers from this workshop's materials (needs AI). You review every draft; nothing is posted to
            the meeting chat until you press Post to chat.
          </span>
        </label>
        <p className="hint">These switches are saved with “Save settings” below.</p>
      </section>

      <form
        className="panel"
        aria-labelledby="sens-title"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2 className="panel-title" id="sens-title">
          Alert sensitivity
        </h2>
        <p className="hint">Fewer people or longer windows mean more alerts. Counts use distinct display names, which are not verified identities.</p>
        {NUMBER_FIELDS.map((f) => {
          const header = f.group !== lastGroup ? <h3 className="subhead">{f.group}</h3> : null;
          lastGroup = f.group;
          return (
            <div key={f.key}>
              {header}
              <Field label={f.label} hint={f.hint} error={fieldErr[f.key]}>
                {(id, d) => (
                  <input
                    id={id}
                    aria-describedby={d}
                    className="narrow"
                    inputMode="numeric"
                    value={raw[f.key] ?? String(form[f.key])}
                    onChange={(e) => {
                      setRaw({ ...raw, [f.key]: e.target.value });
                      setDirty(true);
                    }}
                  />
                )}
              </Field>
            </div>
          );
        })}
        <label className="switch">
          <input
            type="checkbox"
            checked={form.ordinaryQuestionsOnGlasses}
            onChange={(e) => {
              setForm({ ...form, ordinaryQuestionsOnGlasses: e.target.checked });
              setDirty(true);
            }}
          />
          <span>Show single ordinary questions on the glasses (otherwise they appear here only)</span>
        </label>
        {conflict ? (
          <ErrorNote error="Settings were changed elsewhere since this page loaded. Reload to see the latest values.">
            {' '}
            <Button
              tone="quiet"
              onClick={() => {
                setDirty(false);
                save.setError(null);
              }}
            >
              Reload settings
            </Button>
          </ErrorNote>
        ) : (
          <ErrorNote error={save.error} />
        )}
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={!dirty || save.pending}>
            {save.pending ? 'Saving…' : 'Save settings'}
          </button>
          {saved ? <span role="status">Settings saved.</span> : null}
        </div>
      </form>

      <section className="panel" aria-labelledby="dev-title">
        <h2 className="panel-title" id="dev-title">
          This device
        </h2>
        <dl className="facts">
          <div>
            <dt>Server</dt>
            <dd>{config.serverUrl}</dd>
          </div>
          <div>
            <dt>Signed in as</dt>
            <dd>{config.role === 'owner' ? 'Owner (full access)' : 'Paired plugin (follows your active workshop)'}</dd>
          </div>
        </dl>
        <ConfirmButton
          confirmLabel={config.role === 'owner' ? 'Sign out now' : 'Forget pairing'}
          onConfirm={() => {
            if (config.role === 'owner') void hub.api.logout().catch(() => undefined);
            hub.forgetDevice();
          }}
        >
          {config.role === 'owner' ? 'Sign out' : 'Unpair this phone'}
        </ConfirmButton>
      </section>
    </section>
  );
}
