import { useSyncExternalStore } from 'react';
import { HOURGLASS, hourglassBitmap } from '@stagehand/shared';
import type { GlassesController } from '../glasses/controller';
import type { GlassesInput } from '../glasses/input';
import { useHubState } from '../store/context';
import { isGlassesConfirmed } from '../status';
import { Button, timeAgo } from './ui';

function useController(c: GlassesController) {
  return useSyncExternalStore(c.ui.subscribe, c.ui.get, c.ui.get);
}

/** The same pixels the glasses get, as an SVG of lit squares. */
function Hourglass({ level }: { level: number }) {
  const px = hourglassBitmap(level);
  return (
    <svg className="g2-icon" viewBox={`0 0 ${HOURGLASS.width} ${HOURGLASS.height}`} shapeRendering="crispEdges" aria-hidden="true">
      {px.map((on, i) => (on ? <rect key={i} x={i % HOURGLASS.width} y={Math.floor(i / HOURGLASS.width)} width="1" height="1" fill="currentColor" /> : null))}
    </svg>
  );
}

/** 576×288 monochrome rendering of exactly the text that would be sent to the glasses. */
export function GlassesScreen({ controller }: { controller: GlassesController }) {
  const ui = useController(controller);
  const page = ui.page;
  // The device shows two rows and scrolls the rest: show the two that hold the selection.
  const menu = page?.menu ?? [];
  const icon = page?.icon ?? null;
  const first = Math.max(0, Math.min(ui.selection - 1, menu.length - 2));
  return (
    <div className="g2" role="img" aria-label={page ? `Glasses display: ${page.header}. ${page.body}` : 'Glasses display: empty'}>
      <div className="g2-canvas">
        {icon !== null ? <Hourglass level={icon} /> : null}
        <pre className={`g2-hdr ${icon !== null ? 'has-icon' : ''}`}>{page?.header ?? ''}</pre>
        <pre className="g2-body">{page?.body ?? ''}</pre>
        <div className="g2-bottom">
          <ul className="g2-menu">
            {menu.slice(first, first + 2).map((m, k) => (
              <li key={`${m.action}-${first + k}`} className={first + k === ui.selection ? 'is-sel' : undefined}>
                {m.label}
              </li>
            ))}
          </ul>
          <pre className="g2-foot">{page?.footer ?? ''}</pre>
        </div>
      </div>
    </div>
  );
}

/** Desktop only: the same page text in a browser box. Always labelled as a preview, never as the real display. */
export function GlassesPreview({ controller }: { controller: GlassesController }) {
  const send = (i: GlassesInput) => void controller.handleInput(i);
  return (
    <section className="glasses-preview" aria-labelledby="g2-title">
      <div className="glasses-head">
        <h2 className="subhead" id="g2-title">
          On the glasses
        </h2>
        <p className="preview-label" data-testid="preview-label">
          Browser preview, not real glasses
        </p>
      </div>
      <div
        className="g2-wrap"
        tabIndex={0}
        aria-label="Glasses preview. Arrow keys move, Enter taps, Backspace double-taps."
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp') send({ type: 'up' });
          else if (e.key === 'ArrowDown') send({ type: 'down' });
          else if (e.key === 'Enter' || e.key === ' ') send({ type: 'click' });
          else if (e.key === 'Backspace' || e.key === 'Escape') send({ type: 'double' });
          else return;
          e.preventDefault();
        }}
      >
        <GlassesScreen controller={controller} />
      </div>
      <details className="try-controls">
        <summary>Try the controls</summary>
        <div className="preview-pad" role="group" aria-label="Emulated glasses gestures">
          <Button onClick={() => send({ type: 'up' })}>Scroll up</Button>
          <Button onClick={() => send({ type: 'down' })}>Scroll down</Button>
          <Button onClick={() => send({ type: 'click' })}>Tap</Button>
          <Button onClick={() => send({ type: 'double' })}>Double-tap</Button>
        </div>
        <p className="hint">Scroll moves the selection, tap runs it, double-tap goes back. These act on the real workshop.</p>
      </details>
    </section>
  );
}

/** Phone UI inside the Even app: what was actually sent through the SDK and whether it worked. */
export function GlassesSdkPanel({ controller }: { controller: GlassesController }) {
  const st = useHubState();
  const g = st.glasses;
  const ok = isGlassesConfirmed(g);
  return (
    <section className="glasses-sdk" aria-labelledby="g2-title">
      <h2 className="subhead" id="g2-title">
        Glasses
      </h2>
      <dl className="facts">
        <div>
          <dt>Rendering</dt>
          <dd data-testid="sdk-render-state">
            {g?.lastRenderOk === false ? 'Failed: the Even SDK rejected the last page' : ok ? 'Confirmed through the Even SDK' : 'Waiting for first render'}
          </dd>
        </div>
        <div>
          <dt>Glasses link</dt>
          <dd>
            {g?.connectType ?? 'unknown'}
            {g?.model ? `, ${g.model.toUpperCase()}` : ''}
          </dd>
        </div>
        <div>
          <dt>Battery</dt>
          <dd>
            {g?.batteryLevel != null ? `${g.batteryLevel}%` : 'unknown'}
            {g?.isWearing === false ? ', not worn' : ''}
          </dd>
        </div>
        <div>
          <dt>Last render</dt>
          <dd>{timeAgo(g?.lastRenderAt ?? null)}</dd>
        </div>
      </dl>
      {st.glassesError ? (
        <p className="note note-error" role="alert">
          {st.glassesError}
        </p>
      ) : null}
      <details>
        <summary>Text sent to the glasses</summary>
        <GlassesScreen controller={controller} />
      </details>
    </section>
  );
}
