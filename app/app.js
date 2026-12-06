/* Home Check: read-only. GETs plus websocket current_user, camera/capabilities,
   camera/webrtc/offer+candidate, and camera/stream (HLS fallback). No controls. */
(() => {
  const DEFAULTS = {
    alarm: 'alarm_control_panel.alarm_partition_1',
    garage: 'cover.smart_garage_door_25040808827948610701c4e7ae15825d_garage',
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
      const [alarm, garage] = await Promise.all([state(DEFAULTS.alarm), state(DEFAULTS.garage)]);
      show(alarm, garage);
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

  // ---------- go ----------
  mountCams();
  $('checkBtn').addEventListener('click', check);
  $('signinBtn').addEventListener('click', signIn);
  $('deniedBtn').addEventListener('click', switchLogin);
  $('setupBtn').addEventListener('click', switchLogin);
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

  // For the local timing test only. Not used by the app UI.
  window.__homecheck = { cameras, players, startWebRtc, startHls, startVideo, stopPlayer, stopAll };
})();
