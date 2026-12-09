// Dev only: Events tab screenshots against the real HA (read-only) through dev/proxy.mjs. Token comes from env, never printed.
// Run proxy first:  node proxy.mjs &   then:  node shots-events.mjs
import { chromium } from 'playwright-core';
import { writeFileSync, mkdirSync } from 'node:fs';

const APP = 'http://localhost:8133/local/mom/', OUT = process.argv[2] || '../screenshots/';
mkdirSync(OUT, { recursive: true });
const tok = process.env.HA_TOKEN;
const HA = 'ws://ha-bt.tail9a16fb.ts.net:8123/api/websocket';

const myId = await new Promise((resolve, reject) => {
  const ws = new WebSocket(HA);
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: tok }));
    else if (m.type === 'auth_ok') ws.send(JSON.stringify({ id: 1, type: 'auth/current_user' }));
    else if (m.type === 'result') { ws.close(); resolve(m.result.id); }
    else if (m.type === 'auth_invalid') reject(new Error('auth'));
  };
});
writeFileSync('../app/config.js', `window.HOMECHECK = { allowedUserIds: ${JSON.stringify([myId])}, allowedNames: [] };\n`);

const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
const sizes = [['390', { width: 390, height: 844 }, true], ['1024', { width: 1024, height: 768 }, false]];

for (const [name, vp, mobile] of sizes) for (const scheme of ['light', 'dark']) {
  const ctx = await b.newContext({ viewport: vp, deviceScaleFactor: 2, colorScheme: scheme, isMobile: mobile, hasTouch: true });
  const p = await ctx.newPage();
  const errs = [], api = [];
  p.on('pageerror', (e) => errs.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text().replace(tok, '***')); });
  p.on('request', (r) => { const u = r.url(); if (u.includes('/api/') && !u.includes('websocket')) api.push(r.method() + ' ' + u.replace(/^https?:\/\/[^/]+/, '').split('?')[0].replace(/[0-9.]+-\w+/, '<id>')); });

  // pretend some events have a clip (real HA has none yet) and serve a test clip
  await p.routeWebSocket(/\/api\/websocket/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      try {
        const j = JSON.parse(m);
        if (j.type === 'result' && typeof j.result === 'string' && j.result.startsWith('[{"id"')) {
          const arr = JSON.parse(j.result); arr.slice(0, 3).forEach((e) => { e.has_clip = true; }); j.result = JSON.stringify(arr);
          return ws.send(JSON.stringify(j));
        }
      } catch {}
      ws.send(m);
    });
  });
  await p.route('**/clip.mp4', (r) => r.fulfill({ path: '/tmp/test-clip.mp4', contentType: 'video/mp4' }));

  await p.goto(APP);
  await p.evaluate((t) => localStorage.setItem('homecheck.auth', JSON.stringify({ access: t, refresh: '', exp: Date.now() + 3e6 })), tok);
  await p.reload();
  await p.waitForSelector('#home:not([hidden])', { timeout: 15000 });
  await p.waitForTimeout(1500);
  await p.screenshot({ path: `${OUT}e1-home-${name}-${scheme}.png` });
  console.log(name, scheme, 'badge:', await p.textContent('#evBadge'));

  await p.click('#checkBtn');
  await p.waitForSelector('#results:not([hidden])', { timeout: 40000 });
  await p.waitForSelector('#app[data-view=idle]', { timeout: 60000 });
  await p.waitForTimeout(800);
  await p.screenshot({ path: `${OUT}e5-checked-${name}-${scheme}.png` });
  console.log(name, scheme, 'check:', await p.textContent('#alarmVal'), '|', await p.textContent('#garageVal'));

  await p.click('#tabEvents');
  await p.waitForSelector('.ev', { timeout: 15000 });
  await p.waitForFunction(() => [...document.querySelectorAll('.ev img')].filter((i) => i.classList.contains('in')).length >= 3, null, { timeout: 20000 });
  await p.waitForTimeout(800);
  await p.screenshot({ path: `${OUT}e2-events-${name}-${scheme}.png` });
  console.log(name, scheme, 'headline:', await p.textContent('#headline'), '| tiles:', await p.locator('.ev').count(), '| first:', (await p.textContent('.ev .what')) + ' / ' + (await p.textContent('.ev .when')));

  await p.click('.ev >> nth=0');                 // has a (test) clip
  await p.waitForSelector('#vVid:not([hidden])', { timeout: 15000 });
  await p.waitForTimeout(1200);
  await p.screenshot({ path: `${OUT}e3-clip-${name}-${scheme}.png` });
  console.log(name, scheme, 'video ok:', await p.evaluate(() => { const v = document.getElementById('vVid'); return v.readyState >= 2 && v.videoWidth > 0 && v.currentTime > 0; }));

  // find a tile without a clip -> snapshot fallback
  await p.click('#vClose');
  const noClip = p.locator('.ev:not(:has(.play))').first();
  await noClip.scrollIntoViewIfNeeded(); await noClip.click();
  await p.waitForSelector('#vImg:not([hidden])', { timeout: 15000 });
  await p.waitForTimeout(500);
  await p.screenshot({ path: `${OUT}e4-snapshot-${name}-${scheme}.png` });
  await p.click('#vClose');

  await p.click('#tabHome');
  await p.waitForTimeout(300);
  console.log(name, scheme, 'back home headline:', await p.textContent('#headline'));
  console.log(name, scheme, 'api calls:', [...new Set(api)]);
  console.log(name, scheme, 'errors:', errs.slice(0, 5));
  await ctx.close();
}
await b.close();
writeFileSync('../app/config.js', '');
