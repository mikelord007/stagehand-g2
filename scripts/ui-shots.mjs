// Dev helper: screenshots of every dashboard tab (desktop + phone) against a running server.
//   node scripts/ui-shots.mjs <ownerToken> <workshopId> <outDir> [serverUrl] [light|dark]
// Saves <outDir>/desktop-<tab>.png and phone-<tab>.png (full page), plus phone-<tab>-screen.png
// (one phone screen, so the fixed bottom tab bar is seen where it really sits).
import puppeteer from 'puppeteer-core';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const [, , token, wid, out, server = 'http://localhost:8787', scheme = 'light'] = process.argv;
const browserPath = [process.env.BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].filter(Boolean).find((p) => existsSync(p));
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b = await puppeteer.launch({ executablePath: browserPath, headless: true });
for (const [name, vp] of [['desktop', { width: 1366, height: 900 }], ['phone', { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }]]) {
  const p = await b.newPage();
  await p.setViewport(vp);
  await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
  await p.goto(server + '/');
  // eslint-disable-next-line no-undef -- runs in the page
  await p.evaluate((c) => localStorage.setItem('stagehand.hub.config.v1', c), JSON.stringify({ serverUrl: server, token, role: 'owner', workshopId: wid, workshopTitle: null, onboarded: true }));
  await p.reload();
  await sleep(2000);
  // The section tabs: a top row on desktop, a bottom tab bar on the phone (same <nav>).
  // eslint-disable-next-line no-undef -- runs in the page
  const tabs = await p.evaluate(() => [...document.querySelectorAll('nav button')].map((x) => x.firstChild?.textContent?.trim() ?? ''));
  for (const t of tabs) {
    // eslint-disable-next-line no-undef -- runs in the page
    await p.evaluate((label) => [...document.querySelectorAll('nav button')].find((x) => (x.firstChild?.textContent?.trim() ?? '') === label)?.click(), t);
    await sleep(900);
    if (name === 'phone') await p.screenshot({ path: join(out, `${name}-${t.toLowerCase()}-screen.png`) });
    await p.screenshot({ path: join(out, `${name}-${t.toLowerCase()}.png`), fullPage: true });
  }
  await p.close();
}
await b.close();
console.log('done', out);
