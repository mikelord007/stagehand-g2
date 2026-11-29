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
 * Icons in the Even style: pixel art on a 32px artboard drawn from 2px units (a 16×16 grid, one unit
 * of padding), shown at 24px. Thin single-unit lines, stepped corners, no curves. One `#` is one unit.
 * The shapes follow Even's own set where it has one (chevrons, cross, add, trash, complete, alert, info,
 * FAQs, settings, message, calendar, quick note, network error, loading).
 */
const ICONS = {
  gear: ['................', '......####......', '..##..#..#..##..', '.#..###..###..#.', '.#............#.', '..#...####...#..', '.##..#....#..##.', '.#...#....#...#.', '.#...#....#...#.', '.##..#....#..##.', '..#...####...#..', '.#............#.', '.#..###..###..#.', '..##..#..#..##..', '......####......', '................'],
  back: ['................', '................', '..........#.....', '.........#......', '........#.......', '.......#........', '......#.........', '.....#..........', '....#...........', '.....#..........', '......#.........', '.......#........', '........#.......', '.........#......', '..........#.....', '................'],
  'chevron-right': ['................', '................', '.....#..........', '......#.........', '.......#........', '........#.......', '.........#......', '..........#.....', '...........#....', '..........#.....', '.........#......', '........#.......', '.......#........', '......#.........', '.....#..........', '................'],
  'chevron-up': ['................', '................', '................', '................', '.......##.......', '......#..#......', '.....#....#.....', '....#......#....', '...#........#...', '..#..........#..', '.#............#.', '................', '................', '................', '................', '................'],
  'chevron-down': ['................', '................', '................', '................', '................', '.#............#.', '..#..........#..', '...#........#...', '....#......#....', '.....#....#.....', '......#..#......', '.......##.......', '................', '................', '................', '................'],
  close: ['................', '................', '..#..........#..', '...#........#...', '....#......#....', '.....#....#.....', '......#..#......', '.......##.......', '.......##.......', '......#..#......', '.....#....#.....', '....#......#....', '...#........#...', '..#..........#..', '................', '................'],
  plus: ['................', '................', '.......#........', '.......#........', '.......#........', '.......#........', '.......#........', '..###########...', '.......#........', '.......#........', '.......#........', '.......#........', '.......#........', '................', '................', '................'],
  check: ['................', '................', '................', '.............#..', '............#...', '...........#....', '..........#.....', '.........#......', '..#.....#.......', '...#...#........', '....#.#.........', '.....#..........', '................', '................', '................', '................'],
  alert: ['................', '................', '...#########....', '..#.........#...', '..#....#....#...', '..#....#....#...', '..#....#....#...', '..#....#....#...', '..#.........#...', '..#....#....#...', '..#.........#...', '..#.........#...', '...#########....', '................', '................', '................'],
  info: ['................', '................', '...#########....', '..#.........#...', '..#....#....#...', '..#.........#...', '..#...##....#...', '..#....#....#...', '..#....#....#...', '..#....#....#...', '..#...#.#...#...', '..#.........#...', '...#########....', '................', '................', '................'],
  question: ['................', '................', '...#########....', '..#.........#...', '..#...###...#...', '..#..#...#..#...', '..#......#..#...', '..#.....#...#...', '..#....#....#...', '..#.........#...', '..#....#....#...', '..#.........#...', '...#########....', '................', '................', '................'],
  chat: ['................', '................', '...##########...', '..#..........#..', '..#..........#..', '..#..######..#..', '..#..........#..', '..#..........#..', '..#..######..#..', '..#..........#..', '..#..........#..', '.....########...', '..##............', '..#.............', '................', '................'],
  calendar: ['................', '.....#....#.....', '.....#....#.....', '...##########...', '..#..........#..', '..#..........#..', '..############..', '..#..........#..', '..#..#..#..#.#..', '..#..........#..', '..#..........#..', '..#..#..#..#.#..', '..#..........#..', '...##########...', '................', '................'],
  doc: ['................', '....#########...', '...#.........#..', '...#.........#..', '...#..#####..#..', '...#.........#..', '...#.........#..', '...#..#####..#..', '...#.........#..', '...#.........#..', '...#..###....#..', '...#.......###..', '...#.......##...', '...#.......#....', '....#######.....', '................'],
  offline: ['................', '................', '..#.............', '...#............', '....#######.....', '...###.....##...', '..#...#......#..', '.......#........', '......####......', '.....#...##.....', '..........#.....', '...........#....', '.......##...#...', '.............#..', '................', '................'],
  trash: ['................', '......####......', '.....#....#.....', '..############..', '...#........#...', '...#........#...', '...#..#..#..#...', '...#..#..#..#...', '...#..#..#..#...', '...#..#..#..#...', '...#..#..#..#...', '...#..#..#..#...', '...#........#...', '...#........#...', '....########....', '................'],
  loading: ['................', '................', '................', '................', '................', '.....##.........', '.....##.........', '.....###........', '.....###........', '.....#######....', '.....#######....', '................', '................', '................', '................', '................'],
} as const;

