import { useState } from 'react';
import { LIMITS, randomId, type AgendaSection, type WorkshopInput } from '@stagehand/shared';
import { Button, Field } from './ui';

export interface SectionDraft {
  id: string;
  title: string;
  minutes: string;
  cue: string;
}

export interface AgendaDraft {
  title: string;
  totalMinutes: string;
  sections: SectionDraft[];
}

export function draftFromWorkshop(w: { title: string; totalDurationSec: number; sections: AgendaSection[] }): AgendaDraft {
  return {
    title: w.title,
    totalMinutes: String(Math.round((w.totalDurationSec / 60) * 10) / 10),
    sections: w.sections.map((s) => ({ id: s.id, title: s.title, minutes: String(Math.round((s.plannedSec / 60) * 10) / 10), cue: s.cue ?? '' })),
  };
}

export function emptyDraft(): AgendaDraft {
  return {
    title: '',
    totalMinutes: '60',
    sections: [
      { id: randomId('sec'), title: 'Welcome & setup', minutes: '10', cue: 'Check everyone can hear you' },
      { id: randomId('sec'), title: 'Hands-on', minutes: '40', cue: '' },
      { id: randomId('sec'), title: 'Q&A', minutes: '10', cue: 'Open saved questions' },
    ],
  };
}

export interface DraftErrors {
  title?: string;
  totalMinutes?: string;
  sections: Record<string, { title?: string; minutes?: string; cue?: string }>;
  form?: string;
}

export function validateDraft(d: AgendaDraft): { errors: DraftErrors; input: WorkshopInput | null } {
  const errors: DraftErrors = { sections: {} };
  const title = d.title.trim();
  if (!title) errors.title = 'Give the workshop a title.';
  else if (title.length > LIMITS.workshopTitleMax) errors.title = `At most ${LIMITS.workshopTitleMax} characters.`;
  const total = Number(d.totalMinutes);
  if (!Number.isFinite(total) || total < 1 || total > 720) errors.totalMinutes = 'Between 1 and 720 minutes.';
  if (d.sections.length > LIMITS.sectionsMax) errors.form = `At most ${LIMITS.sectionsMax} sections.`;
  const sections: AgendaSection[] = [];
  for (const s of d.sections) {
    const e: { title?: string; minutes?: string; cue?: string } = {};
    const st = s.title.trim();
    if (!st) e.title = 'Section title is required.';
    else if (st.length > LIMITS.sectionTitleMax) e.title = `At most ${LIMITS.sectionTitleMax} characters.`;
    const m = Number(s.minutes);
    if (!Number.isFinite(m) || m < 0.5 || m > 480) e.minutes = '0.5 to 480 minutes.';
    if (s.cue.trim().length > LIMITS.cueMax) e.cue = `Cue must be ${LIMITS.cueMax} characters or fewer.`;
    if (Object.keys(e).length) errors.sections[s.id] = e;
    sections.push({ id: s.id, title: st, plannedSec: Math.round(m * 60), cue: s.cue.trim() });
  }
  const ok = !errors.title && !errors.totalMinutes && !errors.form && Object.keys(errors.sections).length === 0;
  return { errors, input: ok ? { title, totalDurationSec: Math.round(total * 60), sections } : null };
}

function Chevron({ up = false }: { up?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={up ? 'M3.5 10 8 5.5 12.5 10' : 'M3.5 6 8 10.5 12.5 6'} />
    </svg>
  );
}

export function AgendaForm({
  draft,
  onChange,
  errors,
}: {
  draft: AgendaDraft;
  onChange: (d: AgendaDraft) => void;
  errors: DraftErrors | null;
}) {
  const [announce, setAnnounce] = useState('');
  const setSection = (id: string, patch: Partial<SectionDraft>) =>
    onChange({ ...draft, sections: draft.sections.map((s) => (s.id === id ? { ...s, ...patch } : s)) });
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= draft.sections.length) return;
    const next = draft.sections.slice();
    [next[i], next[j]] = [next[j]!, next[i]!];
    onChange({ ...draft, sections: next });
    setAnnounce(`Moved “${draft.sections[i]!.title || 'section'}” to position ${j + 1}.`);
  };
  const plannedMin = draft.sections.reduce((a, s) => a + (Number(s.minutes) || 0), 0);
  const total = Number(draft.totalMinutes) || 0;
  return (
    <div className="agenda-form">
      <div className="agenda-head">
      <Field label="Workshop title" error={errors?.title}>
        {(id, d) => (
          <input id={id} aria-describedby={d} value={draft.title} maxLength={LIMITS.workshopTitleMax} onChange={(e) => onChange({ ...draft, title: e.target.value })} />
        )}
      </Field>
      <Field label="Total length (minutes)" error={errors?.totalMinutes} hint={`Sections add up to ${Math.round(plannedMin * 10) / 10} min${total && plannedMin !== total ? ` (${plannedMin > total ? 'over' : 'under'} by ${Math.abs(Math.round((plannedMin - total) * 10) / 10)} min)` : ''}.`}>
        {(id, d) => (
          <input id={id} aria-describedby={d} inputMode="decimal" value={draft.totalMinutes} onChange={(e) => onChange({ ...draft, totalMinutes: e.target.value })} />
        )}
      </Field>
      </div>
      <fieldset className="sections">
        <legend>Agenda sections, in order</legend>
        <ol className="section-list">
          {draft.sections.map((s, i) => {
            const e = errors?.sections[s.id];
            return (
              <li key={s.id} className="section-row">
                <span className="section-num" aria-hidden="true">
                  {i + 1}
                </span>
                <div className="section-fields">
                  <Field label={`Section ${i + 1} title`} error={e?.title}>
                    {(id, d) => <input id={id} aria-describedby={d} value={s.title} maxLength={LIMITS.sectionTitleMax} onChange={(ev) => setSection(s.id, { title: ev.target.value })} />}
                  </Field>
                  <Field label="Minutes" error={e?.minutes}>
                    {(id, d) => <input id={id} aria-describedby={d} className="narrow" inputMode="decimal" value={s.minutes} onChange={(ev) => setSection(s.id, { minutes: ev.target.value })} />}
                  </Field>
                  <Field label="Teaching cue (optional)" error={e?.cue} hint={`${s.cue.length}/${LIMITS.cueMax}, shown on the glasses`}>
                    {(id, d) => <input id={id} aria-describedby={d} value={s.cue} onChange={(ev) => setSection(s.id, { cue: ev.target.value })} />}
                  </Field>
                </div>
                <div className="section-tools">
                  <Button tone="quiet" className="btn-icon" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move section ${i + 1} up`}>
                    <Chevron up />
                  </Button>
                  <Button tone="quiet" className="btn-icon" onClick={() => move(i, 1)} disabled={i === draft.sections.length - 1} aria-label={`Move section ${i + 1} down`}>
                    <Chevron />
                  </Button>
                  <Button tone="quiet" className="btn-sm" onClick={() => onChange({ ...draft, sections: draft.sections.filter((x) => x.id !== s.id) })} aria-label={`Remove section ${i + 1}`}>
                    Remove
                  </Button>
                </div>
              </li>
            );
          })}
        </ol>
        <Button
          onClick={() => onChange({ ...draft, sections: [...draft.sections, { id: randomId('sec'), title: '', minutes: '10', cue: '' }] })}
          disabled={draft.sections.length >= LIMITS.sectionsMax}
        >
          Add section
        </Button>
        {errors?.form ? <p className="field-error">{errors.form}</p> : null}
      </fieldset>
      <p className="sr-only" aria-live="polite">
        {announce}
      </p>
    </div>
  );
}
