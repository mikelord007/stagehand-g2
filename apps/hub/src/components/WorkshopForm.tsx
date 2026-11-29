import { LIMITS, type WorkshopInput } from '@stagehand/shared';
import { Field } from './ui';

/** A workshop as the app edits it: a title and a total length. */
export interface WorkshopDraft {
  title: string;
  totalMinutes: string;
}

export function draftFromWorkshop(w: { title: string; totalDurationSec: number }): WorkshopDraft {
  return { title: w.title, totalMinutes: String(Math.round((w.totalDurationSec / 60) * 10) / 10) };
}

export function emptyDraft(): WorkshopDraft {
  return { title: '', totalMinutes: '60' };
}

export interface DraftErrors {
  title?: string;
  totalMinutes?: string;
}

export interface WorkshopValues {
  title: string;
  totalDurationSec: number;
}

export function validateDraft(d: WorkshopDraft): { errors: DraftErrors; values: WorkshopValues | null } {
  const errors: DraftErrors = {};
  const title = d.title.trim();
  if (!title) errors.title = 'Give the workshop a title.';
  else if (title.length > LIMITS.workshopTitleMax) errors.title = `At most ${LIMITS.workshopTitleMax} characters.`;
  const total = Number(d.totalMinutes);
  if (!Number.isFinite(total) || total < 1 || total > 720) errors.totalMinutes = 'Between 1 and 720 minutes.';
  const ok = !errors.title && !errors.totalMinutes;
  return { errors, values: ok ? { title, totalDurationSec: Math.round(total * 60) } : null };
}

/** What the server needs to create a workshop. (It still takes a list of parts; the app always sends none.) */
export function workshopInput(v: WorkshopValues): WorkshopInput {
  return { ...v, sections: [] };
}

/** The two fields of a workshop: its title and how long it runs. */
export function WorkshopFields({ draft, onChange, errors }: { draft: WorkshopDraft; onChange: (d: WorkshopDraft) => void; errors: DraftErrors | null }) {
  return (
    <div className="workshop-fields">
      <Field label="Workshop title" error={errors?.title}>
        {(id, d) => <input id={id} aria-describedby={d} value={draft.title} maxLength={LIMITS.workshopTitleMax} onChange={(e) => onChange({ ...draft, title: e.target.value })} />}
      </Field>
      <Field label="Length (minutes)" error={errors?.totalMinutes}>
        {(id, d) => <input id={id} aria-describedby={d} inputMode="decimal" value={draft.totalMinutes} onChange={(e) => onChange({ ...draft, totalMinutes: e.target.value })} />}
      </Field>
    </div>
  );
}