export type IconName = keyof typeof ICONS;

const ICON_PATHS = Object.fromEntries(
  Object.entries(ICONS).map(([name, rows]) => [
    name,
    rows.flatMap((row, y) => [...row].flatMap((c, x) => (c === '#' ? [`M${x} ${y}h1v1h-1z`] : []))).join(''),
  ]),
) as Record<IconName, string>;

export function Icon({ name, size = 24 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 16 16" fill="currentColor" shapeRendering="crispEdges" aria-hidden="true" focusable="false">
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

/**
 * A sheet anchored to the bottom of the screen over a 50% black overlay: a centred title, an optional
 * description, then the content (buttons or rows). Escape and a tap on the overlay close it.
 */
export function Sheet({
  title,
  description,
  onClose,
  alert = false,
  closeButton = false,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  onClose: () => void;
  /** A confirmation that interrupts (role alertdialog) rather than a picker. */
  alert?: boolean;
  closeButton?: boolean;
  children: ReactNode;
}) {
  const titleId = useId();
  const descId = useId();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Move the focus into the sheet (onto the sheet itself, so no button is one key press from running).
    ref.current?.focus();
  }, []);
  return createPortal(
    <div
      className="overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        className="sheet"
        tabIndex={-1}
        role={alert ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
            return;
          }
          if (e.key !== 'Tab') return;
          // Keep the focus inside the sheet.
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
        <div className="sheet-head">
          <p className="sheet-title" id={titleId}>
            {title}
          </p>
          {closeButton ? (
            <button type="button" className="icon-btn sheet-close" aria-label="Close" onClick={onClose}>
              <Icon name="close" />
            </button>
          ) : null}
        </div>
        {description ? (
          <p className="sheet-desc" id={descId}>
            {description}
          </p>
        ) : null}
        <div className="sheet-body">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

/** Two-step confirmation: the first press opens a sheet, the button in the sheet runs the action. */
export function ConfirmButton({
  onConfirm,
  children,
  confirmLabel,
  description,
  tone = 'danger',
  busy,
  disabled,
}: {
  onConfirm: () => void;
  children: ReactNode;
  confirmLabel: string;
  /** One line under the title saying what the action does. */
  description?: ReactNode;
  tone?: Tone;
  busy?: boolean;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <>
      <Button ref={trigger} tone={tone === 'danger' ? 'quiet' : tone} className={tone === 'danger' ? 'is-destructive' : ''} aria-haspopup="dialog" onClick={() => setOpen(true)} busy={busy} disabled={disabled}>
        {children}
      </Button>
      {open ? (
        <Sheet alert title={<>{children}?</>} description={description} onClose={close}>
          <Button
            tone={tone}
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
        </Sheet>
      ) : null}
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

/**
 * Small status marks on a 10px frame. The shape differs per level, so state is never conveyed by colour
 * alone: a green square (like the dot beside Even's timers), Even's yellow hint dot, a red triangle,
 * a hollow grey square.
 */
export function StatusMark({ level }: { level: Level }) {
  return (
    <svg className={`mark mark-${level}`} width="10" height="10" viewBox="0 0 10 10" shapeRendering="crispEdges" aria-hidden="true" focusable="false">
      {level === 'ok' ? <path fill="currentColor" d="M2 2h6v6h-6z" /> : null}
      {level === 'warn' ? (
        <>
          <path className="mark-ring" d="M3 1h4v1h1v1h1v4h-1v1h-1v1h-4v-1h-1v-1h-1v-4h1v-1h1z" />
          <path className="mark-fill" d="M3 2h4v1h1v4h-1v1h-4v-1h-1v-4h1z" />
        </>
      ) : null}
      {level === 'error' ? <path fill="currentColor" d="M4 1h2v2h1v2h1v2h1v2h-8v-2h1v-2h1v-2h1z" /> : null}
      {level === 'unknown' ? <path fill="currentColor" fillRule="evenodd" d="M2 2h6v6h-6zM3 3v4h4v-4z" /> : null}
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

/** A loading state: Even's stepped block over one line of text. */
export function Loading({ children }: { children: ReactNode }) {
  return (
    <div className="loading" role="status" aria-live="polite">
      <Icon name="loading" />
      <p>{children}</p>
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
