// Dev only: loads the DEPLOYED app straight from HA (no proxy), injects the token into the headless browser only, screenshots Events.
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
const APP = 'http://ha-bt.tail9a16fb.ts.net:8123/local/mom/index.html', OUT = process.argv[2] || '../screenshots/';
mkdirSync(OUT, { recursive: true });
const tok = process.env.HA_TOKEN;
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
for (const [name, vp, mobile] of [['390', { width: 390, height: 844 }, true], ['1024', { width: 1024, height: 768 }, false]]) for (const scheme of ['light', 'dark']) {
  const ctx = await b.newContext({ viewport: vp, deviceScaleFactor: 2, colorScheme: scheme, isMobile: mobile, hasTouch: true });
  const p = await ctx.newPage(); const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text().replace(tok, '***')); });
  await p.goto(APP);
  await p.evaluate((t) => localStorage.setItem('homecheck.auth', JSON.stringify({ access: t, refresh: '', exp: Date.now() + 3e6 })), tok);
  await p.reload();
  await p.waitForSelector('#home:not([hidden])', { timeout: 15000 });
  await p.waitForTimeout(1500);
  await p.screenshot({ path: `${OUT}live-home-${name}-${scheme}.png` });
  await p.click('#tabEvents');
  await p.waitForSelector('.ev', { timeout: 15000 });
  await p.waitForFunction(() => [...document.querySelectorAll('.ev img')].filter((i) => i.classList.contains('in')).length >= 3, null, { timeout: 20000 });
  await p.waitForTimeout(800);
  await p.screenshot({ path: `${OUT}live-events-${name}-${scheme}.png` });
  await p.click('.ev >> nth=0');
  await p.waitForSelector('#vImg:not([hidden]), #vVid:not([hidden])', { timeout: 15000 });
  await p.waitForTimeout(600);
  await p.screenshot({ path: `${OUT}live-viewer-${name}-${scheme}.png` });
  console.log(name, scheme, 'version meta:', await p.evaluate(() => document.querySelector('meta[name=app-version]').content), '| tiles', await p.locator('.ev').count(), '| errors', errs);
  await ctx.close();
}
await b.close();
