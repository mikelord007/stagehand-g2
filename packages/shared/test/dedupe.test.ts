import { describe, expect, it } from 'vitest';
import { BoundedSet, ClockSync, computeSourceKeys, mapClientTime, sampleOffset } from '../src/index.js';

describe('computeSourceKeys', () => {
  const a = { nativeId: null, authorKey: 'name:ana', timeLabel: '10:01', text: 'no sound' };
  it('is stable across re-observation of the same DOM', () => {
    expect(computeSourceKeys('meet', [a, { ...a, authorKey: 'name:bo' }])).toEqual(
      computeSourceKeys('meet', [a, { ...a, authorKey: 'name:bo' }]),
    );
  });
  it('keeps genuine repeats distinct', () => {
    const keys = computeSourceKeys('meet', [a, a]);
    expect(keys[0]).not.toBe(keys[1]);
  });
  it('distinguishes identical text from different authors', () => {
    const keys = computeSourceKeys('zoom', [a, { ...a, authorKey: 'name:bo' }]);
    expect(new Set(keys).size).toBe(2);
  });
  it('prefers native ids', () => {
    expect(computeSourceKeys('meet', [{ ...a, nativeId: 'abc' }])[0]).toBe('n:meet:abc');
  });
});

describe('BoundedSet', () => {
  it('evicts oldest beyond capacity', () => {
    const s = new BoundedSet(2);
    s.add('a'); s.add('b'); s.add('c');
    expect(s.has('a')).toBe(false);
    expect(s.size).toBe(2);
  });
});

describe('clock', () => {
  it('estimates offset using the lowest-rtt sample', () => {
    const c = new ClockSync();
    c.add(sampleOffset(1000, 6000, 1400)); // rtt 400
    c.add(sampleOffset(2000, 7010, 2020)); // rtt 20 → offset 5000
    expect(c.offset).toBe(5000);
  });
  it('maps and clamps skewed client timestamps', () => {
    // Client 1 h behind: sentAt=0 when server=3_600_000
    expect(mapClientTime(-1000, 0, 3_600_000)).toBe(3_599_000);
    // Future timestamps clamp to receivedAt
    expect(mapClientTime(10_000, 0, 5_000)).toBe(5_000);
  });
});
