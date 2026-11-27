import type { EvenHubEvent } from '@evenrealities/even_hub_sdk';

/** OsEventTypeList values (mirrored so this module stays pure / testable). */
export const EV = {
  CLICK: 0,
  SCROLL_TOP: 1,
  SCROLL_BOTTOM: 2,
  DOUBLE_CLICK: 3,
  FOREGROUND_ENTER: 4,
  FOREGROUND_EXIT: 5,
  ABNORMAL_EXIT: 6,
  SYSTEM_EXIT: 7,
  IMU_DATA_REPORT: 8,
  LONG_PRESS: 9,
  LONG_PRESS_RELEASE: 10,
} as const;

export type GlassesInput =
  | { type: 'click'; index?: number; name?: string }
  | { type: 'double' }
  | { type: 'up'; index?: number }
  | { type: 'down'; index?: number }
  | { type: 'foreground' }
  | { type: 'background' }
  | { type: 'exit' };

const NAMES: Record<string, number> = {
  CLICK: EV.CLICK,
  SCROLL_TOP: EV.SCROLL_TOP,
  SCROLL_BOTTOM: EV.SCROLL_BOTTOM,
  DOUBLE_CLICK: EV.DOUBLE_CLICK,
  FOREGROUND_ENTER: EV.FOREGROUND_ENTER,
  FOREGROUND_EXIT: EV.FOREGROUND_EXIT,
  ABNORMAL_EXIT: EV.ABNORMAL_EXIT,
  SYSTEM_EXIT: EV.SYSTEM_EXIT,
  IMU_DATA_REPORT: EV.IMU_DATA_REPORT,
  LONG_PRESS: EV.LONG_PRESS,
  LONG_PRESS_RELEASE: EV.LONG_PRESS_RELEASE,
};

/** number | "3" | "DOUBLE_CLICK_EVENT" | "DOUBLE_CLICK" → number; undefined when absent; NaN when unrecognised. */
export function normalizeEventType(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'number') return Number.isInteger(raw) ? raw : Number.NaN;
  if (typeof raw === 'string') {
    if (/^\d+$/.test(raw)) return Number(raw);
    const key = raw.toUpperCase().replace(/^OSEVENTTYPELIST\./, '').replace(/_EVENT$/, '');
    return NAMES[key] ?? Number.NaN;
  }
  return Number.NaN;
}

function toIndex(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return undefined;
}

type Envelope = Record<string, unknown>;

/**
 * Translate an EvenHubEvent into a gesture. Protobuf omits zero-valued fields,
 * and CLICK_EVENT is 0, so an envelope that exists but carries no eventType is
 * a click — but only when it has no other payload that would explain it (IMU
 * data / exit reason). Scroll, foreground and exit events are never clicks.
 */
export function interpretEvent(event: EvenHubEvent | null | undefined): GlassesInput | null {
  if (!event) return null;
  const envelopes: ['list' | 'text' | 'sys', Envelope | undefined][] = [
    ['list', event.listEvent as Envelope | undefined],
    ['text', event.textEvent as Envelope | undefined],
    ['sys', event.sysEvent as Envelope | undefined],
  ];
  for (const [kind, env] of envelopes) {
    if (!env || typeof env !== 'object') continue;
    let t = normalizeEventType(env.eventType);
    if (t === undefined) {
      if (kind === 'sys' && (env.imuData != null || env.systemExitReasonCode != null)) continue;
      t = EV.CLICK;
    }
    if (Number.isNaN(t)) continue;
    const index = kind === 'list' ? toIndex(env.currentSelectItemIndex) : undefined;
    const name = kind === 'list' && typeof env.currentSelectItemName === 'string' ? env.currentSelectItemName : undefined;
    switch (t) {
      case EV.CLICK:
        if (kind === 'list') return { type: 'click', index: index ?? 0, ...(name ? { name } : {}) };
        return { type: 'click' };
      case EV.DOUBLE_CLICK:
        return { type: 'double' };
      case EV.SCROLL_TOP:
        return index === undefined ? { type: 'up' } : { type: 'up', index };
      case EV.SCROLL_BOTTOM:
        return index === undefined ? { type: 'down' } : { type: 'down', index };
      case EV.FOREGROUND_ENTER:
        return { type: 'foreground' };
      case EV.FOREGROUND_EXIT:
        return { type: 'background' };
      case EV.SYSTEM_EXIT:
      case EV.ABNORMAL_EXIT:
        return { type: 'exit' };
      default:
        return null; // IMU, long press: unused
    }
  }
  return null;
}
