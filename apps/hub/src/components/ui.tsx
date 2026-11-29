import { useCallback, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { describeError } from '../api/client';
import { LEVEL_WORD, type Level } from '../status';

type Tone = 'primary' | 'quiet' | 'danger' | 'plain';

export function Button({
  tone = 'plain',
  busy = false,
  className = '',
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: Tone; busy?: boolean; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button type="button" {...rest} className={`btn btn-${tone} ${className}`} aria-busy={busy || undefined} disabled={rest.disabled || busy}>
      {children}
    </button>
  );
}

/**
 * Icons in the Even style: pixel art on a 24px frame, drawn from 2px square units (a 12×12 grid),
 * so corners are stepped and there are no curves. One `#` is one unit.
 */
const ICONS = {
  gear: ['............', '.....##.....', '..#.####.#..', '...######...', '..###..###..', '.###....###.', '.###....###.', '..###..###..', '...######...', '..#.####.#..', '.....##.....', '............'],
  back: ['............', '.......#....', '......#.....', '.....#......', '....#.......', '...#........', '...#........', '....#.......', '.....#......', '......#.....', '.......#....', '............'],
  'chevron-up': ['............', '............', '............', '.....##.....', '....#..#....', '...#....#...', '..#......#..', '.#........#.', '............', '............', '............', '............'],
  'chevron-down': ['............', '............', '............', '............', '.#........#.', '..#......#..', '...#....#...', '....#..#....', '.....##.....', '............', '............', '............'],
  alert: ['............', '.....##.....', '.....##.....', '....#..#....', '....#..#....', '...#.##.#...', '...#.##.#...', '..#..##..#..', '..#......#..', '.#...##...#.', '.#........#.', '.##########.'],
  check: ['............', '............', '............', '.........#..', '........#...', '.......#....', '..#...#.....', '...#.#......', '....#.......', '............', '............', '............'],
  plus: ['............', '............', '.....##.....', '.....##.....', '.....##.....', '..########..', '..########..', '.....##.....', '.....##.....', '.....##.....', '............', '............'],
  chat: ['............', '.##########.', '.#........#.', '.#........#.', '.#.##.##..#.', '.#........#.', '.#........#.', '.###.######.', '...#.#......', '...##.......', '...#........', '............'],
  question: ['............', '...######...', '..#......#..', '..#......#..', '.........#..', '.......##...', '.....##.....', '.....#......', '.....#......', '............', '.....#......', '............'],
  calendar: ['............', '...#....#...', '.##########.', '.#.#....#.#.', '.##########.', '.#........#.', '.#.##.##..#.', '.#........#.', '.#.##.##..#.', '.#........#.', '.##########.', '............'],
  doc: ['............', '..######....', '..#....##...', '..#.....##..', '..#......#..', '..#.####.#..', '..#......#..', '..#.####.#..', '..#......#..', '..#......#..', '..########..', '............'],
} as const;

export type IconName = keyof typeof ICONS;

const ICON_PATHS = Object.fromEntries(
  Object.entries(ICONS).map(([name, rows]) => [
    name,
    rows.flatMap((row, y) => [...row].flatMap((c, x) => (c === '#' ? [`M${x * 2} ${y * 2}h2v2h-2z`] : []))).join(''),
  ]),
) as Record<IconName, string>;

export function Icon({ name, size = 24 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="currentColor" shapeRendering="crispEdges" aria-hidden="true" focusable="false">
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

/** Two-step confirmation: the first press opens a dialog, the button in the dialog runs the action. */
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
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <>
      <Button ref={trigger} tone={tone === 'danger' ? 'quiet' : tone} className={tone === 'danger' ? 'is-destructive' : ''} aria-haspopup="dialog" onClick={() => setOpen(true)} busy={busy} disabled={disabled}>
        {children}
      </Button>
      {open
        ? createPortal(
            <div
              className="overlay"
              onClick={(e) => {
                if (e.target === e.currentTarget) close();
              }}
            >
              <div
                className="dialog"
                role="alertdialog"
                aria-modal="true"
                aria-labelledby={titleId}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    close();
                    return;
                  }
                  if (e.key !== 'Tab') return;
                  // Keep the focus inside the dialog.
                  const buttons = [...e.currentTarget.querySelectorAll('button')];
                  const first = buttons[0];
                  const last = buttons[buttons.length - 1];
                  if (e.shiftKey && document.activeElement === first) {
                    e.preventDefault();
                    last?.focus();
                  } else if (!e.shiftKey && document.activeElement === last) {
                    e.preventDefault();
                    first?.focus();
                  }
                }}
              >
                <p className="dialog-title" id={titleId}>
                  {children}?
                </p>
                <div className="dialog-actions">
                  <Button
                    tone={tone}
                    autoFocus
                    onClick={() => {
                      setOpen(false);
                      onConfirm();
                    }}
                  >
                    {confirmLabel}
                  </Button>
                  <Button tone="quiet" onClick={close}>
                    Cancel
                  </Button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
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

/** Pixel shapes on a 10px frame. The shape differs per level, so state is never conveyed by colour alone. */
const MARKS: Record<Level, string> = {
  ok: 'M2 0h6v2h2v6h-2v2h-6v-2h-2v-6h2z',
  warn: 'M4 0h2v2h1v2h1v2h1v2h1v2h-10v-2h1v-2h1v-2h1v-2h1z',
  error: 'M0 0h10v10h-10z',
  unknown: 'M2 0h6v2h2v6h-2v2h-6v-2h-2v-6h2zM2 2v6h6v-6z',
};

export function StatusMark({ level }: { level: Level }) {
  return (
    <svg className={`mark mark-${level}`} width="10" height="10" viewBox="0 0 10 10" fill="currentColor" fillRule="evenodd" shapeRendering="crispEdges" aria-hidden="true" focusable="false">
      <path d={MARKS[level]} />
    </svg>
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
      <div className="switch-text">
        <label htmlFor={id}>{label}</label>
        {hint ? (
          <p className="hint" id={`${id}-hint`}>
            {hint}
          </p>
        ) : null}
      </div>
      <input id={id} type="checkbox" role="switch" checked={checked} disabled={disabled} aria-describedby={hint ? `${id}-hint` : undefined} onChange={(e) => onChange(e.target.checked)} />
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

export function Empty({ title, icon = 'chat', children }: { title: string; icon?: IconName; children?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} />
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
