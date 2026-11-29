import type { ContextSourceKind } from '@stagehand/shared';
import { GoogleError, type GEvent, type GoogleService } from './google.js';
import { htmlToText, WebFetchError, type WebFetcher } from './web.js';

/**
 * Finds workshop materials in a calendar event (Drive attachments, Google Docs/Slides/Sheets links,
 * other web links) and fetches their text. Google files are read with the owner's read-only Drive
 * access; other links through the SSRF-guarded web fetcher.
 */

export interface MaterialRef {
  kind: 'drive' | 'web';
  url: string;
  title: string | null;
  fileId: string | null;
}

export interface FetchedMaterial {
  kind: ContextSourceKind;
  title: string;
  url: string | null;
  text: string | null;
  pdfBase64: string | null;
  status: 'ok' | 'failed' | 'skipped';
  error: string | null;
}

const MAX_LINKS = 12;
const MAX_TEXT = 60_000;
const MAX_PDF_BYTES = 8 * 1024 * 1024;

const MEETING_HOSTS = /(^|\.)(meet\.google\.com|zoom\.us|zoom\.com|teams\.microsoft\.com|teams\.live\.com|webex\.com|whereby\.com)$/i;
const SKIP_HOSTS = /(^|\.)(calendar\.google\.com|accounts\.google\.com|support\.google\.com|g\.co|goo\.gl\/maps|maps\.google\.com)$/i;

const MIME_KIND: Record<string, ContextSourceKind> = {
  'application/vnd.google-apps.presentation': 'google_slides',
  'application/vnd.google-apps.document': 'google_doc',
  'application/vnd.google-apps.spreadsheet': 'google_sheet',
  'application/pdf': 'pdf',
};

/** Drive file id from a Google Docs/Slides/Sheets/Drive URL, or null. */
export function driveFileId(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/(^|\.)(docs|drive)\.google\.com$/i.test(u.hostname)) return null;
  const m = /\/(?:document|presentation|spreadsheets|file|forms)\/d\/([A-Za-z0-9_-]{10,})/.exec(u.pathname);
  if (m) return m[1]!;
  const id = u.searchParams.get('id');
  return id && /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : null;
}

