import { useEffect, useState } from 'react';
import { AddContextSourceRequest, type ContextSource, type Snapshot, type WorkshopContext } from '@stagehand/shared';
import { Button, Empty, ErrorNote, Field, StatusMark, timeAgo, useTask } from '../components/ui';
import type { Level } from '../status';
import { useHub, useHubState, useLocalNow } from '../store/context';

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
      return `Ready · ${count} · updated ${timeAgo(ctx.updatedAt, now)}`;
    case 'failed':
      return `Could not read the materials${ctx.error ? `: ${ctx.error}` : '.'}`;
  }
}

/**
 * Workshop context: the calendar event, its slides/docs and any links or notes the teacher adds.
 * Answer drafts are grounded only in these. The owner edits; a paired phone can view.
 */
export function MaterialsScreen({ snapshot }: { snapshot: Snapshot }) {
  const hub = useHub();
  const { config } = useHubState();
  const now = useLocalNow(10_000);
  const isOwner = config.role === 'owner';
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
    <section className="screen" aria-labelledby="mt-title">
      <div className="screen-head">
        <h1 id="mt-title">Materials</h1>
        {isOwner ? (
          <Button onClick={() => void mutate.run(() => hub.api.rebuildContext(wid))} busy={mutate.pending} disabled={!ctx || ctx.sources.length === 0 || ctx.status === 'building'}>
            Rebuild
          </Button>
        ) : null}
      </div>
      <p className="hint">
        Suggested answers are drafted only from these materials. If the answer is not in them, Stagehand says so instead of guessing. Materials and linked
        pages are sent to Anthropic's Claude to build a short brief.
      </p>
      <ErrorNote error={load.error && !ctx ? load.error : null} />
      {ctx ? (
        <>
          <p className="ai-state" role="status" data-testid="materials-status">
            <StatusMark level={contextLevel(ctx.status)} /> {statusLine(ctx, now)}
          </p>
          <ErrorNote error={mutate.error} />
          {ctx.sources.length === 0 ? (
            <Empty title="No materials yet">
              <p>
                {isOwner
                  ? 'Add links to slides, docs or web pages, or paste a note. Workshops created from Google Calendar bring their event description and attachments.'
                  : 'The owner can add materials on the dashboard.'}
              </p>
            </Empty>
          ) : (
            <ul className="sources" aria-label="Sources">
              {ctx.sources.map((src) => (
                <SourceItem key={src.id} src={src} canEdit={isOwner} onRemove={remove} busy={mutate.pending} />
              ))}
            </ul>
          )}
          {ctx.brief ? (
            <details className="panel">
              <summary>Claude's brief of these materials</summary>
              <p className="brief">{ctx.brief}</p>
            </details>
          ) : null}
          {isOwner ? <AddSource workshopId={wid} onAdded={setCtx} /> : <p className="note">Adding or removing materials requires the owner dashboard.</p>}
        </>
      ) : load.pending ? (
        <p className="loading" role="status">
          Loading materials…
        </p>
      ) : null}
    </section>
  );
}

function SourceItem({ src, canEdit, onRemove, busy }: { src: ContextSource; canEdit: boolean; onRemove: (id: string) => void; busy: boolean }) {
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
          {SOURCE_KIND_NAME[src.kind]} · {src.manual ? 'added by you' : 'from the calendar event'}
          {src.status === 'ok' && src.chars > 0 ? ` · ${src.chars.toLocaleString()} characters` : ''}
        </p>
        {state ? (
          <p className="source-meta">
            <span className={`badge ${src.status === 'failed' ? 'badge-warn' : ''}`}>{state}</span>
          </p>
        ) : null}
      </div>
      {canEdit ? (
        <Button tone="quiet" onClick={() => onRemove(src.id)} disabled={busy} aria-label={`Remove ${src.title || 'source'}`}>
          Remove
        </Button>
      ) : null}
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
      className="panel"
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
      <h2 className="panel-title" id="add-src-title">
        Add material
      </h2>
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
        <Field label="Link address" hint="Slides, a doc, a README or any public web page. Google Drive links need the connected account to have access." error={fieldErr}>
          {(id, d) => <input id={id} aria-describedby={d} type="url" inputMode="url" placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} />}
        </Field>
      ) : (
        <>
          <Field label="Note title" error={fieldErr}>
            {(id, d) => <input id={id} aria-describedby={d} maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} />}
          </Field>
          <Field label="Note text" hint={`${text.length.toLocaleString()}/${NOTE_TEXT_MAX.toLocaleString()} — e.g. setup steps, common errors and their fixes.`}>
            {(id, d) => <textarea id={id} aria-describedby={d} rows={6} maxLength={NOTE_TEXT_MAX} value={text} onChange={(e) => setText(e.target.value)} />}
          </Field>
        </>
      )}
      <ErrorNote error={add.error} />
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={add.pending}>
          {add.pending ? 'Adding…' : mode === 'link' ? 'Add link' : 'Add note'}
        </button>
      </div>
    </form>
  );
}
