// Dev only: screenshots against the real HA (read-only) through dev/proxy.mjs. Token comes from env, never printed.
import { chromium } from 'playwright-core';
const URL = 'http://localhost:8133/local/mom/', OUT = '../screenshots/';
const tok = process.env.HA_TOKEN;
const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
for (const scheme of ['light', 'dark']) {
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: scheme, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message)); p.on('console', m => { if (m.type()==='error') errs.push(m.text().replace(tok,'***')); });
  const mutating = []; p.on('request', r => { if (r.url().includes('/api/') && r.method() !== 'GET') mutating.push(r.method()+' '+new URL(r.url()).pathname); });
  await p.goto(URL); await p.waitForTimeout(500);
  await p.screenshot({ path: `${OUT}0-signin-${scheme}.png` });
  await p.evaluate((t) => localStorage.setItem('homecheck.auth', JSON.stringify({ access: t, refresh: '', exp: Date.now() + 3e6 })), tok);
  await p.reload(); await p.waitForTimeout(300);
  await p.screenshot({ path: `${OUT}1-home-${scheme}.png` });
  await p.click('#checkBtn');
  await p.waitForSelector('#snap:not([hidden]), #live:not([hidden])', { timeout: 40000 });
  await p.waitForTimeout(1200);
  await p.screenshot({ path: `${OUT}2-checked-${scheme}.png`, fullPage: true });
  console.log(scheme, 'headline:', await p.textContent('#headline'), '| alarm:', await p.textContent('#alarmVal'), '| garage:', await p.textContent('#garageVal'), '|', await p.textContent('#snapCap'), '| img', await p.evaluate(()=>{const i=document.getElementById('snap');return i.hidden?'hidden':i.naturalWidth+'x'+i.naturalHeight}));
  await p.click('#liveBtn'); await p.waitForTimeout(7000);
  console.log(scheme, 'live: paused', await p.evaluate(() => document.getElementById('live').paused), 'time', await p.evaluate(() => document.getElementById('live').currentTime.toFixed(1)), await p.textContent('#snapCap'));
  await p.screenshot({ path: `${OUT}3-live-${scheme}.png`, fullPage: true });
  console.log(scheme, 'errors:', errs.slice(0, 5), 'non-GET api calls:', mutating);
  await ctx.close();
}
await b.close();
