import { useEffect, useState } from 'react';
import type { Snapshot } from '@stagehand/shared';
import { ApiRequestError } from '../api/client';
import { WorkshopFields, draftFromWorkshop, validateDraft, type DraftErrors, type WorkshopDraft } from '../components/WorkshopForm';
import { Button, ErrorNote, useTask } from '../components/ui';
import { useHub } from '../store/context';

/** The workshop's title and length: the card at the top of Materials. */
export function WorkshopSection({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const w = snapshot.workshop;
  const [draft, setDraft] = useState<WorkshopDraft>(() => draftFromWorkshop(w));
  const [baseRevision, setBaseRevision] = useState(w.revision);
  const [dirty, setDirty] = useState(false);
  const [errors, setErrors] = useState<DraftErrors | null>(null);
  const [saved, setSaved] = useState(false);
  const save = useTask(async (values: NonNullable<ReturnType<typeof validateDraft>['values']>) => {
    const r = await hub.api.patchWorkshop(w.id, { ...values, expectedRevision: baseRevision });
    setBaseRevision(r.workshop.revision);
    setDirty(false);
    setSaved(true);
    hub.updateConfig({ workshopTitle: r.workshop.title });
    await hub.refresh();
    return r;
  });

  // Follow remote edits while the form is untouched.
  useEffect(() => {
    if (!dirty && w.revision !== baseRevision) {
      setDraft(draftFromWorkshop(w));
      setBaseRevision(w.revision);
    }
  }, [w, dirty, baseRevision]);

  const reset = () => {
    setDraft(draftFromWorkshop(w));
    setBaseRevision(w.revision);
    setDirty(false);
    setErrors(null);
    save.setError(null);
  };
  const conflict = save.errorObj instanceof ApiRequestError && save.errorObj.status === 409;
  const running = snapshot.session.status === 'running' || snapshot.session.status === 'paused';
  return (
    <section className="plan-section" aria-labelledby="ws-title">
      <h2 id="ws-title">Workshop</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setSaved(false);
          const v = validateDraft(draft);
          setErrors(v.errors);
          if (v.values) void save.run(v.values);
        }}
      >
        <WorkshopFields
          draft={draft}
          errors={errors}
          onChange={(d) => {
            setDraft(d);
            setDirty(true);
            setSaved(false);
          }}
        />
        {conflict ? (
          <div className="note note-error" role="alert">
            <p>The workshop was changed on another device since you opened it, so your edits were not saved.</p>
            <Button onClick={reset}>Load the latest</Button>
          </div>
        ) : (
          <ErrorNote error={save.error} />
        )}
        {dirty || saved ? (
          <div className="form-actions">
            {dirty ? (
              <>
                <button type="submit" className="btn btn-plain" disabled={save.pending}>
                  {save.pending ? 'Saving…' : 'Save'}
                </button>
                <Button tone="quiet" onClick={reset}>
                  Discard changes
                </Button>
              </>
            ) : null}
            {saved ? <span role="status">Saved.</span> : null}
          </div>
        ) : null}
      </form>
      {running ? <p className="hint">The workshop is running. A new length applies at once.</p> : null}
    </section>
  );
}
