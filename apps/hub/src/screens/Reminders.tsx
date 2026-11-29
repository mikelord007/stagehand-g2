import { useState } from 'react';
import { LIMITS, REMINDER_SHOW_SEC, formatDuration, randomId, type Reminder, type Snapshot } from '@stagehand/shared';
import { Button, Empty, ErrorNote, Field, useTask } from '../components/ui';
import { useHub } from '../store/context';

/**
 * Private notes to yourself: a line that appears on the glasses at a time you choose, counted from
 * the start of the workshop (pauses do not count). Nobody in the meeting sees them.
 */
export function RemindersSection({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const w = snapshot.workshop;
  const reminders = [...w.settings.reminders].sort((a, b) => a.atSec - b.atSec);
  const [text, setText] = useState('');
  const [min, setMin] = useState('0');
  const [sec, setSec] = useState('30');
  const [fieldErr, setFieldErr] = useState<{ text?: string; time?: string }>({});
  const save = useTask(async (next: Reminder[]) => {
    await hub.api.patchWorkshop(w.id, { settings: { reminders: next }, expectedRevision: w.revision });
    await hub.refresh();
  });
  const full = reminders.length >= LIMITS.remindersMax;

  const add = () => {
    const t = text.trim();
    const m = Number(min || '0');
    const s = Number(sec || '0');
    const errs: { text?: string; time?: string } = {};
    if (!t) errs.text = 'Write the reminder.';
    if (!Number.isInteger(m) || !Number.isInteger(s) || m < 0 || s < 0 || s > 59) errs.time = 'Use whole minutes and 0–59 seconds.';
    else if (m * 60 + s > w.totalDurationSec) errs.time = 'That is after the workshop ends.';
    setFieldErr(errs);
    if (errs.text || errs.time) return;
    void save.run([...reminders, { id: randomId('rem'), text: t.slice(0, LIMITS.reminderTextMax), atSec: m * 60 + s }]).then((ok) => {
      if (ok !== undefined) setText('');
    });
  };

  return (
    <section className="plan-section" aria-labelledby="rem-title">
      <h2 id="rem-title">Reminders</h2>
      <p className="hint">Notes to yourself that appear on the glasses at the time you set, for {REMINDER_SHOW_SEC} seconds. Only you see them.</p>
      {reminders.length === 0 ? (
        <Empty icon="info" title="No reminders yet">
          <p>For example “Mention the feedback form” at 50:00.</p>
        </Empty>
      ) : (
        <ul className="sources" aria-label="Reminders">
          {reminders.map((r) => (
            <li className="source" key={r.id} data-testid="reminder">
              <div className="source-main">
                <p className="source-title">{r.text}</p>
                <p className="source-meta">
                  <span>At {formatDuration(r.atSec * 1000)} from the start</span>
                </p>
              </div>
              <Button tone="quiet" onClick={() => void save.run(reminders.filter((x) => x.id !== r.id))} disabled={save.pending} aria-label={`Remove reminder: ${r.text}`}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="add-reminder"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <Field label="Reminder" error={fieldErr.text} hint={`Up to ${LIMITS.reminderTextMax} characters, so it fits one line on the glasses.`}>
          {(id, describedBy) => (
            <input id={id} aria-describedby={describedBy} value={text} maxLength={LIMITS.reminderTextMax} onChange={(e) => setText(e.target.value)} placeholder="Mention the feedback form" />
          )}
        </Field>
        <div className="reminder-time">
          <Field label="Minutes from start" error={fieldErr.time}>
            {(id, describedBy) => <input id={id} aria-describedby={describedBy} inputMode="numeric" value={min} onChange={(e) => setMin(e.target.value.replace(/\D/g, ''))} />}
          </Field>
          <Field label="Seconds">
            {(id, describedBy) => <input id={id} aria-describedby={describedBy} inputMode="numeric" value={sec} onChange={(e) => setSec(e.target.value.replace(/\D/g, ''))} />}
          </Field>
        </div>
        <Button type="submit" busy={save.pending} disabled={full}>
          Add reminder
        </Button>
        {full ? <p className="hint">You have the most reminders a workshop can hold ({LIMITS.remindersMax}).</p> : null}
        <ErrorNote error={save.error} />
      </form>
    </section>
  );
}
