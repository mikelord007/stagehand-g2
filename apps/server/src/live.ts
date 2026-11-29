import type { WebSocket } from 'ws';
import { ClientToServer, type ServerToClient } from '@stagehand/shared';
import type { Core } from './core.js';
import { isApp, resolveToken, type Principal } from './auth.js';
import * as repo from './repo.js';

/**
 * WebSocket hub. Every subscriber receives the full authoritative snapshot for
 * its workshop's current session after each change (coalesced) and on a
 * heartbeat, so a reconnecting client never needs to replay missed events.
 */

interface Sub {
  ws: WebSocket;
  principal: Principal;
  /**
   * true: hello.workshopId was empty, so the socket follows the account's active workshop (re-resolved on every
   * push). false: the client asked for one specific workshop of its account and stays on it.
   */
  follow: boolean;
  workshopId: string | null;
  lastSentSeq: number;
  lastSessionId: string | null;
  token: string;
}

const COALESCE_MS = 200;
const HEARTBEAT_MS = 15_000;

export class LiveHub {
  private subs = new Set<Sub>();
  private dirty = new Set<string>(); // workshopIds
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeat: ReturnType<typeof setInterval>;
  private unsubscribe: () => void;
  private closed = false;

  constructor(private readonly core: Core) {
    this.unsubscribe = core.onChange((_sid, wid) => this.markDirty(wid));
    this.heartbeat = setInterval(() => this.broadcastAll(true), HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  close(): void {
    this.closed = true;
    clearInterval(this.heartbeat);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.unsubscribe();
    for (const s of this.subs) s.ws.close(1001, 'server shutting down');
    this.subs.clear();
  }

  get size(): number {
    return this.subs.size;
  }

  private markDirty(workshopId: string): void {
    if (this.closed) return;
    this.dirty.add(workshopId);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        const ids = [...this.dirty];
        this.dirty.clear();
        for (const s of this.subs) {
          // Followers track the active workshop, which may change because of activity in another workshop.
          if (s.follow || (s.workshopId && ids.includes(s.workshopId))) this.sendSnapshot(s, false);
        }
      }, COALESCE_MS);
    }
  }

  private broadcastAll(force: boolean): void {
    for (const s of this.subs) this.sendSnapshot(s, force);
  }

  /** Disconnect sockets whose token is no longer valid (revocation). */
  revalidate(): void {
    for (const s of this.subs) {
      const p = resolveToken(this.core.db, s.token);
      if (!p) {
        this.send(s.ws, { type: 'error', code: 'unauthorized', message: 'Token revoked or expired' });
        s.ws.close(4401, 'unauthorized');
      }
    }
  }

  private send(ws: WebSocket, msg: ServerToClient): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  private sendSnapshot(s: Sub, force: boolean): void {
    // Re-check authorization on every push: revoked tokens stop receiving data immediately.
    const p = resolveToken(this.core.db, s.token);
    if (!p) {
      this.send(s.ws, { type: 'error', code: 'unauthorized', message: 'Token revoked or expired' });
      s.ws.close(4401, 'unauthorized');
      this.subs.delete(s);
      return;
    }
    if (!isApp(p) || p.ownerId !== s.principal.ownerId) {
      s.ws.close(4401, 'unauthorized');
      this.subs.delete(s);
      return;
    }
    if (s.follow && p.workshopId !== s.workshopId) {
      s.workshopId = p.workshopId;
      s.lastSessionId = null;
      force = true;
      if (!s.workshopId) {
        this.send(s.ws, { type: 'no_workshop', message: 'No workshop yet. Create or import one in the app.' });
        return;
      }
    }
    if (!s.workshopId) {
      if (force) this.send(s.ws, { type: 'no_workshop', message: 'No workshop yet. Create or import one in the app.' });
      return;
    }
    // Authorization is re-derived from the database on every push: only workshops of the token's own account.
    const w = repo.getWorkshop(this.core.db, s.workshopId);
    if (!w || w.ownerId !== p.ownerId) return;
    const cur = repo.currentSession(this.core.db, s.workshopId) ?? repo.latestSession(this.core.db, s.workshopId);
    if (!cur) return;
    if (!force && cur.session.id === s.lastSessionId && cur.seq === s.lastSentSeq) return;
    try {
      const snapshot = this.core.snapshot(cur.session.id);
      s.lastSentSeq = snapshot.seq;
      s.lastSessionId = cur.session.id;
      this.send(s.ws, { type: 'snapshot', snapshot });
    } catch {
      /* session vanished (deleted) */
    }
  }

  attach(ws: WebSocket): void {
    let sub: Sub | null = null;
    const helloTimer = setTimeout(() => {
      if (!sub) {
        this.send(ws, { type: 'error', code: 'hello_timeout', message: 'Send hello within 5 s' });
        ws.close(4400, 'hello timeout');
      }
    }, 5000);
    let count = 0;
    let windowStart = Date.now();

    ws.on('message', (raw) => {
      const now = Date.now();
      if (now - windowStart > 10_000) {
        windowStart = now;
        count = 0;
      }
      if (++count > 100) {
        ws.close(4429, 'rate limited');
        return;
      }
      const text = raw.toString();
      if (text.length > 16 * 1024) {
        ws.close(4413, 'frame too large');
        return;
      }
      let parsed: ClientToServer;
      try {
        parsed = ClientToServer.parse(JSON.parse(text));
      } catch {
        this.send(ws, { type: 'error', code: 'bad_frame', message: 'Invalid frame' });
        return;
      }
      if (parsed.type === 'hello') {
        if (sub) return;
        const p = resolveToken(this.core.db, parsed.token);
        if (!p || !isApp(p)) {
          this.send(ws, { type: 'error', code: 'unauthorized', message: 'Invalid token' });
          ws.close(4401, 'unauthorized');
          return;
        }
        // Empty workshopId = follow the account's active workshop; otherwise that workshop, if it is the account's.
        const follow = parsed.workshopId === '';
        const workshopId = follow ? p.workshopId : parsed.workshopId;
        if (!follow) {
          try {
            this.core.requireWorkshop(p, parsed.workshopId, 'read');
          } catch {
            this.send(ws, { type: 'error', code: 'forbidden', message: 'No access to this workshop' });
            ws.close(4403, 'forbidden');
            return;
          }
        }
        clearTimeout(helloTimer);
        sub = { ws, principal: p, follow, workshopId, lastSentSeq: -1, lastSessionId: null, token: parsed.token };
        this.subs.add(sub);
        if (p.kind === 'plugin' && p.clientId) {
          this.core.pluginConnected(p.clientId, true);
          if (workshopId) this.markDirtyForWorkshop(workshopId);
        }
        this.send(ws, { type: 'ready', serverTime: Date.now(), clientTime: parsed.clientTime, kind: p.kind === 'owner' ? 'owner' : 'plugin' });
        this.sendSnapshot(sub, true);
        return;
      }
      if (!sub) {
        this.send(ws, { type: 'error', code: 'hello_required', message: 'Send hello first' });
        return;
      }
      if (parsed.type === 'ping') {
        this.send(ws, { type: 'pong', clientTime: parsed.clientTime, serverTime: Date.now() });
        return;
      }
      if (parsed.type === 'client_status') {
        if (sub.principal.kind !== 'plugin' || !sub.principal.clientId) return;
        const cur = sub.workshopId ? repo.currentSession(this.core.db, sub.workshopId) : null;
        this.core.pluginStatus(sub.principal.clientId, cur?.session.id ?? null, parsed.glasses);
        if (sub.workshopId) this.markDirtyForWorkshop(sub.workshopId);
      }
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      if (this.closed) return;
      if (sub) {
        this.subs.delete(sub);
        if (sub.principal.kind === 'plugin' && sub.principal.clientId) {
          const stillOpen = [...this.subs].some((s) => s.principal.clientId === sub!.principal.clientId);
          if (!stillOpen) {
            this.core.pluginConnected(sub.principal.clientId, false);
            if (sub.workshopId) this.markDirtyForWorkshop(sub.workshopId);
          }
        }
      }
    });
    ws.on('error', () => ws.close());
  }

  private markDirtyForWorkshop(workshopId: string): void {
    const cur = repo.currentSession(this.core.db, workshopId);
    if (cur) this.core.changed(cur.session.id);
  }
}
