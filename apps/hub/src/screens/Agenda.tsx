import { useEffect, useState } from 'react';
import { LIMITS, randomId, type AgendaSection as AgendaItem, type Snapshot } from '@stagehand/shared';
import { ApiRequestError } from '../api/client';
import { Button, ConfirmButton, Empty, ErrorNote, Field, Icon, useTask } from '../components/ui';
import { useHub } from '../store/context';

/** Long enough to say what comes next, short enough for one line on the glasses. */
export const AGENDA_TITLE_MAX = 32;

interface Item {
  id: string;
  title: string;
}

const itemsOf = (sections: AgendaItem[]): Item[] => sections.map((s) => ({ id: s.id, title: s.title }));

/**
 * What the server stores for an item. The agenda is only an order of titles: the length is an
 * even split kept for the stored shape, and there is no cue.
 */
export function agendaSections(items: Item[], totalDurationSec: number): AgendaItem[] {
  const each = Math.max(30, Math.floor(totalDurationSec / Math.max(1, items.length)));
  return items.map((i) => ({ id: i.id, title: i.title, plannedSec: each, cue: '' }));
}

/**
 * The agenda: an ordered list of short items, written from the materials or by hand, which the
 * teacher steps through on Live and on the glasses. Edits are kept here until they are saved.
 */
export function AgendaSection({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const w = snapshot.workshop;
  const [items, setItems] = useState<Item[]>(() => itemsOf(w.sections));
  const [baseRevision, setBaseRevision] = useState(w.revision);
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const [text, setText] = useState('');
  const [addErr, setAddErr] = useState<string | null>(null);
  const [announce, setAnnounce] = useState('');

  // Follow newer changes from elsewhere, but never over edits that are not saved yet
  // (and never back to an older copy that arrives late).
  useEffect(() => {
    if (!dirty && w.revision > baseRevision) {
      setItems(itemsOf(w.sections));
      setBaseRevision(w.revision);
    }
  }, [w, dirty, baseRevision]);

  const adopt = (workshop: { sections: AgendaItem[]; revision: number }) => {
    setItems(itemsOf(workshop.sections));
    setBaseRevision(workshop.revision);
    setDirty(false);
  };
  const save = useTask(async () => {
    const r = await hub.api.patchWorkshop(w.id, { sections: agendaSections(items, w.totalDurationSec), expectedRevision: baseRevision });
    adopt(r.workshop);
    setSaved(true);
    await hub.refresh();
  });
  const generate = useTask(async () => {
    const r = await hub.api.generateAgenda(w.id);
    adopt(r.workshop);
    setSaved(false);
    save.setError(null);
    await hub.refresh();
  });
  const change = (next: Item[]) => {
    setItems(next);
    setDirty(true);
    setSaved(false);
  };
  const reset = () => {
    adopt(w);
    save.setError(null);
  };
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= items.length) return;
    const next = items.slice();
    [next[i], next[j]] = [next[j]!, next[i]!];
    change(next);
    setAnnounce(`Moved “${items[i]!.title}” to position ${j + 1}.`);
  };
  const add = () => {
    const t = text.trim();
    if (!t) {
      setAddErr('Write the item.');
      return;
    }
    setAddErr(null);
    change([...items, { id: randomId('sec'), title: t.slice(0, AGENDA_TITLE_MAX) }]);
    setText('');
  };

  const full = items.length >= LIMITS.sectionsMax;
  const busy = generate.pending || save.pending;
  const conflict = save.errorObj instanceof ApiRequestError && save.errorObj.status === 409;
  const generateLabel = generate.pending ? 'Writing the agenda…' : 'Write from my materials';
  return (
    <section className="plan-section" aria-labelledby="ag-title">
      <h2 id="ag-title">Agenda</h2>
      <p className="hint">The order you plan to teach in. You step through it by hand on Live and on the glasses.</p>
      {items.length === 0 ? (
        <Empty icon="doc" title="No agenda yet">
          <p>Stagehand can write one from your slides and other materials, or you can add the items yourself.</p>
        </Empty>
      ) : (
        <ol className="agenda-list" aria-label="Agenda items">
          {items.map((it, i) => (
            <li key={it.id} className="agenda-item" data-testid="agenda-item">
              <span className="agenda-num" aria-hidden="true">
                {i + 1}
              </span>
              <span className="agenda-title">{it.title}</span>
              <span className="agenda-tools">
                <Button tone="quiet" className="btn-icon" onClick={() => move(i, -1)} disabled={busy || i === 0} aria-label={`Move item ${i + 1} up`}>
                  <Icon name="chevron-up" />
                </Button>
                <Button tone="quiet" className="btn-icon" onClick={() => move(i, 1)} disabled={busy || i === items.length - 1} aria-label={`Move item ${i + 1} down`}>
                  <Icon name="chevron-down" />
                </Button>
                <Button tone="quiet" className="btn-icon" onClick={() => change(items.filter((x) => x.id !== it.id))} disabled={busy} aria-label={`Remove item ${i + 1}: ${it.title}`}>
                  <Icon name="trash" />
                </Button>
              </span>
            </li>
          ))}
        </ol>
      )}
      <form
        className="add-agenda"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <Field label="Add item" error={addErr} hint={`Up to ${AGENDA_TITLE_MAX} characters, so it fits one line on the glasses.`}>
          {(id, d) => <input id={id} aria-describedby={d} value={text} maxLength={AGENDA_TITLE_MAX} disabled={full} onChange={(e) => setText(e.target.value)} placeholder="Build the first route" />}
        </Field>
        <Button type="submit" disabled={full || busy}>
          Add item
        </Button>
        {full ? <p className="hint">An agenda holds at most {LIMITS.sectionsMax} items.</p> : null}
      </form>
      {dirty || saved ? (
        <div className="form-actions agenda-save">
          {dirty ? (
            <>
              <Button tone="primary" onClick={() => void save.run()} busy={save.pending} disabled={generate.pending}>
                {save.pending ? 'Saving…' : 'Save agenda'}
              </Button>
              <Button tone="quiet" onClick={reset} disabled={busy}>
                Discard changes
              </Button>
            </>
          ) : null}
          {saved ? <span role="status">Agenda saved.</span> : null}
        </div>
      ) : null}
      {conflict ? (
        <div className="note note-error" role="alert">
          <p>The workshop was changed on another device since you opened it, so your edits were not saved.</p>
          <Button onClick={reset}>Load the latest</Button>
        </div>
      ) : (
        <ErrorNote error={save.error} />
      )}
      <div className="agenda-generate">
        {items.length === 0 ? (
          <Button onClick={() => void generate.run()} busy={generate.pending} disabled={save.pending}>
            {generateLabel}
          </Button>
        ) : (
          <ConfirmButton
            tone="plain"
            confirmLabel="Replace the agenda"
            description="Claude reads your materials and writes a new agenda. The items you have now are replaced."
            onConfirm={() => void generate.run()}
            busy={generate.pending}
            disabled={save.pending}
          >
            {generateLabel}
          </ConfirmButton>
        )}
        {generate.pending ? (
          <p className="hint" role="status">
            Claude is reading your materials. This can take up to a minute.
          </p>
        ) : null}
        <ErrorNote error={generate.error} />
      </div>
      <p className="sr-only" aria-live="polite">
        {announce}
      </p>
    </section>
  );
}
