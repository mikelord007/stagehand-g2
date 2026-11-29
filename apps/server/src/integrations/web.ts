import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

/**
 * Fetches public web pages linked from calendar events / added as workshop materials.
 *
 * SSRF protection: only http(s) on ports 80/443; every hostname (including each redirect hop) is
 * resolved and the connection is pinned to the resolved address, which must be public (no loopback,
 * private, link-local, CGNAT, multicast or reserved ranges). Size and time are capped.
 */

export interface WebFetchResult {
  finalUrl: string;
  contentType: string;
  body: Buffer;
}

export class WebFetchError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type WebFetcher = (url: string) => Promise<WebFetchResult>;

const MAX_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 3;

export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
    if (a === 169 && b === 254) return false; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 192 && b === 0) return false; // 192.0.0.0/24, 192.0.2.0/24
    if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
    if (a === 198 && b === 51) return false;
    if (a === 203 && b === 0) return false;
    return true;
  }
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === '::' || v === '::1') return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (mapped) return isPublicAddress(mapped[1]!);
    if (/^f[cd]/.test(v)) return false; // unique local
    if (/^fe[89ab]/.test(v)) return false; // link-local
    if (/^ff/.test(v)) return false; // multicast
    if (v.startsWith('2001:db8')) return false;
    if (v.startsWith('64:ff9b')) return false; // NAT64
    return true;
  }
  return false;
}

function safeLookup(hostname: string, options: object, cb: (err: Error | null, address: string | LookupAddress[], family?: number) => void): void {
  dnsLookup(hostname, { all: true }, (err, addresses) => {
    if (err) return cb(err, '', 4);
    const list = addresses as LookupAddress[];
    const bad = list.find((a) => !isPublicAddress(a.address));
    if (bad || list.length === 0) return cb(new WebFetchError('blocked_address', `Refusing to fetch a non-public address for ${hostname}`), '', 4);
    if ((options as { all?: boolean }).all) return cb(null, list);
    cb(null, list[0]!.address, list[0]!.family);
  });
}

function once(url: URL): Promise<{ status: number; location: string | null; contentType: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      url,
      {
        method: 'GET',
        lookup: safeLookup as never,
        headers: { 'user-agent': 'StagehandMaterialsFetcher/0.1', accept: 'text/html,text/plain,application/pdf;q=0.9,*/*;q=0.5', 'accept-encoding': 'identity' },
        timeout: TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
        if (status >= 300 && status < 400) {
          res.resume();
          return resolve({ status, location: res.headers.location ?? null, contentType, body: Buffer.alloc(0) });
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) {
            req.destroy(new WebFetchError('too_large', 'Page is larger than 4 MB'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status, location: null, contentType, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new WebFetchError('timeout', 'Timed out fetching the page')));
    req.on('error', reject);
    req.end();
  });
}

function checkUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new WebFetchError('bad_url', 'Not a valid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new WebFetchError('bad_scheme', 'Only http and https links are fetched');
  if (u.port && u.port !== '80' && u.port !== '443') throw new WebFetchError('bad_port', 'Only standard web ports are fetched');
  if (u.username || u.password) throw new WebFetchError('bad_url', 'Links with credentials are not fetched');
  if (isIP(u.hostname.replace(/^\[|\]$/g, '')) && !isPublicAddress(u.hostname.replace(/^\[|\]$/g, ''))) {
    throw new WebFetchError('blocked_address', 'Refusing to fetch a non-public address');
  }
  return u;
}

export const safeFetch: WebFetcher = async (raw) => {
  let url = checkUrl(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const r = await once(url);
    if (r.status >= 300 && r.status < 400) {
      if (!r.location) throw new WebFetchError('bad_redirect', 'Redirect without a location');
      url = checkUrl(new URL(r.location, url).toString());
      continue;
    }
    if (r.status < 200 || r.status >= 300) throw new WebFetchError('http_error', `The page returned HTTP ${r.status}`);
    return { finalUrl: url.toString(), contentType: r.contentType, body: r.body };
  }
  throw new WebFetchError('too_many_redirects', 'Too many redirects');
};

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Plain text from HTML: drops scripts/styles/nav chrome, keeps headings, list items and code as lines. */
export function htmlToText(html: string): { title: string; text: string } {
  const title = decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').trim();
  let s = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|head|nav|footer)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|pre|blockquote|table|ul|ol|dt|dd)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' ');
  s = decode(s);
  s = s
    .split('\n')
    .map((l) => l.replace(/[ \t\r\f\v]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  return { title, text: s };
}

function decode(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
