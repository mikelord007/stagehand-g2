import type { CaptureState } from '@stagehand/shared';

export function describeState(s: CaptureState): { label: string; help: string } {
  switch (s) {
    case 'capturing':
      return { label: 'Capturing', help: 'Reading new chat messages.' };
    case 'no_chat_panel':
      return { label: 'Chat panel closed', help: 'Open the chat panel in the meeting tab and keep it open.' };
    case 'unsupported_layout':
      return { label: 'Unsupported layout', help: 'The chat panel layout was not recognised; nothing is captured.' };
    case 'not_in_meeting':
      return { label: 'Not in a meeting', help: 'Join the meeting in that tab (lobby/landing pages are not captured).' };
    case 'meeting_ended':
      return { label: 'Meeting ended', help: 'Capture stopped because the meeting ended or you left.' };
    case 'stopped':
      return { label: 'Stopped', help: 'Not capturing.' };
  }
}

export function formatAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.round(m / 60)} h ago`;
}

/** Quiet one-liner for answers posted into the meeting chat; empty until something happened. */
export function describeOutbox(o: { posted: number; failed: number; lastError: string | null } | undefined): string {
  if (!o || (o.posted === 0 && o.failed === 0)) return '';
  const last = o.failed > 0 && o.lastError ? ` (last error: ${o.lastError})` : '';
  return `Answers posted: ${o.posted} · failed: ${o.failed}${last}`;
}
