import { useEffect, useState } from 'react';
import type { Snapshot } from '@stagehand/shared';
import { ApiRequestError } from '../api/client';
import { AgendaForm, draftFromWorkshop, validateDraft, type AgendaDraft, type DraftErrors } from '../components/AgendaForm';
import { Button, ErrorNote, useTask } from '../components/ui';
import { useHub } from '../store/context';

export function AgendaScreen({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const w = snapshot.workshop;
  const [draft, setDraft] = useState<AgendaDraft>(() => draftFromWorkshop(w));
  const [baseRevision, setBaseRevision] = useState(w.revision);
  const [dirty, setDirty] = useState(false);
  const [errors, setErrors] = useState<DraftErrors | null>(null);
  const [saved, setSaved] = useState(false);
  const save = useTask(async (input: NonNullable<ReturnType<typeof validateDraft>['input']>) => {
    const r = await hub.api.patchWorkshop(w.id, { ...input, expectedRevision: baseRevision });
    setBaseRevision(r.workshop.revision);
    setDirty(false);
    setSaved(true);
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

  const conflict = save.errorObj instanceof ApiRequestError && save.errorObj.status === 409;
  const running = snapshot.session.status === 'running' || snapshot.session.status === 'paused';
  return (
    <section className="screen" aria-labelledby="ag-title">
      <div className="screen-head">
        <h1 id="ag-title">Agenda</h1>
      </div>
      {running ? <p className="note">The workshop is running. Changes apply immediately; the current section keeps its elapsed time.</p> : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setSaved(false);
          const v = validateDraft(draft);
          setErrors(v.errors);
          if (v.input) void save.run(v.input);
        }}
      >
        <AgendaForm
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
            <p>Someone else changed this agenda (for example from the phone) since you opened it. Your edits were not saved.</p>
            <Button
              onClick={() => {
                setDraft(draftFromWorkshop(w));
                setBaseRevision(w.revision);
                setDirty(false);
                save.setError(null);
              }}
            >
              Load the latest agenda
            </Button>
          </div>
        ) : (
          <ErrorNote error={save.error} />
        )}
        <div className="form-actions">
          <button type="submit" className="btn btn-primary" disabled={save.pending || !dirty}>
            {save.pending ? 'Saving…' : 'Save agenda'}
          </button>
          {dirty ? (
            <Button
              tone="quiet"
              onClick={() => {
                setDraft(draftFromWorkshop(w));
                setBaseRevision(w.revision);
                setDirty(false);
                setErrors(null);
              }}
            >
              Discard changes
            </Button>
          ) : null}
          {saved ? <span role="status">Agenda saved.</span> : null}
        </div>
      </form>
    </section>
  );
}
