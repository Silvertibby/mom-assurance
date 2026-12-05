/* Home Check: read-only. Only GETs, plus websocket current_user and camera/stream. No controls. */
(() => {
  const CONFIG = {
    alarm: 'alarm_control_panel.alarm_partition_1',
    garage: 'cover.smart_garage_door_25040808827948610701c4e7ae15825d_garage',
    camera: 'camera.192_168_50_140_7', // "Garage" (Lorex NVR channel)
  };
  const allow = window.HOMECHECK || {};
  const asList = (v) => (Array.isArray(v) ? v : (v ? [v] : []))
    .map((x) => String(x).trim()).filter(Boolean);
  const allowedIds = asList(allow.allowedUserIds || allow.allowedUserId);
  const allowedNames = asList(allow.allowedNames || allow.allowedName).map((s) => s.toLowerCase());
  const isConfigured = () => !!(allowedIds.length || allowedNames.length);
  const isAllowed = (user) => {
    if (!user) return false;
    if (allowedIds.includes(user.id)) return true;
    return allowedNames.includes((user.name || '').trim().toLowerCase());
  };

  const $ = (id) => document.getElementById(id);
  const app = $('app');
  const ORIGIN = location.origin;
  const CLIENT_ID = ORIGIN + '/';
  const REDIRECT = ORIGIN + location.pathname;
  const LS = 'homecheck.auth';
  let permitted = false; // set only after current_user matches the allow-list

  // ---------- auth (Home Assistant sign-in; tokens stay on this phone) ----------
  const loadAuth = () => { try { return JSON.parse(localStorage.getItem(LS)); } catch { return null; } };
  const saveAuth = (a) => localStorage.setItem(LS, JSON.stringify(a));
  const clearAuth = () => localStorage.removeItem(LS);

  async function tokenRequest(body) {
    const r = await fetch('/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: CLIENT_ID, ...body }),
    });
    if (!r.ok) throw Object.assign(new Error('auth'), { auth: true });
    return r.json();
  }

  async function handleRedirect() {
    const p = new URLSearchParams(location.search);
    const code = p.get('code');
    if (!code) return;
    const state = p.get('state');
    history.replaceState(null, '', location.pathname);
    if (state !== sessionStorage.getItem('homecheck.state')) return;
    const t = await tokenRequest({ grant_type: 'authorization_code', code });
    saveAuth({ access: t.access_token, refresh: t.refresh_token, exp: Date.now() + (t.expires_in - 60) * 1000 });
  }

  function signIn() {
    const state = Math.random().toString(36).slice(2);
    sessionStorage.setItem('homecheck.state', state);
    const q = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: REDIRECT, state });
    location.href = '/auth/authorize?' + q;
  }

  async function accessToken() {
    let a = loadAuth();
    if (!a) throw Object.assign(new Error('auth'), { auth: true });
    if (Date.now() < a.exp) return a.access;
    if (!a.refresh) throw Object.assign(new Error('auth'), { auth: true });
    const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: a.refresh });
    a = { access: t.access_token, refresh: a.refresh, exp: Date.now() + (t.expires_in - 60) * 1000 };
    saveAuth(a);
    return a.access;
  }

  async function get(path, opts = {}) {
    if (!permitted) throw new Error('not allowed');
    const r = await fetch(path, { ...opts, headers: { Authorization: 'Bearer ' + (await accessToken()) } });
    if (r.status === 401) { clearAuth(); throw Object.assign(new Error('auth'), { auth: true }); }
    if (!r.ok) throw new Error('http ' + r.status);
    return r;
  }
  const state = async (id) => (await get('/api/states/' + id)).json();

  // ---------- websocket: current_user and camera/stream only ----------
  async function wsCall(payload) {
    if (payload.type !== 'auth/current_user' && !permitted) throw new Error('not allowed');
    const token = await accessToken();
    return new Promise((resolve, reject) => {
      const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/websocket');
      const done = (fn, v) => { clearTimeout(to); try { ws.close(); } catch {} fn(v); };
      const to = setTimeout(() => done(reject, new Error('ws timeout')), 10000);
      ws.onerror = () => done(reject, new Error('ws'));
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: token }));
        else if (m.type === 'auth_ok') ws.send(JSON.stringify({ id: 1, ...payload }));
        else if (m.type === 'auth_invalid') done(reject, Object.assign(new Error('auth'), { auth: true }));
        else if (m.type === 'result') m.success ? done(resolve, m.result) : done(reject, new Error('ws result'));
      };
    });
  }

  // ---------- video helpers ----------
  const video = $('live');
  let hls = null;

  function loadScript(src) {
    return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
  }

  async function startVideo() {
    const url = (await wsCall({ type: 'camera/stream', entity_id: CONFIG.camera, format: 'hls' })).url;
    stopVideo();
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url;                                  // iPhone Safari: native HLS
    } else {
      if (!window.Hls) await loadScript('hls.min.js');  // desktop browsers (testing)
      hls = new Hls({ lowLatencyMode: true });
      hls.loadSource(url);
      hls.attachMedia(video);
    }
    await video.play().catch(() => {});
  }

  function stopVideo() {
    if (hls) { hls.destroy(); hls = null; }
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  const waitFrame = () => new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('no frame')), 20000);
    const ok = () => { clearTimeout(to); resolve(); };
    const check = () => { if (video.readyState >= 2 && video.videoWidth) ok(); };
    video.addEventListener('loadeddata', check);
    video.addEventListener('playing', check);
    video.addEventListener('timeupdate', check);
    check();
  });

  function grabFrame() {
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    const x = c.getContext('2d');
    x.drawImage(video, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data; // blank-frame check (all black)
    let sum = 0;
    for (let i = 0; i < d.length; i += 4000) sum += d[i] + d[i + 1] + d[i + 2];
    if (sum === 0) throw new Error('blank');
    return new Promise((res) => c.toBlob((b) => res(URL.createObjectURL(b)), 'image/jpeg', 0.85));
  }

  // ---------- snapshot: HA still if it works, otherwise a frame from the live stream ----------
  let snapUrl = null;
  async function snapshot() {
    const img = $('snap');
    let url = null, usedVideo = false;
    try {
      const r = await get('/api/camera_proxy/' + CONFIG.camera + '?t=' + Date.now());
      url = URL.createObjectURL(await r.blob());
    } catch (e) {
      if (e.auth) throw e;
      await startVideo();
      await waitFrame();
      for (let i = 0; i < 6 && !url; i++) {             // first frames can be black; retry a few times
        await new Promise((r) => setTimeout(r, 700));
        try { url = await grabFrame(); } catch { /* try again */ }
      }
      if (!url) usedVideo = true;                       // still blank: just show the live video
      if (!usedVideo) stopVideo();
    }
    if (snapUrl) URL.revokeObjectURL(snapUrl);
    snapUrl = url;
    $('ph').hidden = true;
    if (usedVideo) { img.hidden = true; video.hidden = false; setLiveButton(true); }
    else { video.hidden = true; img.src = url; img.hidden = false; setLiveButton(false); }
    $('snapCap').textContent = 'Garage · ' + fmtTime(new Date());
  }

  // ---------- display ----------
  const fmtTime = (d) => {
    const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString() ? 'Today ' + t : d.toLocaleDateString([], { weekday: 'short' }) + ' ' + t;
  };
  const since = (iso) => {
    if (!iso) return '';
    const d = new Date(iso), t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return 'since ' + (d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString([], { weekday: 'short' }) + ' ' + t);
  };

  const ALARM = {
    disarmed:          ['🔓', 'Off', 'warn'],
    armed_away:        ['🛡️', 'On · Away', 'good'],
    armed_home:        ['🛡️', 'On · Stay', 'good'],
    armed_night:       ['🌙', 'On · Night', 'good'],
    armed_vacation:    ['🛡️', 'On · Away', 'good'],
    armed_custom_bypass: ['🛡️', 'On', 'good'],
    arming:            ['⏳', 'Turning on…', 'warn'],
    pending:           ['⏳', 'Waiting…', 'warn'],
    disarming:         ['⏳', 'Turning off…', 'warn'],
    triggered:         ['🚨', 'ALARM!', 'bad'],
  };
  const COVER = {
    closed:  ['🚗', 'Closed', 'good'],
    open:    ['🚪', 'OPEN', 'bad'],
    opening: ['⬆️', 'Opening…', 'warn'],
    closing: ['⬇️', 'Closing…', 'warn'],
  };

  function paint(card, ico, val, [i, v, cls]) {
    $(ico).textContent = i; $(val).textContent = v;
    const el = $(card); el.className = 'card ' + cls; void el.offsetWidth; el.classList.add('pop');
  }

  function show(alarm, garage) {
    const a = ALARM[alarm.state] || ['❓', "Can't tell", 'warn'];
    const g = COVER[garage.state] || ['❓', "Can't tell", 'warn'];
    paint('alarmCard', 'alarmIco', 'alarmVal', a);
    paint('garageCard', 'garageIco', 'garageVal', g);
    $('alarmSub').textContent = since(alarm.last_changed);
    $('garageSub').textContent = since(garage.last_changed);
    const armed = alarm.state.startsWith('armed');
    let h;
    if (alarm.state === 'triggered') h = 'Alarm is going off!';
    else if (armed && garage.state === 'closed') h = 'All locked up! 🎉';
    else if (garage.state === 'open' && !armed) h = 'Heads up!';
    else if (garage.state === 'open') h = 'Garage is open';
    else if (!armed) h = 'Alarm is off';
    else h = 'Almost there…';
    $('headline').textContent = h;
    $('results').hidden = false;
  }

  function setLiveButton(playing) { $('liveBtn').textContent = playing ? '⏹ Stop live' : '▶ Watch live'; $('liveBtn').dataset.playing = playing ? '1' : ''; }

  function setBusy(b) {
    app.dataset.view = b ? 'busy' : 'idle';
    $('checkBtn').disabled = b;
    $('checkLabel').textContent = b ? 'Checking…' : ($('results').hidden ? 'Check home' : 'Check again');
  }
  const say = (t, err) => { $('msg').textContent = t || ''; $('msg').className = err ? 'err' : ''; };

  function hideAll() {
    stopVideo();
    ['signin', 'denied', 'setup', 'home', 'results'].forEach((id) => { $(id).hidden = true; });
    permitted = false;
  }
  function needSignIn() {
    hideAll();
    $('signin').hidden = false;
    $('headline').textContent = 'Hi Mom!';
  }
  function showDenied(user) {
    hideAll();
    $('denied').hidden = false;
    $('headline').textContent = 'Sorry!';
    $('deniedAs').textContent = user && user.name ? 'Signed in as ' + user.name + '.' : '';
  }
  function showSetup(user) {
    hideAll();
    $('setup').hidden = false;
    $('headline').textContent = 'Almost ready';
    $('setupId').textContent = (user && user.id) || '';
  }
  function switchLogin() { clearAuth(); needSignIn(); }

  async function gate() {
    const user = await wsCall({ type: 'auth/current_user' });
    if (!isConfigured()) { showSetup(user); return false; }
    if (!isAllowed(user)) { showDenied(user); return false; }
    permitted = true;
    return true;
  }

  async function check() {
    if (!permitted) return;
    say('');
    setBusy(true);
    stopVideo(); video.hidden = true; setLiveButton(false);
    try {
      if (!(await gate())) return;
      const [alarm, garage] = await Promise.all([state(CONFIG.alarm), state(CONFIG.garage)]);
      show(alarm, garage);
      await snapshot().catch((e) => { if (e.auth) throw e; $('snap').hidden = true; $('ph').hidden = false; $('snapCap').textContent = 'No picture right now'; });
    } catch (e) {
      if (e.auth) needSignIn();
      else say("Can't reach home 😕  Is Tailscale on?", true);
    } finally { setBusy(false); }
  }

  async function live() {
    if (!permitted) return;
    if ($('liveBtn').dataset.playing) {
      stopVideo(); video.hidden = true; setLiveButton(false);
      if (snapUrl) { $('snap').src = snapUrl; $('snap').hidden = false; }
      return;
    }
    $('liveBtn').disabled = true; say('');
    try {
      if (!(await gate())) return;
      await startVideo();
      video.hidden = false; $('snap').hidden = true; $('ph').hidden = true; setLiveButton(true);
      $('snapCap').textContent = 'Live 🔴';
    } catch (e) {
      if (e.auth) needSignIn(); else say("Can't start the video 😕", true);
    } finally { $('liveBtn').disabled = false; }
  }

  // ---------- go ----------
  $('checkBtn').addEventListener('click', check);
  $('liveBtn').addEventListener('click', live);
  $('signinBtn').addEventListener('click', signIn);
  $('deniedBtn').addEventListener('click', switchLogin);
  $('setupBtn').addEventListener('click', switchLogin);
  document.addEventListener('visibilitychange', () => { if (document.hidden) { stopVideo(); video.hidden = true; setLiveButton(false); } });

  (async () => {
    try { await handleRedirect(); } catch { needSignIn(); say('Sign-in did not work. Try again.', true); return; }
    if (!loadAuth()) { needSignIn(); return; }
    try {
      if (await gate()) {
        $('home').hidden = false;
        $('headline').textContent = 'Hi Mom!';
      }
    } catch (e) {
      if (e.auth) needSignIn();
      else { needSignIn(); say("Can't reach home 😕  Is Tailscale on?", true); }
    }
  })();
})();