/** Links in an event description (HTML or plain text), in order, de-duplicated. */
export function linksIn(description: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const url = raw.replace(/&amp;/g, '&').replace(/[.,;:!?)\]]+$/, '');
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    out.push(url);
  };
  for (const m of description.matchAll(/href\s*=\s*"([^"]+)"/gi)) push(m[1]!);
  for (const m of description.matchAll(/\bhttps?:\/\/[^\s<>"']+/gi)) push(m[0]);
  return out;
}

export function meetingLink(ev: GEvent): { url: string | null; platform: 'meet' | 'zoom' | null } {
  const video = ev.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri ?? ev.hangoutLink ?? null;
  const texts = [video ?? '', ev.location ?? '', ev.description ?? ''].join(' ');
  const zoom = /https?:\/\/(?:[\w-]+\.)?zoom\.us\/(?:j|my|w|wc)\/[^\s<>"']+/i.exec(texts)?.[0] ?? null;
  if (video && /meet\.google\.com/i.test(video)) return { url: video, platform: 'meet' };
  if (zoom) return { url: zoom.replace(/&amp;/g, '&'), platform: 'zoom' };
  if (video) return { url: video, platform: null };
  return { url: null, platform: null };
}

export function materialRefs(ev: GEvent, fetchWebLinks: boolean): MaterialRef[] {
  const refs: MaterialRef[] = [];
  const seenIds = new Set<string>();
  for (const a of ev.attachments ?? []) {
    const id = a.fileId ?? (a.fileUrl ? driveFileId(a.fileUrl) : null);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    refs.push({ kind: 'drive', url: a.fileUrl ?? `https://drive.google.com/file/d/${id}`, title: a.title ?? null, fileId: id });
  }
  for (const url of linksIn(ev.description ?? '')) {
    if (refs.length >= MAX_LINKS) break;
    const id = driveFileId(url);
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      refs.push({ kind: 'drive', url, title: null, fileId: id });
      continue;
    }
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      continue;
    }
    if (MEETING_HOSTS.test(host) || SKIP_HOSTS.test(host)) continue;
    if (fetchWebLinks) refs.push({ kind: 'web', url, title: null, fileId: null });
  }
  return refs.slice(0, MAX_LINKS);
}

export interface MaterialFetcherDeps {
  google: GoogleService;
  web: WebFetcher;
}

export async function fetchMaterial(d: MaterialFetcherDeps, ownerId: string, ref: MaterialRef): Promise<FetchedMaterial> {
  const base = { url: ref.url, text: null, pdfBase64: null };
  try {
    if (ref.kind === 'drive' && ref.fileId) {
      const meta = await d.google.driveMeta(ownerId, ref.fileId);
      const kind = MIME_KIND[meta.mimeType];
      const title = meta.name || ref.title || 'Google file';
      const url = meta.webViewLink ?? ref.url;
      if (kind === 'google_slides' || kind === 'google_doc') {
        const text = (await d.google.driveExportText(ownerId, meta.id, 'text/plain')).slice(0, MAX_TEXT);
        return { ...base, kind, title, url, text, status: 'ok', error: null };
      }
      if (kind === 'google_sheet') {
        const text = (await d.google.driveExportText(ownerId, meta.id, 'text/csv')).slice(0, MAX_TEXT);
        return { ...base, kind, title, url, text, status: 'ok', error: null };
      }
      if (kind === 'pdf') {
        const buf = await d.google.driveDownload(ownerId, meta.id, MAX_PDF_BYTES);
        return { ...base, kind, title, url, pdfBase64: buf.toString('base64'), status: 'ok', error: null };
      }
      if (meta.mimeType.startsWith('text/')) {
        const buf = await d.google.driveDownload(ownerId, meta.id, MAX_PDF_BYTES);
        return { ...base, kind: 'google_doc', title, url, text: buf.toString('utf8').slice(0, MAX_TEXT), status: 'ok', error: null };
      }
      return { ...base, kind: 'google_doc', title, url, status: 'skipped', error: `File type not read (${meta.mimeType})`.slice(0, 200) };
    }
    const r = await d.web(ref.url);
    if (r.contentType.includes('application/pdf')) {
      if (r.body.length > MAX_PDF_BYTES) return { ...base, kind: 'pdf', title: ref.url, status: 'skipped', error: 'PDF is too large' };
      return { ...base, kind: 'pdf', title: titleFromUrl(r.finalUrl), pdfBase64: r.body.toString('base64'), status: 'ok', error: null };
    }
    if (r.contentType.includes('text/html') || r.contentType.includes('application/xhtml')) {
      const { title, text } = htmlToText(r.body.toString('utf8'));
      return { ...base, kind: 'web_page', title: (title || titleFromUrl(r.finalUrl)).slice(0, 200), text: text.slice(0, MAX_TEXT), status: text ? 'ok' : 'skipped', error: text ? null : 'Page had no readable text' };
    }
    if (r.contentType.startsWith('text/') || r.contentType === '') {
      return { ...base, kind: 'web_page', title: titleFromUrl(r.finalUrl), text: r.body.toString('utf8').slice(0, MAX_TEXT), status: 'ok', error: null };
    }
    return { ...base, kind: 'web_page', title: titleFromUrl(ref.url), status: 'skipped', error: `Content type not read (${r.contentType.split(';')[0]})`.slice(0, 200) };
  } catch (e) {
    const msg = e instanceof GoogleError || e instanceof WebFetchError ? e.message : 'Could not fetch this link';
    return { ...base, kind: ref.kind === 'drive' ? 'google_doc' : 'web_page', title: ref.title ?? titleFromUrl(ref.url), status: 'failed', error: msg.slice(0, 200) };
  }
}

function titleFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').filter(Boolean).pop();
    return (u.hostname + (last ? ` / ${decodeURIComponent(last)}` : '')).slice(0, 200);
  } catch {
    return url.slice(0, 200);
  }
}
