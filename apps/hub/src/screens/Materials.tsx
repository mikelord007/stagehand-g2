import { useEffect, useState } from 'react';
import { AddContextSourceRequest, type ContextSource, type Snapshot, type WorkshopContext } from '@stagehand/shared';
import { Button, Empty, ErrorNote, Field, StatusMark, timeAgo, useTask } from '../components/ui';
import type { Level } from '../status';
import { useHub, useLocalNow } from '../store/context';
import { AgendaSection } from './Agenda';
import { RemindersSection } from './Reminders';
import { WorkshopSection } from './Workshop';

export const SOURCE_KIND_NAME: Record<ContextSource['kind'], string> = {
  calendar_event: 'Calendar event',
  google_slides: 'Google Slides',
  google_doc: 'Google Doc',
  google_sheet: 'Google Sheet',
  pdf: 'PDF',
  web_page: 'Web page',
  note: 'Note',
};

const NOTE_TEXT_MAX = 20000;

function contextLevel(c: WorkshopContext['status']): Level {
  return c === 'ready' ? 'ok' : c === 'failed' ? 'warn' : 'unknown';
}

function statusLine(ctx: WorkshopContext, now: number): string {
  const n = ctx.sources.length;
  const count = `${n} ${n === 1 ? 'source' : 'sources'}`;
  switch (ctx.status) {
    case 'empty':
      return 'No materials yet.';
    case 'building':
      return `Claude is reading ${count}…`;
    case 'ready':
      return `Ready, ${count}, updated ${timeAgo(ctx.updatedAt, now)}`;
    case 'failed':
      return `Could not read the materials${ctx.error ? `: ${ctx.error}` : '.'}`;
  }
}

/**
 * Workshop context: the calendar event, its slides/docs and any links or notes the teacher adds.
 * Answer drafts are grounded only in these.
 */
/** The Materials tab: the workshop's title and length, its agenda and reminders, then what answers are drafted from. */
export function MaterialsScreen({ snapshot }: { snapshot: Snapshot }) {
  return (
    <section className="screen plan" aria-labelledby="mat-title">
      <div className="screen-head">
        <h1 id="mat-title">Materials</h1>
      </div>
      {/* Remount per workshop so a draft never leaks into another workshop. */}
      <WorkshopSection key={snapshot.workshop.id} snapshot={snapshot} />
      <AgendaSection key={`ag-${snapshot.workshop.id}`} snapshot={snapshot} />
      <RemindersSection key={`rem-${snapshot.workshop.id}`} snapshot={snapshot} />
      <MaterialsList snapshot={snapshot} />
    </section>
  );
}

function MaterialsList({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const now = useLocalNow(10_000);
  const wid = snapshot.workshop.id;
  const [ctx, setCtx] = useState<WorkshopContext | null>(null);
  const load = useTask(async () => setCtx(await hub.api.getContext(wid)));
  const { run: reload } = load;
  // Refetch whenever the snapshot's context summary changes (e.g. a rebuild finished).
  const { status, sourceCount, updatedAt } = snapshot.context;
  useEffect(() => {
    void reload();
  }, [reload, wid, status, sourceCount, updatedAt]);
  const mutate = useTask(async (f: () => Promise<WorkshopContext>) => setCtx(await f()));
  const remove = (id: string) => void mutate.run(() => hub.api.removeContextSource(wid, id));

  return (
    <section className="plan-section" aria-labelledby="mt-title">
      <div className="list-head">
        <h2 id="mt-title">Sources</h2>
        <Button tone="quiet" className="btn-sm" onClick={() => void mutate.run(() => hub.api.rebuildContext(wid))} busy={mutate.pending} disabled={!ctx || ctx.sources.length === 0 || ctx.status === 'building'}>
          Rebuild
        </Button>
      </div>
      <p className="hint">Answers are drafted only from these materials, which are sent to Anthropic's Claude to build a short brief.</p>
      <ErrorNote error={load.error && !ctx ? load.error : null} />
      {ctx ? (
        <>
          <p className="ai-state" role="status" data-testid="materials-status">
            <StatusMark level={contextLevel(ctx.status)} /> {statusLine(ctx, now)}
          </p>
          <ErrorNote error={mutate.error} />
          {ctx.sources.length === 0 ? (
            <Empty icon="doc" title="No materials yet">
              <p>Add a link to slides, a doc or a web page, or paste a note.</p>
            </Empty>
          ) : (
            <ul className="sources" aria-label="Sources">
              {ctx.sources.map((src) => (
                <SourceItem key={src.id} src={src} onRemove={remove} busy={mutate.pending} />
              ))}
            </ul>
          )}
          {ctx.brief ? (
            <details className="brief-more">
              <summary>Claude's brief of these materials</summary>
              <p className="brief">{ctx.brief}</p>
            </details>
          ) : null}
          <AddSource workshopId={wid} onAdded={setCtx} />
        </>
      ) : load.pending ? (
        <p className="loading" role="status">
          Loading materials…
        </p>
      ) : null}
    </section>
  );
}

function SourceItem({ src, onRemove, busy }: { src: ContextSource; onRemove: (id: string) => void; busy: boolean }) {
  const state = src.status === 'ok' ? null : src.status === 'failed' ? `Failed${src.error ? `: ${src.error}` : ''}` : `Skipped${src.error ? `: ${src.error}` : ''}`;
  return (
    <li className="source" data-testid="source">
      <div className="source-main">
        <p className="source-title">
          {src.url && /^https?:\/\//i.test(src.url) ? (
            <a href={src.url} target="_blank" rel="noopener noreferrer">
              {src.title || src.url}
            </a>
          ) : (
            src.title
          )}
        </p>
        <p className="source-meta">
          <span>
            {SOURCE_KIND_NAME[src.kind]}, {src.manual ? 'added by you' : 'from the calendar event'}
          </span>
          {src.status === 'ok' && src.chars > 0 ? <span>{src.chars.toLocaleString()} characters</span> : null}
          {state ? <span className={`tag ${src.status === 'failed' ? 'tag-warn' : ''}`}>{state}</span> : null}
        </p>
      </div>
      <Button tone="quiet" onClick={() => onRemove(src.id)} disabled={busy} aria-label={`Remove ${src.title || 'source'}`}>
        Remove
      </Button>
    </li>
  );
}

