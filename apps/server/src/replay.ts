import { SCENARIOS, type Scenario } from '@stagehand/fixtures';
import { randomId, type ReplayScenarioId } from '@stagehand/shared';
import type { Core } from './core.js';
import type { LiveHub } from './live.js';
import * as repo from './repo.js';
import { HttpError, type Principal } from './auth.js';

/**
 * Labelled replay: feeds scripted chat through the SAME ingestion →
 * classification → alert → live-stream path as real captured chat. Messages
 * are stored with isReplay=true / platform='replay' and badged in every UI.
 */
export class Replayer {
  private running = new Map<string, ReturnType<typeof setTimeout>[]>();

  constructor(private readonly core: Core, private readonly live: LiveHub | null) {}

  start(p: Principal, sessionId: string, scenarioId: ReplayScenarioId, speed: number): { messageCount: number; done: Promise<void> } {
    const { workshop, session } = this.core.requireSession(p, sessionId, 'control');
    if (session.status === 'ended') throw new HttpError(409, 'session_ended', 'Session has ended; start a new run');
    const sc: Scenario | undefined = SCENARIOS[scenarioId];
    if (!sc) throw new HttpError(404, 'scenario_not_found', 'Unknown scenario');
    this.cancel(sessionId);
    const runId = randomId().slice(0, 8);
    const timers: ReturnType<typeof setTimeout>[] = [];
    const events: { at: number; run: () => void }[] = [];
    for (const c of sc.controls ?? []) {
      events.push({
        at: c.at / speed,
        run: () => {
          if (c.control === 'ai_outage_start') this.core.engine.forcedAiOutage.add(sessionId);
          if (c.control === 'ai_outage_end') this.core.engine.forcedAiOutage.delete(sessionId);
          if (c.control === 'drop_connections') this.live?.dropWorkshop(workshop.id);
          this.core.changed(sessionId);
        },
      });
    }
    sc.lines.forEach((line, i) => {
      events.push({
        at: line.at / speed,
        run: () => {
          const now = this.core.now();
          const w = repo.getWorkshop(this.core.db, workshop.id);
          if (!w) return;
          this.core.ingestInto(
            w,
            sessionId,
            {
              captureId: `replay-${runId}`,
              sentAt: now,
              messages: [
                {
                  sourceKey: `replay:${sc.id}:${runId}:${line.dupKey ?? i}`,
                  nativeId: null,
                  platform: 'meet',
                  originalTimestamp: null,
                  observedAt: now,
                  authorName: line.author,
                  authorId: null,
                  identityQuality: 'display_name',
                  text: line.text,
                  scope: 'everyone',
                },
              ],
            },
            true,
          );
        },
      });
    });
    events.sort((a, b) => a.at - b.at);
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    let remaining = events.length;
    if (remaining === 0) resolveDone();
    for (const ev of events) {
      timers.push(
        setTimeout(() => {
          try {
            ev.run();
          } finally {
            if (--remaining === 0) {
              this.running.delete(sessionId);
              resolveDone();
            }
          }
        }, ev.at),
      );
    }
    this.running.set(sessionId, timers);
    return { messageCount: sc.lines.length, done };
  }

  cancel(sessionId: string): void {
    for (const t of this.running.get(sessionId) ?? []) clearTimeout(t);
    this.running.delete(sessionId);
    this.core.engine.forcedAiOutage.delete(sessionId);
  }

  cancelAll(): void {
    for (const id of [...this.running.keys()]) this.cancel(id);
  }
}
