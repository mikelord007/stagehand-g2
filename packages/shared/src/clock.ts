/**
 * Clock-offset estimation (NTP-style). `offset` is added to the local clock to
 * approximate the server clock: serverNow ≈ Date.now() + offset.
 */
export interface OffsetSample {
  offset: number;
  rtt: number;
}

export function sampleOffset(clientSend: number, serverTime: number, clientRecv: number): OffsetSample {
  const rtt = Math.max(0, clientRecv - clientSend);
  return { offset: serverTime - (clientSend + rtt / 2), rtt };
}

/** Keeps the lowest-RTT samples, which are the least distorted by network delay. */
export class ClockSync {
  private samples: OffsetSample[] = [];
  constructor(private readonly keep = 5) {}
  add(s: OffsetSample): void {
    this.samples.push(s);
    this.samples.sort((a, b) => a.rtt - b.rtt);
    if (this.samples.length > this.keep) this.samples.length = this.keep;
  }
  get offset(): number {
    return this.samples[0]?.offset ?? 0;
  }
  get hasSample(): boolean {
    return this.samples.length > 0;
  }
  reset(): void {
    this.samples = [];
  }
}

/**
 * Map a timestamp from a client clock onto the server clock using the
 * request's own send time: offset = receivedAt - sentAt (network delay is
 * absorbed into the offset, which errs toward later — never earlier — times).
 * Results are clamped so that a wildly skewed client cannot place messages in
 * the future or far in the past.
 */
export function mapClientTime(clientTs: number, clientSentAt: number, serverReceivedAt: number, maxAgeMs = 10 * 60_000): number {
  const mapped = clientTs + (serverReceivedAt - clientSentAt);
  return Math.min(serverReceivedAt, Math.max(serverReceivedAt - maxAgeMs, mapped));
}