function AddSource({ workshopId, onAdded }: { workshopId: string; onAdded: (c: WorkshopContext) => void }) {
  const hub = useHub();
  const [mode, setMode] = useState<'link' | 'note'>('link');
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [fieldErr, setFieldErr] = useState<string | null>(null);
  const add = useTask(async (req: AddContextSourceRequest) => {
    onAdded(await hub.api.addContextSource(workshopId, req));
    setUrl('');
    setTitle('');
    setText('');
  });
  return (
    <form
      className="add-source"
      aria-labelledby="add-src-title"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const candidate = mode === 'link' ? { kind: 'link' as const, url: url.trim() } : { kind: 'note' as const, title: title.trim(), text: text.trim() };
        const parsed = AddContextSourceRequest.safeParse(candidate);
        if (!parsed.success || (parsed.data.kind === 'link' && !/^https?:\/\//i.test(parsed.data.url))) {
          setFieldErr(mode === 'link' ? 'Enter a full link starting with https://' : 'A note needs a title and some text.');
          return;
        }
        setFieldErr(null);
        void add.run(parsed.data);
      }}
    >
      <h3 className="subhead" id="add-src-title">
        Add material
      </h3>
      <div className="segmented" role="radiogroup" aria-label="Kind of material">
        <label className={mode === 'link' ? 'is-on' : undefined}>
          <input type="radio" name="src-kind" checked={mode === 'link'} onChange={() => setMode('link')} />
          Link
        </label>
        <label className={mode === 'note' ? 'is-on' : undefined}>
          <input type="radio" name="src-kind" checked={mode === 'note'} onChange={() => setMode('note')} />
          Note
        </label>
      </div>
      {mode === 'link' ? (
        <Field label="Link address" hint="Slides, a doc or any public page. Drive links need the connected Google account to have access." error={fieldErr}>
          {(id, d) => <input id={id} aria-describedby={d} type="url" inputMode="url" placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} />}
        </Field>
      ) : (
        <>
          <Field label="Note title" error={fieldErr}>
            {(id, d) => <input id={id} aria-describedby={d} maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />}
          </Field>
          <Field label="Note text" hint={`${text.length.toLocaleString()}/${NOTE_TEXT_MAX.toLocaleString()}. For example setup steps, common errors and their fixes.`}>
            {(id, d) => <textarea id={id} aria-describedby={d} rows={6} maxLength={NOTE_TEXT_MAX} value={text} onChange={(e) => setText(e.target.value)} />}
          </Field>
        </>
      )}
      <ErrorNote error={add.error} />
      <div className="form-actions">
        <button type="submit" className="btn btn-plain" disabled={add.pending}>
          {add.pending ? 'Adding…' : mode === 'link' ? 'Add link' : 'Add note'}
        </button>
      </div>
    </form>
  );
}
