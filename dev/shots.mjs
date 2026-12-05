// Dev only: screenshots against the real HA (read-only) through dev/proxy.mjs. Token comes from env, never printed.
import { chromium } from 'playwright-core';
import { writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const APP = 'http://localhost:8133/local/mom/', OUT = '../screenshots/';
const tok = process.env.HA_TOKEN;
const HA = 'http://ha-bt.tail9a16fb.ts.net:8123';

function py(code) {
  return new Promise((resolve, reject) => {
    const p = spawn('python3', ['-c', code], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('close', c => c === 0 ? resolve(out.trim()) : reject(new Error(err || 'py ' + c)));
  });
}

const myId = await py(`
import os,json
import sys
sys.path.insert(0,'../tools')
# reuse the stdlib client without importing the CLI
import importlib.util
spec=importlib.util.spec_from_file_location('sr','../tools/set-readonly.py')
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
u=m.ws_call(${JSON.stringify(HA)}, os.environ['HA_TOKEN'], {'type':'auth/current_user'})
print(u['id'])
`);

function writeConfig(ids) {
  const list = Array.isArray(ids) ? ids : [ids];
  writeFileSync('../app/config.js',
    `window.HOMECHECK = { allowedUserIds: ${JSON.stringify(list)}, allowedNames: [] };\n`);
}

const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });

for (const scheme of ['light', 'dark']) {
  writeConfig(myId);
  const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, colorScheme: scheme, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  const errs = []; p.on('pageerror', e => errs.push(e.message)); p.on('console', m => { if (m.type()==='error') errs.push(m.text().replace(tok,'***')); });
  const api = []; p.on('request', r => { if (r.url().includes('/api/')) api.push(r.method()+' '+(r.url().split('?')[0].replace(/^https?:\/\/[^/]+/,''))); });

  await p.goto(APP); await p.waitForTimeout(400);
  await p.screenshot({ path: `${OUT}0-signin-${scheme}.png` });
  await p.evaluate((t) => localStorage.setItem('homecheck.auth', JSON.stringify({ access: t, refresh: '', exp: Date.now() + 3e6 })), tok);
  await p.reload();
  await p.waitForSelector('#home:not([hidden])', { timeout: 15000 });
  await p.screenshot({ path: `${OUT}1-home-${scheme}.png` });
  await p.click('#checkBtn');
  await p.waitForSelector('#snap:not([hidden]), #live:not([hidden])', { timeout: 40000 });
  await p.waitForTimeout(800);
  await p.screenshot({ path: `${OUT}2-checked-${scheme}.png`, fullPage: true });
  console.log(scheme, 'ok', await p.textContent('#headline'), '|', await p.textContent('#alarmVal'), '|', await p.textContent('#garageVal'));

  // Denied: lock to a different user, reload with the same token, confirm no entity fetches
  writeConfig('not-mom-user-id');
  const before = api.length;
  await p.reload();
  await p.waitForSelector('#denied:not([hidden])', { timeout: 15000 });
  await p.waitForTimeout(400);
  await p.screenshot({ path: `${OUT}4-denied-${scheme}.png` });
  const after = api.filter((x,i)=>i>=before);
  const entity = after.filter(x => x.includes('/api/states') || x.includes('camera_proxy') || x.includes('/api/hls'));
  console.log(scheme, 'denied headline:', await p.textContent('#headline'), '|', await p.textContent('#deniedAs'), '| entity fetches:', entity);

  console.log(scheme, 'errors:', errs.slice(0, 4));
  await ctx.close();
}
await b.close();
