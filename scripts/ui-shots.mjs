// Dev helper: screenshots of every tab of the app (desktop + phone) against a running server.
//   node scripts/ui-shots.mjs <token> <workshopId> <outDir> [serverUrl] [light|dark] [phoneWidths]
// <token> is any app token of the account (a signed-in device, or the older owner-login token).
// Saves <outDir>/desktop-<tab>.png and phone-<tab>.png (full page), plus phone-<tab>-screen.png
// (one phone screen). Settings is not a tab: it opens from the gear in the header.
// phoneWidths is a comma list (default 390); other widths save as phone<width>-<tab>.png, e.g. 360,390,430.
import puppeteer from 'puppeteer-core';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
const [, , token, wid, out, server = 'http://localhost:8787', scheme = 'light', widths = '390'] = process.argv;
const browserPath = [process.env.BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].filter(Boolean).find((p) => existsSync(p));
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b = await puppeteer.launch({ executablePath: browserPath, headless: true });
const phones = widths.split(',').map(Number).filter(Boolean).map((w) => [w === 390 ? 'phone' : `phone${w}`, { width: w, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }]);
for (const [name, vp] of [['desktop', { width: 1366, height: 900 }], ...phones]) {
  const p = await b.newPage();
  await p.setViewport(vp);
  await p.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: scheme }]);
  // Store the sign-in from a page that does not run the app: a running app writes its own config back.
  await p.goto(server + '/api/health');
  // eslint-disable-next-line no-undef -- runs in the page
  await p.evaluate((c) => localStorage.setItem('stagehand.hub.config.v1', c), JSON.stringify({ serverUrl: server, token, workshopId: wid, workshopTitle: null, onboarded: true }));
  await p.goto(server + '/');
  await sleep(2000);
  // The section tabs: a row under the header.
  // eslint-disable-next-line no-undef -- runs in the page
  const tabs = await p.evaluate(() => [...document.querySelectorAll('nav button')].map((x) => x.firstChild?.textContent?.trim() ?? ''));
  for (const t of tabs) {
    // eslint-disable-next-line no-undef -- runs in the page
    await p.evaluate((label) => [...document.querySelectorAll('nav button')].find((x) => (x.firstChild?.textContent?.trim() ?? '') === label)?.click(), t);
    await sleep(900);
    if (name !== 'desktop') await p.screenshot({ path: join(out, `${name}-${t.toLowerCase()}-screen.png`) });
    await p.screenshot({ path: join(out, `${name}-${t.toLowerCase()}.png`), fullPage: true });
  }
  // eslint-disable-next-line no-undef -- runs in the page
  await p.evaluate(() => document.querySelector('header button[aria-label="Settings"]')?.click());
  await sleep(900);
  if (name !== 'desktop') await p.screenshot({ path: join(out, `${name}-settings-screen.png`) });
  await p.screenshot({ path: join(out, `${name}-settings.png`), fullPage: true });
  await p.close();
}
await b.close();
console.log('done', out);
