import { useHub, useHubState, useLocalNow } from '../store/context';
import { allStatuses, materialsStatus } from '../status';
import { Button, LevelText, StatusMark, timeAgo } from './ui';

export function StatusBar() {
  const st = useHubState();
  const now = useLocalNow(2000);
  // Materials is informational only, so it is not part of the onboarding connection test.
  const items = [...allStatuses(st, now), materialsStatus(st.snapshot)];
  return (
    <ul className="statusbar" aria-label="System status">
      {items.map((i) => (
        <li key={i.key} className={`status status-${i.level}`} title={i.detail} data-testid={`status-${i.key}`}>
          <StatusMark level={i.level} />
          <span className="status-label">{i.label}</span>
          <span className="status-text">
            <LevelText level={i.level} />
            {i.text}
          </span>
        </li>
      ))}
    </ul>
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
        <strong>This device is not authorised.</strong>
        <span>
          {st.authProblem ?? 'The server rejected the saved credentials.'}{' '}
          {st.config.role === 'plugin' ? 'Pair this phone again with a new plugin pairing code.' : 'Sign in again with a login code.'}
        </span>
        <Button tone="primary" onClick={() => hub.forgetDevice()}>
          {st.config.role === 'plugin' ? 'Pair again' : 'Sign in again'}
        </Button>
      </div>
    );
  }
  if (st.live === 'reconnecting') {
    const secs = st.nextRetryAt ? Math.max(0, Math.ceil((st.nextRetryAt - now) / 1000)) : null;
    const lost = st.offlineSince ? Math.round((now - st.offlineSince) / 1000) : null;
    return (
      <div className="banner banner-error" role="status" data-testid="offline-banner">
        <strong>OFFLINE — reconnecting</strong>
        <span>
          Not receiving live updates{lost !== null ? ` for ${lost} s` : ''}. Alerts may be missing; the workshop is not necessarily quiet.
          {secs !== null ? ` Next try in ${secs} s.` : ''} Last update {timeAgo(st.lastSnapshotAt, now)}.
        </span>
        <Button tone="quiet" onClick={() => hub.resume()}>
          Retry now
        </Button>
      </div>
    );
  }
  if (st.loadError && !st.snapshot) {
    return (
      <div className="banner banner-error" role="alert">
        <strong>Cannot load the workshop.</strong>
        <span>{st.loadError}</span>
        <Button tone="quiet" onClick={() => void hub.refresh()}>
          Try again
        </Button>
      </div>
    );
  }
  if (st.live === 'open' && st.lastSnapshotAt !== null && now - st.lastSnapshotAt > 45_000) {
    return (
      <div className="banner banner-warn" role="status">
        <strong>Updates stalled</strong>
        <span>Connected, but the last update was {timeAgo(st.lastSnapshotAt, now)}.</span>
        <Button tone="quiet" onClick={() => hub.resume()}>
          Refresh
        </Button>
      </div>
    );
  }
  return null;
}
