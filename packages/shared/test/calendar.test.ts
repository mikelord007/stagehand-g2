import { describe, expect, it } from 'vitest';
import { GoogleStatus, redirectReachable } from '../src/calendar.js';

describe('redirectReachable (what Google accepts as an OAuth redirect host)', () => {
  it.each([
    ['http://localhost:8787', 'localhost'],
    ['https://localhost', 'localhost'],
    ['http://127.0.0.1:8787', 'localhost'],
    ['http://[::1]:8787', 'localhost'],
    ['https://manu-galaxy-book5pro-360.tail558501.ts.net', 'public_https'],
    ['https://stagehand.example.org/', 'public_https'],
    ['https://stagehand.example.org:8443', 'public_https'],
    ['http://stagehand.example.org', 'unsupported'],
    ['http://192.168.1.4:8787', 'unsupported'],
    ['https://192.168.1.4', 'unsupported'],
    ['https://[fd7a:115c:a1e0::1]', 'unsupported'],
    ['https://laptop', 'unsupported'],
    ['https://laptop.local', 'unsupported'],
    ['https://nas.lan', 'unsupported'],
    ['ftp://stagehand.example.org', 'unsupported'],
    ['not a url', 'unsupported'],
  ] as const)('%s → %s', (url, expected) => {
    expect(redirectReachable(url)).toBe(expected);
  });

  it('stays optional in the schema so older servers still parse', () => {
    const base = { configured: true, connected: false, email: null, scopes: [], lastSyncAt: null, lastError: null, redirectUri: null };
    expect(GoogleStatus.parse(base).redirectReachable).toBeUndefined();
    expect(GoogleStatus.parse({ ...base, redirectReachable: 'public_https' }).redirectReachable).toBe('public_https');
  });
});
