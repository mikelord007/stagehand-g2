import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Hub, HubState } from './hub';

const HubContext = createContext<Hub | null>(null);

export function HubProvider({ hub, children }: { hub: Hub; children: ReactNode }) {
  return <HubContext.Provider value={hub}>{children}</HubContext.Provider>;
}

export function useHub(): Hub {
  const hub = useContext(HubContext);
  if (!hub) throw new Error('useHub outside HubProvider');
  return hub;
}

export function useHubState(): HubState {
  const hub = useHub();
  return useSyncExternalStore(hub.store.subscribe, hub.store.get, hub.store.get);
}

/** Server-clock "now", re-rendering once per second (drives countdowns). */
export function useServerNow(intervalMs = 1000): number {
  const hub = useHub();
  const [now, setNow] = useState(() => hub.serverNow());
  useEffect(() => {
    const id = setInterval(() => setNow(hub.serverNow()), intervalMs);
    return () => clearInterval(id);
  }, [hub, intervalMs]);
  return now;
}

/** Local-clock ticker for expiry countdowns that are not server-relative. */
export function useLocalNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
