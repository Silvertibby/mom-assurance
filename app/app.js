/* Home Check: read-only. GETs plus websocket current_user, camera/capabilities,
   camera/webrtc/offer+candidate, camera/stream (HLS fallback), and frigate/events/get
   (Events tab; thumbnails and clips via /api/frigate/notifications/). No controls. */
(() => {
  const DEFAULTS = {
    alarm: 'alarm_control_panel.alarm_partition_1',
    garage: 'cover.smart_garage_door_25040808827948610701c4e7ae15825d_garage',
    backDoor: 'lock.kitchen_back_door',
    garageLock: 'lock.garage_garage_door',
    cameras: [
      { label: 'Garage', entity: 'camera.192_168_50_140_7' },
      // Frigate "Front Door" has a still image but no HA stream; the Lorex
      // channel in the same Front Entrance area is used for Watch live.
      { label: 'Front door', entity: 'camera.front_door', stream: 'camera.192_168_50_140' },
    ],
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

  const normalizeCam = (c) => {
    if (typeof c === 'string') return { label: 'Camera', entity: c, stream: c };
    const entity = c.entity || c.id || c.camera;
    if (!entity) return null;
    return { label: c.label || 'Camera', entity, stream: c.stream || entity };
  };
  const cameras = (() => {
    const raw = allow.cameras || allow.camera || DEFAULTS.cameras;
    const list = (Array.isArray(raw) ? raw : [raw]).map(normalizeCam).filter(Boolean);
    return list.length ? list : DEFAULTS.cameras.map(normalizeCam);
  })();

  const $ = (id) => document.getElementById(id);
  const app = $('app');
  const ORIGIN = location.origin;
  const CLIENT_ID = ORIGIN + '/';
  const REDIRECT = ORIGIN + location.pathname;
  const LS = 'homecheck.auth';
  let permitted = false;

  // ---------- auth (tokens stay on this phone) ----------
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

  // Sign-in state: localStorage, not sessionStorage. In the iPhone home-screen app the
  // login page can open in a separate sheet, and sessionStorage is not shared with it.
  const STATE_KEY = 'homecheck.state';
  function readState() {
    try { const v = localStorage.getItem(STATE_KEY); if (v) return v; } catch {}
    try { return sessionStorage.getItem(STATE_KEY); } catch { return null; }
  }
  function writeState(v) {
    try { localStorage.setItem(STATE_KEY, v); } catch {}
    try { sessionStorage.setItem(STATE_KEY, v); } catch {}
  }
  function clearState() {
    try { localStorage.removeItem(STATE_KEY); } catch {}
    try { sessionStorage.removeItem(STATE_KEY); } catch {}
  }

  async function handleRedirect() {
    const p = new URLSearchParams(location.search);
    const code = p.get('code');
    if (!code) return;
    const state = p.get('state');
    history.replaceState(null, '', location.pathname);
    const saved = readState();
    clearState();
    if (!state || state !== saved) return;
    const t = await tokenRequest({ grant_type: 'authorization_code', code });
    saveAuth({ access: t.access_token, refresh: t.refresh_token, exp: Date.now() + (t.expires_in - 60) * 1000 });
  }

  function signIn() {
    const state = Math.random().toString(36).slice(2);
    writeState(state);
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

  // ---------- persistent websocket (needed for the WebRTC offer subscription) ----------
  const sock = (() => {
    let ws = null, ready = null, authed = false, next = 1;
    const pending = new Map(), subs = new Map();
    const url = () => (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/websocket';

    async function connect() {
      if (ws && ws.readyState === 1 && authed) return;
      if (ready) return ready;
      ready = (async () => {
        const token = await accessToken();
        await new Promise((resolve, reject) => {
          const socket = new WebSocket(url());
          const to = setTimeout(() => reject(new Error('ws timeout')), 10000);
          socket.onerror = () => reject(new Error('ws'));
          socket.onclose = () => {
            authed = false; ready = null; ws = null;
            for (const [id, p] of pending) p.reject(new Error('ws closed'));
            pending.clear();
          };
          socket.onmessage = (ev) => {
            let m;
            try { m = JSON.parse(ev.data); }
            catch (err) { return; }

            if (m.type === 'auth_required') socket.send(JSON.stringify({ type: 'auth', access_token: token }));
            else if (m.type === 'auth_ok') { clearTimeout(to); ws = socket; authed = true; resolve(); }
            else if (m.type === 'auth_invalid') { clearTimeout(to); reject(Object.assign(new Error('auth'), { auth: true })); }
            else if (m.type === 'result') {              const p = pending.get(m.id);
              if (p) { pending.delete(m.id); m.success ? p.resolve(m.result) : p.reject(new Error((m.error && m.error.message) || 'ws result')); }
            } else if (m.type === 'event') {
              const cb = subs.get(m.id);
              if (cb) cb(m.event);
            }
          };
        });
      })();
      try { await ready; } catch (e) { ready = null; throw e; }
    }

    function request(payload, onEvent) {
      const id = next++;
      const promise = new Promise((resolve, reject) => {
        const to = setTimeout(() => { pending.delete(id); if (onEvent) subs.delete(id); reject(new Error('ws timeout')); }, 20000);
        pending.set(id, { resolve: (v) => { clearTimeout(to); resolve(v); }, reject: (e) => { clearTimeout(to); reject(e); } });
        if (onEvent) subs.set(id, onEvent);
      });
      ws.send(JSON.stringify({ id, ...payload }));
      return { id, promise };
    }

    async function call(payload) {
      if (payload.type !== 'auth/current_user' && !permitted) throw new Error('not allowed');
      await connect();
      return request(payload).promise;
    }

    async function subscribe(payload, onEvent) {
      if (payload.type !== 'auth/current_user' && !permitted) throw new Error('not allowed');
      await connect();
      const { id, promise } = request(payload, onEvent);
      await promise;
      return () => {
        subs.delete(id);
        try { request({ type: 'unsubscribe_events', subscription: id }); } catch {}
      };
    }

    function close() {
      try { if (ws) ws.close(); } catch {}
      ws = null; authed = false; ready = null;
    }
    return { call, subscribe, close };
  })();
  const wsCall = (payload) => sock.call(payload);

  // ---------- per-camera players ----------
  const players = []; // { cam, root, img, video, ph, cap, btn, snapUrl, live, hls, pc, unsub }

  function loadScript(src) {
    return new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
  }

  function waitFrame(video, ms = 20000) {
    return new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('no frame')), ms);
      const ok = () => { clearTimeout(to); video.removeEventListener('loadeddata', check); video.removeEventListener('playing', check); video.removeEventListener('timeupdate', check); resolve(); };
      const check = () => { if (video.readyState >= 2 && video.videoWidth) ok(); };
      video.addEventListener('loadeddata', check);
      video.addEventListener('playing', check);
      video.addEventListener('timeupdate', check);
      check();
    });
  }

  function grabFrame(video) {
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    const x = c.getContext('2d');
    x.drawImage(video, 0, 0);
    const d = x.getImageData(0, 0, c.width, c.height).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4000) sum += d[i] + d[i + 1] + d[i + 2];
    if (sum === 0) throw new Error('blank');
    return new Promise((res) => c.toBlob((b) => res(URL.createObjectURL(b)), 'image/jpeg', 0.85));
  }

  function setLiveButton(p, playing) {
    p.btn.textContent = playing ? '⏹ Stop live' : '▶ Watch live';
    p.btn.dataset.playing = playing ? '1' : '';
  }

  function stopPlayer(p) {
    if (p.unsub) { try { p.unsub(); } catch {} p.unsub = null; }
    if (p.pc) { try { p.pc.close(); } catch {} p.pc = null; }
    if (p.hls) { try { p.hls.destroy(); } catch {} p.hls = null; }
    const v = p.video;
    v.pause();
    if (v.srcObject) { v.srcObject.getTracks().forEach((t) => t.stop()); v.srcObject = null; }
    v.removeAttribute('src');
    v.load();
    p.live = null;
  }

  function stopAll() { players.forEach(stopPlayer); }

  function race(promise, ms, label) {
    return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(label || 'timeout')), ms))]);
  }

  async function startWebRtc(p) {
    const start = Date.now();
    if (!window.isSecureContext || !window.RTCPeerConnection) throw new Error('no webrtc');
    const entity = p.cam.stream;
const caps = await sock.call({ type: 'camera/capabilities', entity_id: entity });
    const types = caps.frontend_stream_types || [];
    if (!types.includes('web_rtc')) throw new Error('no webrtc');
    const client = await sock.call({ type: 'camera/webrtc/get_client_config', entity_id: entity });
    const pc = new RTCPeerConnection(client.configuration || {});
    p.pc = pc;
    const media = new MediaStream();
    p.video.srcObject = media;
    pc.ontrack = (ev) => {
      if (ev.streams && ev.streams[0]) p.video.srcObject = ev.streams[0];
      else media.addTrack(ev.track);
    };
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.addTransceiver('video', { direction: 'recvonly' });
    if (client.dataChannel) pc.createDataChannel(client.dataChannel);

    let sessionId = null;
    const queued = [];
    const flush = () => {
      if (!sessionId) return;
      for (const c of queued.splice(0)) {
        sock.call({ type: 'camera/webrtc/candidate', entity_id: entity, session_id: sessionId, candidate: c }).catch(() => {});
      }
    };
    pc.onicecandidate = (e) => {
      const init = e.candidate && e.candidate.toJSON ? e.candidate.toJSON() : (e.candidate || null);
      if (!init || !init.candidate) return;
      if (!sessionId) queued.push(init); else {
        sock.call({ type: 'camera/webrtc/candidate', entity_id: entity, session_id: sessionId, candidate: init }).catch(() => {});
      }
    };

const offer = await race(pc.createOffer(), 4000, 'createOffer timeout');
    // setLocalDescription can wait on STUN; send the offer after a short wait either way
await Promise.race([pc.setLocalDescription(offer), new Promise((r) => setTimeout(r, 1500))]);

    let offerErr = null;
p.unsub = await sock.subscribe(
      { type: 'camera/webrtc/offer', entity_id: entity, offer: offer.sdp },
      (ev) => {
        if (!ev) return;
        if (ev.type === 'session') { sessionId = ev.session_id; flush(); }
        else if (ev.type === 'answer') pc.setRemoteDescription({ type: 'answer', sdp: ev.answer }).catch(() => {});
        else if (ev.type === 'candidate' && ev.candidate) pc.addIceCandidate(ev.candidate).catch(() => {});
        else if (ev.type === 'error') { offerErr = new Error(ev.message || ev.code || 'webrtc'); if (p._webrtcCheck) p._webrtcCheck(); }
      }
    );
await Promise.race([p.video.play(), new Promise((r) => setTimeout(r, 500))]).catch(() => {});
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(offerErr || new Error('webrtc timeout')), 8000);
      const done = (err) => { clearTimeout(to); pc.oniceconnectionstatechange = null; pc.onconnectionstatechange = null; err ? reject(err) : resolve(); };
      const check = () => {
        if (offerErr) done(offerErr);
        else if (p.video.readyState >= 2 && p.video.videoWidth) done();
        else if (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed') done(new Error('webrtc ice failed'));
      };
      p.video.addEventListener('loadeddata', check);
      p.video.addEventListener('playing', check);
      p.video.addEventListener('timeupdate', check);
      pc.oniceconnectionstatechange = check;
      pc.onconnectionstatechange = check;
      p._webrtcCheck = check;
      check();
    });
    p._webrtcCheck = null;
    p.live = 'webrtc';
    p.lastStartMs = Date.now() - start;
  }

  async function startHls(p) {
    const start = Date.now();
    const entity = p.cam.stream;
    const url = (await sock.call({ type: 'camera/stream', entity_id: entity, format: 'hls' })).url;
    if (p.video.canPlayType('application/vnd.apple.mpegurl')) {
      p.video.src = url;
    } else {
      if (!window.Hls) await loadScript('hls.min.js');
      p.hls = new Hls({ lowLatencyMode: true });
      p.hls.loadSource(url);
      p.hls.attachMedia(p.video);
    }
await Promise.race([p.video.play(), new Promise((r) => setTimeout(r, 500))]).catch(() => {});
    await waitFrame(p.video);
    p.live = 'hls';
    p.lastStartMs = Date.now() - start;
  }

  async function startVideo(p) {
    stopPlayer(p);
    try {
      await startWebRtc(p);
    } catch (e) {
      if (e.auth) throw e;
      stopPlayer(p);
      await startHls(p);
    }
  }

  async function snapshot(p) {
    let url = null, usedVideo = false;
    try {
      const r = await get('/api/camera_proxy/' + p.cam.entity + '?t=' + Date.now());
      url = URL.createObjectURL(await r.blob());
    } catch (e) {
      if (e.auth) throw e;
      await startVideo(p);
      await waitFrame(p.video).catch(() => {});
      for (let i = 0; i < 6 && !url; i++) {
        await new Promise((r) => setTimeout(r, 700));
        try { url = await grabFrame(p.video); } catch { /* retry */ }
      }
      if (!url) usedVideo = true;
      if (!usedVideo) stopPlayer(p);
    }
    if (p.snapUrl) URL.revokeObjectURL(p.snapUrl);
    p.snapUrl = url;
    p.ph.hidden = true;
    if (usedVideo) { p.img.hidden = true; p.video.hidden = false; setLiveButton(p, true); }
    else { p.video.hidden = true; p.img.src = url; p.img.hidden = false; p.img.alt = p.cam.label + ' camera'; setLiveButton(p, false); }
    p.cap.textContent = p.cam.label + ' · ' + fmtTime(new Date());
  }

  async function toggleLive(p) {
    if (!permitted) return;
    if (p.btn.dataset.playing) {
      stopPlayer(p);
      p.video.hidden = true;
      setLiveButton(p, false);
      if (p.snapUrl) { p.img.src = p.snapUrl; p.img.hidden = false; }
      p.cap.textContent = p.cam.label + ' · ' + fmtTime(new Date());
      return;
    }
    p.btn.disabled = true; say('');
    try {
      if (!(await gate())) return;
      players.forEach((other) => { if (other !== p && other.btn.dataset.playing) { stopPlayer(other); other.video.hidden = true; setLiveButton(other, false); if (other.snapUrl) { other.img.src = other.snapUrl; other.img.hidden = false; } } });
      await startVideo(p);
      p.video.hidden = false; p.img.hidden = true; p.ph.hidden = true; setLiveButton(p, true);
      p.cap.textContent = p.cam.label + ' · Live 🔴';
    } catch (e) {
      if (e.auth) needSignIn(); else say("Can't start the video 😕", true);
    } finally { p.btn.disabled = false; }
  }

  function mountCams() {
    const host = $('cams');
    const tpl = $('camTpl');
    host.innerHTML = '';
    players.length = 0;
    cameras.forEach((cam) => {
      const root = tpl.content.firstElementChild.cloneNode(true);
      const p = {
        cam, root,
        img: root.querySelector('.snap'),
        video: root.querySelector('.live'),
        ph: root.querySelector('.ph'),
        cap: root.querySelector('.cap'),
        btn: root.querySelector('.liveBtn'),
        snapUrl: null, live: null, hls: null, pc: null, unsub: null,
      };
      p.cap.textContent = cam.label;
      p.btn.addEventListener('click', () => toggleLive(p));
      host.appendChild(root);
      players.push(p);
    });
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
  // Back door = Weiser lock (locked/unlocked only; not the door contact).
  const LOCK = {
    locked:    ['🔒', 'Locked', 'good'],
    locking:   ['🔒', 'Locking…', 'warn'],
    unlocked:  ['🔓', 'UNLOCKED', 'bad'],
    unlocking: ['🔓', 'Unlocking…', 'warn'],
    jammed:    ['⚠️', 'Jammed!', 'bad'],
  };

  const COVER = {
    closed:  ['🚗', 'Closed', 'good'],
    open:    ['🚪', 'OPEN', 'bad'],
    opening: ['⬆️', 'Opening…', 'warn'],
    closing: ['⬇️', 'Closing…', 'warn'],
  };

  function paint(card, ico, val, [i, v, cls]) {
    $(ico).textContent = i; $(val).textContent = v;
    const el = $(card); el.className = 'card tap ' + cls; void el.offsetWidth; el.classList.add('pop');
  }

  function show(alarm, garage, back, glock) {
    const a = ALARM[alarm.state] || ['❓', "Can't tell", 'warn'];
    const g = COVER[garage.state] || ['❓', "Can't tell", 'warn'];
    paint('alarmCard', 'alarmIco', 'alarmVal', a);
    paint('garageCard', 'garageIco', 'garageVal', g);
    $('alarmSub').textContent = since(alarm.last_changed);
    $('garageSub').textContent = since(garage.last_changed);
    const bs = back && back.state;
    const b = LOCK[bs] || ['❓', "Can't tell", 'warn'];
    paint('backCard', 'backIco', 'backVal', b);
    $('backSub').textContent = back ? since(back.last_changed) : '';
    const backLocked = bs === 'locked';
    const gs = glock && glock.state;
    paint('glockCard', 'glockIco', 'glockVal', LOCK[gs] || ['❓', "Can't tell", 'warn']);
    $('glockSub').textContent = glock ? since(glock.last_changed) : '';
    const glockLocked = gs === 'locked';
    const armed = alarm.state.startsWith('armed');
    let h;
    if (alarm.state === 'triggered') h = 'Alarm is going off!';
    else if (bs === 'jammed') h = 'Back door lock is jammed!';
    else if (gs === 'jammed') h = 'Garage door lock is jammed!';
    else if (bs === 'unlocked') h = 'Back door is unlocked';
    else if (gs === 'unlocked') h = 'Garage door lock is unlocked';
    else if (armed && garage.state === 'closed' && backLocked && glockLocked) h = 'All locked up! 🎉';
    else if (armed && garage.state === 'closed') h = 'Almost there…';
    else if (garage.state === 'open' && !armed) h = 'Heads up!';
    else if (garage.state === 'open') h = 'Garage is open';
    else if (!armed) h = 'Alarm is off';
    else h = 'Almost there…';
    $('headline').textContent = h;
    $('results').hidden = false;
  }

  function setBusy(b) {
    app.dataset.view = b ? 'busy' : 'idle';
    $('checkBtn').disabled = b;
    $('checkLabel').textContent = b ? 'Checking…' : ($('results').hidden ? 'Check home' : 'Check again');
  }
  const say = (t, err) => { $('msg').textContent = t || ''; $('msg').className = err ? 'err' : ''; };

  function hideAll() {
    stopAll();
    ['signin', 'denied', 'setup', 'home', 'results'].forEach((id) => { $(id).hidden = true; });
    permitted = false;
    stopTabs();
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
    stopAll();
    players.forEach((p) => { p.video.hidden = true; setLiveButton(p, false); });
    try {
      if (!(await gate())) return;
      const [alarm, garage, back, glock] = await Promise.all([
        state(DEFAULTS.alarm), state(DEFAULTS.garage),
        // A missing/unreadable lock shows "Can't tell" instead of failing the whole check.
        state(DEFAULTS.backDoor).catch((e) => { if (e.auth) throw e; return null; }),
        state(DEFAULTS.garageLock).catch((e) => { if (e.auth) throw e; return null; }),
      ]);
      show(alarm, garage, back, glock);
      const results = await Promise.all(players.map((p) => snapshot(p).then(() => null, (e) => e)));
      const authErr = results.find((e) => e && e.auth);
      if (authErr) throw authErr;
      players.forEach((p, i) => {
        if (results[i]) { p.img.hidden = true; p.ph.hidden = false; p.cap.textContent = p.cam.label + ' · No picture right now'; }
      });
    } catch (e) {
      if (e.auth) needSignIn();
      else say("Can't reach home 😕  Is Tailscale on?", true);
    } finally { setBusy(false); }
  }

  // ---------- events (Frigate via HA, read-only) ----------
  const FRIGATE = String(allow.frigateInstance || 'frigate');
  const EV_DAYS = 3, EV_PAGE = 18, GROUP_GAP = 180, TZ = 'America/Vancouver';
  const SEEN = 'homecheck.eventsSeen';
  const WHAT = {
    person: ['🚶', 'Person'], bird: ['🐦', 'Bird'], cat: ['🐱', 'Cat'], dog: ['🐶', 'Dog'],
    car: ['🚗', 'Car'], package: ['📦', 'Package'],
  };
  const cap = (s) => { s = String(s || '').replace(/_/g, ' ').trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
  const whatOf = (e) => WHAT[e.label] || ['🔔', cap(e.label) || 'Something'];
  const dayKey = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  function whenOf(sec) {
    const d = new Date(sec * 1000);
    const t = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(d).replace(/\s/g, ' ');
    const k = dayKey(d);
    let day;
    if (k === dayKey(new Date())) day = 'today';
    else if (k === dayKey(new Date(Date.now() - 864e5))) day = 'yesterday';
    else day = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long' }).format(d);
    return t + ' · ' + day;
  }

  let events = [], groups = [], shown = EV_PAGE, evSig = '', evTimer = null, evBusy = false;
  const OURS = 'our_property';
  let oursOnly = false;
  const inOurs = (e) => Array.isArray(e.zones) && e.zones.includes(OURS);
  let tab = 'home', homeHeadline = 'Hi Mom!';
  const imgCache = new Map();
  const evPath = (e, f) => '/api/frigate/notifications/' + encodeURIComponent(e.id) + '/' + f;
  const snapPath = (e) => (e.has_snapshot ? evPath(e, 'snapshot.jpg?bbox=0&timestamp=0&quality=80') : evPath(e, 'thumbnail.jpg'));

  async function blobUrl(path) {
    if (imgCache.has(path)) return imgCache.get(path);
    const p = (async () => URL.createObjectURL(await (await get(path)).blob()))();
    imgCache.set(path, p);
    try { return await p; } catch (err) { imgCache.delete(path); throw err; }
  }

  function buildGroups(list) {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const e = list[i], g = out[out.length - 1];
      if (g && g.camera === e.camera && g.label === e.label && g.oldest.start_time - (e.end_time || e.start_time) <= GROUP_GAP) {
        g.n++; g.oldest = e; g.ours = g.ours || inOurs(e);
      } else out.push({ camera: e.camera, label: e.label, first: e, oldest: e, idx: i, n: 1, ours: inOurs(e) });
    }
    return out;
  }

  // thumbnails load a few at a time, only when scrolled near
  const queue = []; let active = 0;
  function pump() {
    while (active < 4 && queue.length) {
      const job = queue.shift(); active++;
      job().finally(() => { active--; pump(); });
    }
  }
  const io = 'IntersectionObserver' in window ? new IntersectionObserver((ents) => {
    ents.forEach((en) => { if (en.isIntersecting) { io.unobserve(en.target); en.target._load(); } });
  }, { rootMargin: '300px' }) : null;

  function placeHit(pic, img, e) {
    const b = e.data && e.data.box;
    const hit = pic.querySelector('.hit');
    if (!hit || !e.has_snapshot || !Array.isArray(b) || b.length < 4 || !img.naturalWidth) return;
    const W = pic.clientWidth, H = pic.clientHeight; if (!W || !H) return;
    const s = Math.max(W / img.naturalWidth, H / img.naturalHeight);
    const dw = img.naturalWidth * s, dh = img.naturalHeight * s, ox = (W - dw) / 2, oy = (H - dh) / 2;
    const pad = 0.012;
    const x = Math.max(0, b[0] - pad), y = Math.max(0, b[1] - pad);
    hit.style.left = ((ox + x * dw) / W * 100) + '%';
    hit.style.top = ((oy + y * dh) / H * 100) + '%';
    hit.style.width = (Math.min(1 - x, b[2] + pad * 2) * dw / W * 100) + '%';
    hit.style.height = (Math.min(1 - y, b[3] + pad * 2) * dh / H * 100) + '%';
    hit.hidden = false;
  }

  function tile(g) {
    const e = g.first, [ico, name] = whatOf(e);
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'ev' + (g.ours ? ' ours' : '');
    const pic = document.createElement('div'); pic.className = 'pic';
    const ph = document.createElement('div'); ph.className = 'ph'; ph.textContent = ico;
    const img = document.createElement('img'); img.alt = '';
    const hit = document.createElement('div'); hit.className = 'hit'; hit.hidden = true;
    pic.append(ph, img, hit);
    if (g.n > 1) { const c = document.createElement('span'); c.className = 'cnt'; c.textContent = '×' + g.n; pic.append(c); }
    if (e.has_clip) { const p = document.createElement('span'); p.className = 'play'; p.textContent = '▶'; pic.append(p); }
    if (g.ours) { const o = document.createElement('span'); o.className = 'ours-badge'; o.textContent = '🏡 Our property'; pic.append(o); }
    const meta = document.createElement('div'); meta.className = 'meta';
    const w = document.createElement('div'); w.className = 'what'; w.textContent = ico + ' ' + name + ' · ' + cap(g.camera);
    const t = document.createElement('div'); t.className = 'when'; t.textContent = whenOf(e.start_time);
    meta.append(w, t);
    b.append(pic, meta);
    b.addEventListener('click', () => openViewer(g.idx));
    b._load = () => queue.push(async () => {
      try {
        img.onload = () => { img.classList.add('in'); ph.hidden = true; placeHit(pic, img, e); };
        img.src = await blobUrl(snapPath(e));
      } catch (err) { if (err && err.auth) needSignIn(); }
    }) && pump();
    if (io) io.observe(b); else b._load();
    return b;
  }

  function evSay(text, err, icon) {
    const m = $('evMsg');
    m.className = 'ev-msg' + (err ? ' err' : '');
    m.textContent = '';
    if (icon) { const i = document.createElement('span'); i.className = 'big-ico'; i.textContent = icon; m.append(i); }
    if (text) m.append(document.createTextNode(text));
  }

  function renderEvents(force) {
    const list = oursOnly ? groups.filter((g) => g.ours) : groups;
    const sig = groups.length + ':' + (events[0] ? events[0].id : '') + ':' + shown + ':' + (oursOnly ? 1 : 0) + ':' + list.length;
    if (!force && sig === evSig) return;
    evSig = sig;
    const grid = $('evGrid');
    grid.textContent = '';
    if (!list.length) { evSay(oursOnly && groups.length ? 'Nothing at our property 🏡' : 'All quiet!', false, '😴'); $('evMore').hidden = true; return; }
    evSay('');
    list.slice(0, shown).forEach((g) => grid.append(tile(g)));
    $('evMore').hidden = list.length <= shown;
  }

  const seenAt = () => Number(localStorage.getItem(SEEN)) || 0;
  function markSeen() {
    if (events[0]) localStorage.setItem(SEEN, String(events[0].start_time));
    updateBadge();
  }
  function updateBadge() {
    const s = seenAt();
    const n = tab === 'events' ? 0 : groups.filter((g) => g.first.start_time > s).length;
    const el = $('evBadge');
    el.hidden = !n; el.textContent = n > 99 ? '99+' : String(n);
  }

  async function loadEvents(quiet) {
    if (!permitted || evBusy) return;
    evBusy = true;
    if (!quiet && !events.length) evSay('Looking… 👀');
    try {
      const after = Math.floor(Date.now() / 1000) - EV_DAYS * 86400;
      let r = await wsCall({ type: 'frigate/events/get', instance_id: FRIGATE, after, limit: 400 });
      if (typeof r === 'string') r = JSON.parse(r);
      events = (Array.isArray(r) ? r : []).filter((e) => e && e.id && e.start_time)
        .sort((a, b) => b.start_time - a.start_time);
      groups = buildGroups(events);
      if (tab === 'events') { renderEvents(false); markSeen(); } else updateBadge();
    } catch (e) {
      if (e && e.auth) needSignIn();
      else if (tab === 'events' && !events.length) {
        evSay(/not_found|frigate/i.test(e && e.message) ? 'Events are not ready yet 🛠️' : "Can't reach home 😕  Is Tailscale on?", true);
      }
    } finally { evBusy = false; }
  }

  function setTab(name) {
    tab = name;
    if (name === 'events') {
      homeHeadline = $('headline').textContent;
      stopAll();
      players.forEach((p) => { p.video.hidden = true; setLiveButton(p, false); if (p.snapUrl) { p.img.src = p.snapUrl; p.img.hidden = false; } });
    } else closeViewer();
    app.dataset.tab = name;
    $('tabHome').classList.toggle('on', name === 'home');
    $('tabEvents').classList.toggle('on', name === 'events');
    document.querySelector('.mascot').textContent = name === 'events' ? '👀' : '🏠';
    if (name === 'events') {
      $('headline').textContent = 'Look what happened!';
      $('events').hidden = false;
      renderEvents(true);
      if (groups.length) markSeen();
      loadEvents(false);
      clearInterval(evTimer);
      evTimer = setInterval(() => { if (!document.hidden && $('viewer').hidden) loadEvents(true); }, 60000);
    } else {
      clearInterval(evTimer); evTimer = null;
      $('headline').textContent = homeHeadline;
      updateBadge();
    }
    window.scrollTo(0, 0);
  }

  function startTabs() {
    app.classList.add('has-tabs');
    $('tabs').hidden = false;
    setTab('home');
    loadEvents(true);
  }
  function stopTabs() {
    clearInterval(evTimer); evTimer = null;
    app.classList.remove('has-tabs'); app.dataset.tab = 'home'; tab = 'home';
    $('tabs').hidden = true; $('events').hidden = true;
    $('tabHome').classList.add('on'); $('tabEvents').classList.remove('on');
    document.querySelector('.mascot').textContent = '🏠';
    closeViewer();
    events = []; groups = []; evSig = ''; shown = EV_PAGE;
    imgCache.forEach((p) => p.then((u) => URL.revokeObjectURL(u), () => {})); imgCache.clear();
  }

  // ---------- viewer ----------
  let vIdx = -1, vTok = 0, vClip = null;
  function dropClip() {
    const v = $('vVid');
    try { v.pause(); } catch {}
    v.removeAttribute('src'); try { v.load(); } catch {}
    if (vClip) { URL.revokeObjectURL(vClip); vClip = null; }
    v.hidden = true;
  }
  function closeViewer() {
    vTok++; vIdx = -1;
    dropClip();
    const el = $('viewer'); if (el) el.hidden = true;
    if ($('vBusy')) $('vBusy').hidden = true;
  }
  async function openViewer(i) {
    if (i < 0 || i >= events.length) return;
    const e = events[i], tk = ++vTok; vIdx = i;
    const [ico, name] = whatOf(e);
    $('vWhat').textContent = ico + ' ' + name + ' · ' + cap(e.camera);
    $('vWhen').textContent = whenOf(e.start_time);
    $('vPrev').disabled = i >= events.length - 1;
    $('vNext').disabled = i <= 0;
    $('viewer').hidden = false;
    dropClip();
    const img = $('vImg'); img.hidden = true; img.removeAttribute('src');
    $('vBusy').hidden = false;
    try {
      img.src = await blobUrl(e.has_snapshot ? evPath(e, 'snapshot.jpg?bbox=0&timestamp=0&quality=90') : evPath(e, 'thumbnail.jpg'));
      if (tk !== vTok) return;
      img.hidden = false;
      if (!e.has_clip) { $('vBusy').hidden = true; return; }
      const blob = await (await get(evPath(e, 'clip.mp4'))).blob();
      if (tk !== vTok) return;
      vClip = URL.createObjectURL(blob);
      const v = $('vVid');
      v.src = vClip; v.hidden = false; img.hidden = true;
      v.play().catch(() => {});
    } catch (err) {
      if (tk === vTok && err && err.auth) { closeViewer(); needSignIn(); return; }
    } finally { if (tk === vTok) $('vBusy').hidden = true; }
  }

  function bindEvents() {
    $('tabHome').addEventListener('click', () => setTab('home'));
    $('tabEvents').addEventListener('click', () => setTab('events'));
    $('evMore').addEventListener('click', () => { shown += EV_PAGE; renderEvents(true); });
    document.querySelectorAll('#evFilter .chip').forEach((c) => c.addEventListener('click', () => {
      oursOnly = c.dataset.f === 'ours'; shown = EV_PAGE;
      document.querySelectorAll('#evFilter .chip').forEach((x) => x.classList.toggle('on', x === c));
      renderEvents(true);
    }));
    $('vClose').addEventListener('click', closeViewer);
    $('vPrev').addEventListener('click', () => openViewer(vIdx + 1));
    $('vNext').addEventListener('click', () => openViewer(vIdx - 1));
    document.addEventListener('keydown', (k) => {
      if ($('viewer').hidden) return;
      if (k.key === 'Escape') closeViewer();
      else if (k.key === 'ArrowLeft') openViewer(vIdx + 1);
      else if (k.key === 'ArrowRight') openViewer(vIdx - 1);
    });
    let x0 = null;
    const st = document.querySelector('.vstage');
    st.addEventListener('touchstart', (t) => { x0 = t.touches[0].clientX; }, { passive: true });
    st.addEventListener('touchend', (t) => {
      if (x0 === null) return;
      const dx = t.changedTouches[0].clientX - x0; x0 = null;
      if (Math.abs(dx) > 70) openViewer(vIdx + (dx > 0 ? 1 : -1));
    }, { passive: true });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && tab === 'events') loadEvents(true); });
  }

  // ---------- go ----------
  mountCams();
  $('checkBtn').addEventListener('click', check);
  $('signinBtn').addEventListener('click', signIn);
  $('deniedBtn').addEventListener('click', switchLogin);
  $('setupBtn').addEventListener('click', switchLogin);
  bindEvents();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      players.forEach((p) => {
        if (p.btn.dataset.playing) {
          stopPlayer(p); p.video.hidden = true; setLiveButton(p, false);
          if (p.snapUrl) { p.img.src = p.snapUrl; p.img.hidden = false; }
        }
      });
    }
  });

  // Pick up new versions: HA serves /local/ files with a long cache, so ask for a fresh index.html once.
  (async () => {
    try {
      const mine = (document.querySelector('meta[name="app-version"]') || {}).content;
      const r = await fetch('index.html?_=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) return;
      const m = (await r.text()).match(/<meta name="app-version" content="([^"]+)"/);
      if (m && m[1] !== mine && sessionStorage.getItem('homecheck.reloaded') !== m[1]) {
        sessionStorage.setItem('homecheck.reloaded', m[1]);
        location.reload();
      }
    } catch {}
  })();

  (async () => {
    try { await handleRedirect(); } catch { needSignIn(); say('Sign-in did not work. Try again.', true); return; }
    if (!loadAuth()) { needSignIn(); return; }
    try {
      if (await gate()) {
        $('home').hidden = false;
        $('headline').textContent = 'Hi Mom!';
        startTabs();
      }
    } catch (e) {
      if (e.auth) needSignIn();
      else { needSignIn(); say("Can't reach home 😕  Is Tailscale on?", true); }
    }
  })();

  // ---------- history sheet (tap a status card) ----------
  const HIST_DAYS = 7;
  const HIST = {
    alarm:  { title: 'Alarm', icon: '🛡️', entity: () => DEFAULTS.alarm, kind: 'alarm' },
    garage: { title: 'Garage', icon: '🚗', entity: () => DEFAULTS.garage, kind: 'cover' },
    back:   { title: 'Back door', icon: '🚪', entity: () => DEFAULTS.backDoor, kind: 'lock', events: 'sensor.kitchen_back_door_last_lock_event' },
    glock:  { title: 'Garage door lock', icon: '🚪', entity: () => DEFAULTS.garageLock, kind: 'lock', events: 'sensor.garage_garage_door_last_lock_event' },
  };
  const H_SKIP = new Set(['unavailable', 'unknown', 'arming', 'pending', 'disarming', 'locking', 'unlocking', 'opening', 'closing', 'none', '']);
  const H_ALARM = {
    disarmed: ['🔓', 'Off'], armed_away: ['🛡️', 'On · Away'], armed_home: ['🛡️', 'On · Stay'],
    armed_night: ['🌙', 'On · Night'], armed_vacation: ['🛡️', 'On · Away'], armed_custom_bypass: ['🛡️', 'On'],
    triggered: ['🚨', 'ALARM!'],
  };
  const H_COVER = { open: ['🚪', 'Opened'], closed: ['🚗', 'Closed'] };
  const H_LOCK = { locked: ['🔒', 'Locked'], unlocked: ['🔓', 'Unlocked'], jammed: ['⚠️', 'Jammed'] };
  const hTime = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Vancouver', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const hMs = (w) => (typeof w === 'number' ? w * 1000 : Date.parse(w));

  function hMethod(ev, text) {
    const e = ((ev || '') + ' ' + (text || '')).toLowerCase();
    if (e.includes('fingerprint')) return 'Fingerprint';
    if (e.includes('keypad')) return 'Keypad';
    if (e.includes('mobile') || e.includes('remote') || e.includes(' app')) return 'App';
    if (e.includes('manual') || e.includes('turn piece') || e.includes('thumb')) return 'Manual';
    if (e.includes('auto')) return 'Auto-lock';
    return '';
  }
  function hUserFromText(text) {
    const m = /^(?:un)?locked by (.+?)(?: via |$)/i.exec(text || '');
    return m ? m[1].replace(/\s+/g, ' ').replace(/\s*\bapikwik\b/i, '').trim() : '';
  }

  function buildHistory(cfg, rows, people) {
    const ent = cfg.entity();
    const all = rows.map((r) => ({ ...r, ms: hMs(r.when) })).sort((a, b) => a.ms - b.ms);
    const main = all.filter((r) => r.entity_id === ent);
    const evs = cfg.events ? all.filter((r) => r.entity_id === cfg.events) : [];
    const out = [];
    let last = null, pendingUser = null, pendingAt = 0, gap = false;
    for (const r of main) {
      const st = String(r.state ?? '').toLowerCase();
      if (st === 'unavailable' || st === 'unknown') { gap = true; continue; }
      if (H_SKIP.has(st)) {
        if (r.context_user_id) { pendingUser = r.context_user_id; pendingAt = r.ms; }
        continue;
      }
      if (st === last) { gap = false; pendingUser = null; continue; } // restart re-record / repeat
      last = st; gap = false;
      let who = '';
      if (cfg.kind === 'alarm') {
        let uid = r.context_user_id;
        if (!uid && pendingUser && r.ms - pendingAt < 5 * 60 * 1000) uid = pendingUser;
        if (uid && people[uid]) who = 'By ' + people[uid];
      } else if (cfg.kind === 'cover') {
        if (r.context_user_id && people[r.context_user_id]) who = 'By ' + people[r.context_user_id];
        else if (r.context_name) who = 'Via ' + r.context_name;
      } else if (cfg.kind === 'lock') {
        const ev = evs.find((e) => Math.abs(e.ms - r.ms) <= 15000 && String(e.state || '').toLowerCase().startsWith(st === 'locked' ? 'locked' : st === 'unlocked' ? 'unlocked' : 'jam'));
        const txt = ev ? String(ev.state || '') : '';
        const method = hMethod(ev && ev.attributes && ev.attributes.event_type, txt);
        const user = hUserFromText(txt) || (r.context_user_id && people[r.context_user_id]) || '';
        who = [method, user].filter(Boolean).join(' · ');
      }
      pendingUser = null;
      const map = cfg.kind === 'alarm' ? H_ALARM : cfg.kind === 'cover' ? H_COVER : H_LOCK;
      const [ico, label] = map[st] || ['❓', st];
      out.push({ ms: r.ms, ico, label, who, cls: st });
    }
    return out.reverse();
  }

  let hsToken = 0, hsOpener = null;
  function hsRender(items) {
    const list = $('hsList');
    list.textContent = '';
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'hrow' + (it.cls === 'triggered' || it.cls === 'jammed' || it.cls === 'unlocked' || it.cls === 'open' ? ' hot' : '');
      const ico = document.createElement('span'); ico.className = 'hri'; ico.textContent = it.ico; ico.setAttribute('aria-hidden', 'true');
      const mid = document.createElement('div'); mid.className = 'hrm';
      const lab = document.createElement('div'); lab.className = 'hrl'; lab.textContent = it.label;
      const when = document.createElement('div'); when.className = 'hrw'; when.textContent = hTime(it.ms);
      mid.append(lab, when);
      row.append(ico, mid);
      if (it.who) { const w = document.createElement('div'); w.className = 'hrwho'; w.textContent = it.who; row.append(w); }
      list.append(row);
    }
  }
  function hsMessage(text) { const list = $('hsList'); list.textContent = ''; const p = document.createElement('p'); p.className = 'hmsg'; p.textContent = text; list.append(p); }

  async function openHistory(key, opener) {
    const cfg = HIST[key];
    const tok = ++hsToken;
    hsOpener = opener || null;
    $('hsIco').textContent = cfg.icon;
    $('hsTitle').textContent = cfg.title;
    $('hsNote').hidden = true;
    hsMessage('Loading…');
    $('histSheet').hidden = false;
    $('hsPanel').style.transform = '';
    document.body.classList.add('hs-open');
    try {
      const ids = [cfg.entity(), ...(cfg.events ? [cfg.events] : [])];
      const start = new Date(Date.now() - HIST_DAYS * 86400 * 1000).toISOString();
      const [rows, states] = await Promise.all([
        wsCall({ type: 'logbook/get_events', start_time: start, end_time: new Date(Date.now() + 60000).toISOString(), entity_ids: ids }),
        get('/api/states').then((r) => r.json()).catch(() => []),
      ]);
      if (tok !== hsToken) return;
      const people = {};
      for (const s of states) if (s.entity_id.startsWith('person.') && s.attributes && s.attributes.user_id) people[s.attributes.user_id] = s.attributes.friendly_name || s.entity_id.slice(7);
      const items = buildHistory(cfg, Array.isArray(rows) ? rows : [], people);
      if (!items.length) hsMessage('Nothing in the last 7 days');
      else hsRender(items);
      $('hsNote').textContent = 'Last 7 days';
      $('hsNote').hidden = false;
    } catch (e) {
      if (tok !== hsToken) return;
      if (e.auth) { closeHistory(); needSignIn(); return; }
      hsMessage("Can't load history 😕");
    }
  }
  function closeHistory() {
    if ($('histSheet').hidden) return;
    hsToken++;
    $('histSheet').hidden = true;
    document.body.classList.remove('hs-open');
    if (hsOpener && hsOpener.focus) hsOpener.focus({ preventScroll: true });
  }

  for (const [id, key] of [['alarmCard', 'alarm'], ['garageCard', 'garage'], ['backCard', 'back'], ['glockCard', 'glock']]) {
    const el = $(id);
    el.addEventListener('click', () => openHistory(key, el));
    el.addEventListener('keydown', (k) => { if (k.key === 'Enter' || k.key === ' ') { k.preventDefault(); openHistory(key, el); } });
  }
  $('hsClose').addEventListener('click', closeHistory);
  $('histSheet').addEventListener('click', (e) => { if (e.target === $('histSheet')) closeHistory(); });
  document.addEventListener('keydown', (k) => { if (k.key === 'Escape') closeHistory(); });
  (() => {
    const panel = $('hsPanel');
    let y0 = null, dy = 0;
    panel.addEventListener('touchstart', (t) => {
      const list = $('hsList');
      // swipe down closes, unless the list is scrolled down
      y0 = (list.contains(t.target) && list.scrollTop > 0) ? null : t.touches[0].clientY;
      dy = 0;
    }, { passive: true });
    panel.addEventListener('touchmove', (t) => {
      if (y0 === null) return;
      dy = t.touches[0].clientY - y0;
      if (dy > 0) panel.style.transform = 'translateY(' + dy + 'px)';
    }, { passive: true });
    panel.addEventListener('touchend', () => {
      if (y0 !== null && dy > 80) closeHistory();
      panel.style.transform = '';
      y0 = null;
    });
  })();

  // For the local timing test only. Not used by the app UI.
  window.__homecheck = { cameras, players, startWebRtc, startHls, startVideo, stopPlayer, stopAll };
})();
