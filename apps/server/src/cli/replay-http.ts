/**
 * Labelled HTTP replay: posts a scripted scenario to /api/ingest/batch with an
 * EXTENSION token, exercising exactly the HTTP path the browser extension uses
 * (auth → validation → dedupe → classification → alert → WebSocket).
 *
 *   npm run replay -w apps/server -- --server http://localhost:8787 --token <extension token> --scenario audio_complaints [--speed 2]
 */
import { SCENARIOS } from '@stagehand/fixtures';
import { randomId } from '@stagehand/shared';

const args = new Map<string, string>();
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) args.set(argv[i]!.replace(/^--/, ''), argv[i + 1] ?? '');
const server = (args.get('server') ?? 'http://localhost:8787').replace(/\/$/, '');
const token = args.get('token') ?? process.env.STAGEHAND_EXTENSION_TOKEN;
const scenarioId = args.get('scenario') ?? 'audio_complaints';
const speed = Number(args.get('speed') ?? '1');
const sc = SCENARIOS[scenarioId];
if (!token || !sc) {
  console.error('Usage: --token <extension token> --scenario <' + Object.keys(SCENARIOS).join('|') + '>');
  process.exit(1);
}
const captureId = 'replay-cli-' + randomId().slice(0, 8);
const start = Date.now();
console.log(`[REPLAY] ${sc.title} → ${server} (labelled scripted chat, not a live meeting)`);
for (const [i, line] of sc.lines.entries()) {
  const wait = start + line.at / speed - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const now = Date.now();
  const res = await fetch(server + '/api/ingest/batch', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({
      captureId,
      sentAt: now,
      messages: [
        {
          sourceKey: `replay-cli:${captureId}:${line.dupKey ?? i}`,
          nativeId: null,
          platform: 'meet',
          originalTimestamp: null,
          observedAt: now,
          authorName: '[replay] ' + line.author,
          authorId: null,
          identityQuality: 'display_name',
          text: line.text,
          scope: 'everyone',
        },
      ],
    }),
  });
  console.log(`  +${line.at}ms ${line.author}: ${line.text} → ${res.status} ${await res.text()}`);
}
