import { useHub, useHubState, useLocalNow } from '../store/context';
import { allStatuses, chipText, materialsStatus, summariseStatuses } from '../status';
import { Button, LevelText, StatusMark, timeAgo } from './ui';

/** The items that are connections: a working one reads in Even's green, like "Connected" beside a device. */
const CONNECTIONS = new Set(['capture', 'backend', 'plugin', 'glasses']);

/**
 * One quiet status line. When everything works it says "All set"; otherwise only the
 * items that need attention appear as chips. The full six-item detail opens from the line.
 */
export function StatusLine() {
  const st = useHubState();
  const now = useLocalNow(2000);
  // Materials is informational only, so it is not part of the onboarding connection test.
  const items = [...allStatuses(st, now), materialsStatus(st.snapshot)];
  const sum = summariseStatuses(items);
  const spoken = sum.allSet ? `All set. ${sum.headline}.` : `Needs attention: ${sum.attention.map(chipText).join(', ')}.`;
  return (
    <div className="statusline-wrap">
      <details className="statusline">
        <summary data-testid="status-summary">
          {sum.allSet ? (
            <span className="status-allset">
              <StatusMark level="ok" />
              <strong>All set</strong>
              <span className="status-headline">{sum.headline}</span>
            </span>
          ) : (
            <span className="chips">
              {sum.attention.map((i) => (
                <span key={i.key} className={`chip chip-${i.level}`} data-testid={`chip-${i.key}`}>
                  <StatusMark level={i.level} />
                  {chipText(i)}
                </span>
              ))}
            </span>
          )}
          <span className="statusline-more">
            <span>Status details</span>
          </span>
        </summary>
        <ul className="status-detail" aria-label="System status">
          {items.map((i) => (
            <li key={i.key} className={`status status-${i.level} ${CONNECTIONS.has(i.key) ? 'status-conn' : ''}`} data-testid={`status-${i.key}`}>
              <StatusMark level={i.level} />
              <span className="status-label">{i.label}</span>
              <span className="status-text">
                <LevelText level={i.level} />
                {i.text}
              </span>
              {i.detail ? <span className="status-note">{i.detail}</span> : null}
            </li>
          ))}
        </ul>
      </details>
      <p className="sr-only" role="status" data-testid="status-spoken">
        {spoken}
      </p>
    </div>
  );
}

/**
 * Distinguishes "we can't hear the server" (OFFLINE / reconnecting / stale)
 * from "the workshop is simply quiet". Never shown while all is well.
 */
export function ConnectionBanner() {
  const hub = useHub();
  const st = useHubState();
  const now = useLocalNow(1000);
  if (st.authProblem || st.live === 'auth_failed') {
    return (
      <div className="banner banner-error" role="alert">
        <strong>This device is signed out.</strong>
        <span>
          {st.authProblem ?? 'The server no longer accepts the saved sign-in.'}{' '}
          Sign in again to continue.
        </span>
        <Button tone="primary" onClick={() => hub.forgetDevice()}>
          Sign in again
        </Button>
      </div>
    );
  }
  if (st.live === 'reconnecting') {
    const secs = st.nextRetryAt ? Math.max(0, Math.ceil((st.nextRetryAt - now) / 1000)) : null;
    const lost = st.offlineSince ? Math.round((now - st.offlineSince) / 1000) : null;
    return (
      <div className="banner banner-error" role="status" data-testid="offline-banner">
        <strong>Offline, reconnecting</strong>
        <span>
          No live updates{lost !== null ? ` for ${lost} s` : ''}, so alerts may be missing. The chat is not necessarily quiet.
          {secs !== null ? ` Next try in ${secs} s.` : ''} Last update {timeAgo(st.lastSnapshotAt, now)}.
        </span>
        <Button onClick={() => hub.resume()}>Retry now</Button>
      </div>
    );
  }
  if (st.loadError && !st.snapshot) {
    return (
      <div className="banner banner-error" role="alert">
        <strong>Cannot load the workshop.</strong>
        <span>{st.loadError}</span>
        <Button onClick={() => void hub.refresh()}>Try again</Button>
      </div>
    );
  }
  if (st.live === 'open' && st.lastSnapshotAt !== null && now - st.lastSnapshotAt > 45_000) {
    return (
      <div className="banner banner-warn" role="status">
        <strong>Updates stalled</strong>
        <span>Connected, but the last update was {timeAgo(st.lastSnapshotAt, now)}.</span>
        <Button onClick={() => hub.resume()}>Refresh</Button>
      </div>
    );
  }
  return null;
}
