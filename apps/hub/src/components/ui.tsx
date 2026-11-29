import { useCallback, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { describeError } from '../api/client';
import { LEVEL_WORD, type Level } from '../status';

type Tone = 'primary' | 'quiet' | 'danger' | 'plain';

export function Button({
  tone = 'plain',
  busy = false,
  className = '',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: Tone; busy?: boolean }) {
  return (
    <button type="button" {...rest} className={`btn btn-${tone} ${className}`} aria-busy={busy || undefined} disabled={rest.disabled || busy}>
      {children}
    </button>
  );
}

/** Two-step confirmation inline (no modal): first press arms, second press runs. */
export function ConfirmButton({
  onConfirm,
  children,
  confirmLabel,
  tone = 'danger',
  busy,
  disabled,
}: {
  onConfirm: () => void;
  children: ReactNode;
  confirmLabel: string;
  tone?: Tone;
  busy?: boolean;
  disabled?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 6000);
    return () => clearTimeout(t);
  }, [armed]);
  if (!armed) {
    return (
      <Button tone={tone === 'danger' ? 'quiet' : tone} className={tone === 'danger' ? 'is-destructive' : ''} onClick={() => setArmed(true)} busy={busy} disabled={disabled}>
        {children}
      </Button>
    );
  }
  return (
    <span className="confirm" role="group" aria-label="Confirm">
      <Button tone={tone} onClick={() => { setArmed(false); onConfirm(); }} autoFocus>
        {confirmLabel}
      </Button>
      <Button tone="quiet" onClick={() => setArmed(false)}>
        Cancel
      </Button>
    </span>
  );
}

/**
 * A page that must open in the system browser (Google refuses to sign in inside an embedded WebView).
 * In a normal browser, open a blank tab inside the click (so the popup blocker allows it) and point it
 * at the address once it is known. Returns null when no tab could be opened.
 */
export function openBlankTab(): Window | null {
  try {
    return typeof window.open === 'function' ? window.open('', '_blank') : null;
  } catch {
    return null;
  }
}

/** Point a tab from `openBlankTab` at `url`, or try to open a new one. False when neither worked. */
export function openInBrowser(url: string, tab: Window | null = null): boolean {
  try {
    if (tab && !tab.closed) {
      tab.opener = null;
      tab.location.href = url;
      return true;
    }
    return typeof window.open === 'function' && Boolean(window.open(url, '_blank', 'noopener'));
  } catch {
    return false;
  }
}

/**
 * The visible way out when a page could not be opened by itself (inside the Even app a new
 * tab may not leave the app): the link, and a button that copies it for the phone's browser.
 */
export function BrowserLink({ url, label }: { url: string; label: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'manual'>('idle');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setState('copied');
    } catch {
      setState('manual');
    }
  };
  return (
    <div className="browser-link">
      <a href={url} target="_blank" rel="noopener noreferrer">
        {label}
      </a>
      <Button tone="quiet" className="btn-sm" onClick={() => void copy()}>
        {state === 'copied' ? 'Link copied' : 'Copy link'}
      </Button>
      <span className="sr-only" role="status">
        {state === 'copied' ? 'Link copied.' : ''}
      </span>
      {state === 'manual' ? (
        <input className="browser-link-url" readOnly value={url} aria-label="Link to copy" onFocus={(e) => e.currentTarget.select()} />
      ) : null}
    </div>
  );
}

export function StatusMark({ level }: { level: Level }) {
  // Shape differs per level so state is never conveyed by color alone.
  const glyph = { ok: '●', warn: '▲', error: '■', unknown: '○' }[level];
  return (
    <span className={`mark mark-${level}`} aria-hidden="true">
      {glyph}
    </span>
  );
}

export function LevelText({ level }: { level: Level }) {
  return <span className="sr-only">{LEVEL_WORD[level]}: </span>;
}

export function ErrorNote({ error, children }: { error: string | null | undefined; children?: ReactNode }) {
  if (!error) return null;
  return (
    <p className="note note-error" role="alert">
      {error}
      {children}
    </p>
  );
}

export function Field({
  label,
  hint,
  children,
  error,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  children: (id: string, describedBy: string | undefined) => ReactNode;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errId = `${id}-err`;
  const describedBy = [hint ? hintId : null, error ? errId : null].filter(Boolean).join(' ') || undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id, describedBy)}
      {hint ? (
        <p className="hint" id={hintId}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="field-error" id={errId} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Wraps an async handler with pending + error state. */
export function useTask<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorObj, setErrorObj] = useState<unknown>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(async (...args: A): Promise<R | undefined> => {
    setPending(true);
    setError(null);
    setErrorObj(null);
    try {
      return await fnRef.current(...args);
    } catch (e) {
      if (mounted.current) {
        setError(describeError(e));
        setErrorObj(e);
      }
      return undefined;
    } finally {
      if (mounted.current) setPending(false);
    }
  }, []);
  const reset = useCallback((msg: string | null) => {
    setError(msg);
    if (msg === null) setErrorObj(null);
  }, []);
  return { run, pending, error, errorObj, setError: reset };
}

/** A labelled on/off switch (a checkbox with the switch role). */
export function Switch({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className={`switch ${disabled ? 'is-disabled' : ''}`}>
      <input id={id} type="checkbox" role="switch" checked={checked} disabled={disabled} aria-describedby={hint ? `${id}-hint` : undefined} onChange={(e) => onChange(e.target.checked)} />
      <div className="switch-text">
        <label htmlFor={id}>{label}</label>
        {hint ? (
          <p className="hint" id={`${id}-hint`}>
            {hint}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The Stagehand mark: three strips of spike tape (the tape a stagehand puts on the stage floor
 * to mark positions) laid as an S. Solid shapes only. The same drawing is in `public/logo.svg`,
 * the favicon and the extension icons.
 */
export function Logo({ size = 22 }: { size?: number }) {
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <rect className="logo-a" x="6.5" y="1.5" width="24" height="10" rx="1.5" transform="rotate(-5 18.5 6.5)" />
      <rect className="logo-b" x="1.5" y="20.5" width="24" height="10" rx="1.5" transform="rotate(-5 13.5 25.5)" />
      <rect className="logo-c" x="0.5" y="11" width="31" height="10" rx="1.5" transform="rotate(37 16 16)" />
    </svg>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children ? <div className="empty-body">{children}</div> : null}
    </div>
  );
}

export function timeAgo(ms: number | null, now = Date.now()): string {
  if (ms === null) return 'never';
  const d = Math.max(0, now - ms);
  if (d < 10_000) return 'just now';
  if (d < 60_000) return `${Math.floor(d / 1000)} s ago`;
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} min ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} h ago`;
  return new Date(ms).toLocaleDateString();
}

export function clockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
