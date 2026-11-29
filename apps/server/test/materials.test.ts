import { describe, expect, it } from 'vitest';
import { htmlToText, isPublicAddress, safeFetch } from '../src/integrations/web.js';
import { driveFileId, linksIn, materialRefs, meetingLink } from '../src/integrations/materials.js';
import { descriptionText, eligibleEvent } from '../src/calendar.js';
import { normalizeAgenda, urlsIn } from '../src/intelligence/workshopAi.js';
import { SecretBox } from '../src/integrations/secrets.js';

describe('web fetch safety', () => {
  it('classifies public and non-public addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.4', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1']) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) expect(isPublicAddress(ip), ip).toBe(true);
  });

  it('refuses private hosts, odd ports, credentials and non-http schemes before connecting', async () => {
    await expect(safeFetch('http://127.0.0.1/admin')).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(safeFetch('http://[::1]/')).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(safeFetch('http://localhost/')).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(safeFetch('http://169.254.169.254/latest/meta-data')).rejects.toMatchObject({ code: 'blocked_address' });
    await expect(safeFetch('https://example.com:8443/')).rejects.toMatchObject({ code: 'bad_port' });
    await expect(safeFetch('https://user:pw@example.com/')).rejects.toMatchObject({ code: 'bad_url' });
    await expect(safeFetch('file:///etc/passwd')).rejects.toMatchObject({ code: 'bad_scheme' });
  });

  it('turns HTML into readable text without scripts', () => {
    const r = htmlToText('<html><head><title>Guide &amp; Notes</title><script>steal()</script></head><body><nav>menu</nav><h1>Setup</h1><ul><li>Run <code>npm i</code></li></ul><p>Then&nbsp;deploy.</p></body></html>');
    expect(r.title).toBe('Guide & Notes');
    expect(r.text).toContain('Setup');
    expect(r.text).toContain('- Run npm i');
    expect(r.text).toContain('Then deploy.');
    expect(r.text).not.toContain('steal');
    expect(r.text).not.toContain('menu');
  });
});

describe('calendar materials parsing', () => {
  it('extracts Drive file ids from Google URLs', () => {
    expect(driveFileId('https://docs.google.com/presentation/d/1AbCdEfGhIjKlMn/edit#slide=id.p')).toBe('1AbCdEfGhIjKlMn');
    expect(driveFileId('https://drive.google.com/file/d/1AbCdEfGhIjKlMn/view')).toBe('1AbCdEfGhIjKlMn');
    expect(driveFileId('https://drive.google.com/open?id=1AbCdEfGhIjKlMn')).toBe('1AbCdEfGhIjKlMn');
    expect(driveFileId('https://example.com/presentation/d/1AbCdEfGhIjKlMn')).toBeNull();
  });

  it('finds links in HTML descriptions and skips meeting links', () => {
    const html = 'Slides <a href="https://docs.google.com/presentation/d/1AbCdEfGhIjKlMn/edit">here</a>, repo https://github.com/acme/api. Join https://meet.google.com/abc-defg-hij or https://us02web.zoom.us/j/123?pwd=x&amp;y=1';
    expect(linksIn(html)).toContain('https://github.com/acme/api');
    const refs = materialRefs({ id: 'e', description: html, attachments: [{ fileId: '1AbCdEfGhIjKlMn', title: 'Deck', fileUrl: 'https://docs.google.com/presentation/d/1AbCdEfGhIjKlMn' }] }, true);
    expect(refs.map((r) => r.kind)).toEqual(['drive', 'web']); // deck de-duplicated, meeting links skipped
    expect(materialRefs({ id: 'e', description: html }, false).every((r) => r.kind === 'drive')).toBe(true);
  });

  it('detects the meeting platform', () => {
    expect(meetingLink({ id: 'e', hangoutLink: 'https://meet.google.com/abc-defg-hij' })).toEqual({ url: 'https://meet.google.com/abc-defg-hij', platform: 'meet' });
    expect(meetingLink({ id: 'e', location: 'https://us02web.zoom.us/j/123456?pwd=abc' }).platform).toBe('zoom');
    expect(meetingLink({ id: 'e' })).toEqual({ url: null, platform: null });
  });

  it('keeps only timed, non-declined, non-cancelled events of 15 min to 12 h', () => {
    const t = (h: number) => new Date(Date.UTC(2026, 11, 1, h)).toISOString();
    expect(eligibleEvent({ id: 'a', start: { dateTime: t(9) }, end: { dateTime: t(10) } })).toBe(true);
    expect(eligibleEvent({ id: 'b', start: { date: '2026-12-01' }, end: { date: '2026-12-02' } })).toBe(false);
    expect(eligibleEvent({ id: 'c', status: 'cancelled', start: { dateTime: t(9) }, end: { dateTime: t(10) } })).toBe(false);
    expect(eligibleEvent({ id: 'd', eventType: 'focusTime', start: { dateTime: t(9) }, end: { dateTime: t(10) } })).toBe(false);
    expect(eligibleEvent({ id: 'e', attendees: [{ self: true, responseStatus: 'declined' }], start: { dateTime: t(9) }, end: { dateTime: t(10) } })).toBe(false);
  });

  it('renders descriptions as text with link targets', () => {
    expect(descriptionText('<p>Bring a laptop</p><a href="https://x.dev/a?b=1&amp;c=2">guide</a>')).toBe('Bring a laptop\nguide (https://x.dev/a?b=1&c=2)');
  });
});

describe('agenda + answers helpers', () => {
  it('scales the agenda to the event duration and clamps text', () => {
    const r = normalizeAgenda({ title: 'T', sections: [{ title: 'A', minutes: 10, cue: 'see https://x.y' }, { title: 'B', minutes: 10, cue: '' }] }, 'T', 90);
    expect(r.sections.reduce((a, s) => a + s.plannedSec, 0)).toBe(90 * 60);
    expect(r.sections[0]!.cue).not.toContain('http');
    expect(normalizeAgenda({ title: '', sections: [] }, 'Fallback', 30)).toMatchObject({ title: 'Fallback', sections: [{ title: 'Workshop', plannedSec: 1800 }] });
  });

  it('finds URLs in text', () => {
    expect(urlsIn('see https://a.dev/x. and http://b.io')).toEqual(['https://a.dev/x', 'http://b.io']);
  });

  it('encrypts and decrypts secrets; tampering fails', () => {
    const box = SecretBox.forTests();
    const sealed = box.seal('refresh-token');
    expect(sealed).not.toContain('refresh');
    expect(box.open(sealed)).toBe('refresh-token');
    const bad = Buffer.from(sealed, 'base64');
    bad[bad.length - 1] = bad[bad.length - 1]! ^ 1;
    expect(() => box.open(bad.toString('base64'))).toThrow();
  });
});
