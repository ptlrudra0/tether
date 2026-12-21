/* tether — one clock, many speakers.
   Static page. Rooms over WebRTC (Trystero, public relays, no account).
   Playback: YouTube IFrame player. No backend, no API keys. */

const APP_ID = 'ptlrudra0.github.io/tether';
const HEARTBEAT = 1000;   // ms between host position broadcasts
const TICK = 400;         // ms between guest corrections
const DEADBAND = 0.45;    // s of drift tolerated once aligned (big slips only)
const ALIGN_BAND = 0.07;  // s tolerated while first lining up
const SEEK_HOLD = 2000;   // ms to wait after a seek before judging drift again
const HOST_TIMEOUT = 5000; // ms without a host message before a guest may take over

const $ = (s) => document.querySelector(s);
const ui = {
  landing: $('#landing'), room: $('#room'),
  createBtn: $('#createBtn'), joinBtn: $('#joinBtn'), joinInput: $('#joinInput'),
  landingNote: $('#landingNote'),
  roomChip: $('#roomChip'), roomCode: $('#roomCode'),
  stage: $('.stage'), stageEmpty: $('#stageEmpty'), gate: $('#gate'),
  nowTitle: $('#nowTitle'), roleTag: $('#roleTag'), syncStat: $('#syncStat'),
  playBtn: $('#playBtn'), seek: $('#seek'), tNow: $('#tNow'), tEnd: $('#tEnd'),
  linkInput: $('#linkInput'), addBtn: $('#addBtn'), queue: $('#queue'), addRow: $('#addRow'),
  findRow: $('#findRow'), searchInput: $('#searchInput'), searchBtn: $('#searchBtn'), results: $('#results'),
  devCount: $('#devCount'), devices: $('#devices'),
  offsetBox: $('#offsetBox'), offset: $('#offset'), offsetVal: $('#offsetVal'),
  tickBtn: $('#tickBtn'), hostOffsetNote: $('#hostOffsetNote'),
  copyBtn: $('#copyBtn'), leaveBtn: $('#leaveBtn'), toast: $('#toast')
};

const state = {
  role: null,          // 'host' | 'guest'
  code: null,
  room: null,
  selfPeer: null,
  videoId: null,
  title: '',
  playing: false,
  wantPlay: false,
  queue: [],
  anchor: null,        // {pos, at(performance.now), playing}
  hostPeer: null,
  lastSync: 0,
  peers: new Map(),    // peerId -> {label, latency}
  offsetMs: Number(localStorage.getItem('tether.offset') || 0),
  tick: false,
  clicks: 0,
  forceUntil: 0,
  forceTries: 0,
  seeks: 0,
  seekBias: 0,      // how early this player lands a seek, learned per device
  clickBoundary: -1,
  drift: null,
  dragging: false,
  lastSeekAt: 0,
  gateTimer: null,
  waitTimer: null,
  searching: false,
  loadWatch: null
};

const ch = {};  // action channels

/* ── helpers ─────────────────────────────────────────────── */

function deviceLabel() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Device';
}

function parseVideoId(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch { return null; }
  if (u.hostname === 'youtu.be') {
    const id = u.pathname.slice(1, 12);
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  }
  const v = u.searchParams.get('v');
  if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
  const m = u.pathname.match(/\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

function isPlaylistLink(raw) {
  const str = String(raw || '');
  if (/(?:music\.)?youtube\.com\/playlist\?/i.test(str)) return true;
  return /[?&]list=/.test(str) && !/[?&]v=/.test(str);
}

function fmtTime(s) {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return m + ':' + String(sec).padStart(2, '0');
}

let toastTimer = null;
function toast(msg) {
  ui.toast.textContent = msg;
  ui.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { ui.toast.hidden = true; }, 2600);
}

function setFill(input) {
  const min = Number(input.min || 0), max = Number(input.max || 1000);
  const pct = ((Number(input.value) - min) / (max - min)) * 100;
  input.style.setProperty('--fill', pct + '%');
}

function randomCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = new Uint32Array(6);
  crypto.getRandomValues(buf);
  return [...buf].map((n) => A[n % A.length]).join('');
}

/* ── YouTube player ──────────────────────────────────────── */

let player = null, playerReady = false, playerMade = false, apiPromise = null;

function ytAPI() {
  if (apiPromise) return apiPromise;
  apiPromise = new Promise((resolve) => {
    if (window.YT && window.YT.Player) return resolve(window.YT);
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => resolve(null);
    document.head.appendChild(s);
  });
  return apiPromise;
}

async function mountPlayer(videoId, startAt, autoplay) {
  const YT = await ytAPI();
  if (!YT) { toast('YouTube player could not load'); return; }
  const start = Math.max(0, Math.floor(startAt || 0));

  // Swap tracks by rebuilding the player: loading a new video into a live
  // player leaves it unstarted, and one second of rebuild beats a dead player.
  if (player && player.destroy) { try { player.destroy(); } catch {} }
  player = null;
  playerReady = false;
  const old = document.getElementById('ytMount');
  if (old) old.remove();
  const mount = document.createElement('div');
  mount.id = 'ytMount';
  ui.stage.insertBefore(mount, ui.stage.firstChild);

  ui.stageEmpty.hidden = true;
  player = new YT.Player(mount, {
    videoId,
    playerVars: {
      playsinline: 1, controls: 0, disablekb: 1, rel: 0,
      modestbranding: 1, iv_load_policy: 3, fs: 0,
      autoplay: autoplay ? 1 : 0,
      origin: location.origin, start
    },
    events: {
      onReady() {
        playerReady = true;
        try { player.setVolume(100); } catch {}
        if (state.wantPlay || autoplay) safePlay();
      },
      onStateChange(e) { handlePlayerState(e.data); }
    }
  });
}

function handlePlayerState(s) {
  if (s === 1) {                       // playing
    state.playing = true;
    hideGate();
    updatePlayUI();
  } else if (s === 2 || s === 5) {     // paused / cued
    state.playing = false;
    updatePlayUI();
  } else if (s === 0) {                // ended
    state.playing = false;
    updatePlayUI();
    if (state.role === 'host') nextTrack();
  }
}

function safePlay() {
  state.playing = true;
  updatePlayUI();
  if (!playerReady) { state.wantPlay = true; return; }
  try { player.playVideo(); } catch {}
  clearTimeout(state.gateTimer);
  state.gateTimer = setTimeout(() => {
    if (!playerReady) return;
    const st = player.getPlayerState();
    if (st !== 1 && st !== 3 && state.playing) ui.gate.hidden = false;   // iOS wants a real tap
  }, 1300);
}

function hideGate() {
  ui.gate.hidden = true;
  clearTimeout(state.gateTimer);
}

/* ── transport controls ─────────────────────────────────── */

function togglePlay() {
  if (!state.videoId) { toast('Load a track first'); return; }
  if (state.role === 'guest') {
    if (performance.now() - state.lastSync > HOST_TIMEOUT) {
      becomeHost('You are the host now');
      return;
    }
    toast('The host controls playback');
    return;
  }
  if (state.playing) { player && player.pauseVideo(); state.playing = false; }
  else { state.playing = true; state.wantPlay = true; safePlay(); }
  updatePlayUI();
  broadcast();
}

function seekTo(seconds, fromHost) {
  if (!playerReady) return;
  state.lastSeekAt = performance.now();
  state.seeks = (state.seeks || 0) + 1;
  const aim = fromHost ? seconds : seconds + state.seekBias;
  player.seekTo(aim, true);
  if (fromHost && state.role === 'host') {
    state.anchor = { pos: seconds, at: performance.now(), playing: state.playing };
    broadcast();
  }
}

function updatePlayUI() {
  ui.playBtn.classList.toggle('playing', !!state.playing);
  ui.playBtn.setAttribute('aria-label', state.playing ? 'Pause' : 'Play');
}

function updateProgress() {
  if (!playerReady) return;
  const dur = player.getDuration() || 0;
  const cur = player.getCurrentTime() || 0;
  if (!state.dragging) {
    ui.seek.value = dur ? Math.round((cur / dur) * 1000) : 0;
    setFill(ui.seek);
  }
  ui.tNow.textContent = fmtTime(cur);
  ui.tEnd.textContent = fmtTime(dur);
}

/* ── sync engine ─────────────────────────────────────────── */

function oneWay() {
  const p = state.hostPeer && state.peers.get(state.hostPeer);
  const rtt = p && p.latency;
  return rtt ? Math.min(rtt / 2000, 0.35) : 0;
}

function targetPos() {
  if (!state.anchor) return 0;
  const a = state.anchor;
  const elapsed = a.playing ? (performance.now() - a.at) / 1000 : 0;
  const off = state.role === 'guest' ? state.offsetMs / 1000 : 0;
  return a.pos + elapsed + off + (state.role === 'guest' ? oneWay() : 0);
}

function correct() {
  if (state.role !== 'guest' || !playerReady || !state.anchor) return;
  if (performance.now() - state.lastSeekAt < SEEK_HOLD) return;
  const st = player.getPlayerState();
  if (st === 3 || st === -1 || st === 5) return;   // buffering / unstarted / cued
  const target = targetPos();
  const drift = target - (player.getCurrentTime() || 0);
  state.drift = drift;
  const aligning = performance.now() < state.forceUntil && (state.forceTries || 0) < 3;
  const thresh = aligning ? ALIGN_BAND : DEADBAND;
  if (Math.abs(drift) > thresh) {
    if (aligning) {
      state.forceTries = (state.forceTries || 0) + 1;
      // this player lands seeks early by roughly the drift just measured
      state.seekBias = Math.max(-0.4, Math.min(0.4, state.seekBias + drift));
    }
    seekTo(target, false);
  } else if (!aligning) {
    state.forceTries = 0;
  }
}

function broadcast() {
  if (!state.room || state.role !== 'host') return;
  const p = playerReady ? (player.getCurrentTime() || 0) : (state.anchor ? state.anchor.pos : 0);
  state.anchor = { pos: p, at: performance.now(), playing: state.playing };
  ch.sync.send({
    v: state.videoId, p, playing: state.playing,
    title: state.title, tick: state.tick, t: Date.now()
  });
}

function applySync(m, from) {
  if (state.role === 'host') return;
  state.hostPeer = from;
  state.lastSync = performance.now();
  state.anchor = { pos: m.p || 0, at: performance.now(), playing: !!m.playing };
  state.playing = !!m.playing;
  if (m.title) state.title = m.title;

  if (!m.v) { render(); return; }

  state.tick = !!m.tick;

  if (m.v !== state.videoId) {
    state.forceUntil = performance.now() + 8000;
    state.forceTries = 0;
    loadVideo(m.v, m.p || 0, m.title, !!m.playing);
    return;
  }
  if (m.playing) safePlay();
  else {
    hideGate();
    if (playerReady) player.pauseVideo();
  }
  render();
}

/* -- line-up tick ---------------------------------------------------------
   A short click on every speaker, on each even second of the room clock.
   The device offset moves the click with that device's audio, so two
   speakers are lined up when their clicks land as one. */

let actx = null;

function audioCtx() {
  try {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
  } catch { actx = null; }
  return actx;
}

function clickSound() {
  const ctx = audioCtx();
  if (!ctx) return;
  const t = ctx.currentTime;
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.type = 'square';
  o.frequency.value = 1250;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.22, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.045);
  o.connect(g).connect(ctx.destination);
  o.start(t);
  o.stop(t + 0.06);
  state.clicks++;
}

function clickLoop() {
  if (!state.tick || !state.anchor || !state.anchor.playing) return;
  const t = targetPos();
  const boundary = Math.ceil(t / 2) * 2;
  const delay = (boundary - t) * 1000;
  if (boundary !== state.clickBoundary && delay >= 0 && delay < 240) {
    state.clickBoundary = boundary;
    setTimeout(clickSound, delay);
  }
}

function toggleTick() {
  if (state.role !== 'host') { toast('The host turns the tick on'); return; }
  state.tick = !state.tick;
  state.clickBoundary = -1;
  if (state.tick) audioCtx();
  broadcast();
  render();
}

function tick() {
  if (!state.room) return;
  if (state.role === 'guest') {
    if (state.anchor && state.anchor.playing && playerReady) {
      const st = player.getPlayerState();
      if (st === 2 || st === 5) safePlay();
      correct();
    }
  }
  updateProgress();
  updateStat();
}

function updateStat() {
  if (state.role === 'host') {
    const n = state.peers.size + 1;
    ui.syncStat.textContent = n === 1 ? 'only this device · waiting for others' : n + ' devices on one clock';
    return;
  }
  if (!state.hostPeer) { ui.syncStat.textContent = 'waiting for the host'; return; }
  const lat = state.peers.get(state.hostPeer)?.latency;
  const d = state.drift == null ? '' : 'drift ' + Math.round(Math.abs(state.drift) * 1000) + ' ms';
  ui.syncStat.textContent = [d, lat ? Math.round(lat) + ' ms link' : ''].filter(Boolean).join(' · ');
}

/* ── room plumbing ───────────────────────────────────────── */

async function loadLib() {
  const urls = ['https://esm.run/trystero@0.27.0', 'https://esm.sh/trystero@0.27.0'];
  for (const u of urls) {
    try { return await import(/* @vite-ignore */ u); }
    catch (e) { console.warn('tether: import failed', u, e); }
  }
  throw new Error('peer library unavailable');
}

function channel(name) {
  const c = state.room.makeAction(name);
  if (typeof c === 'function') return { send: (d, t) => c[0](d, t), on: (cb) => c[1](cb) };
  return { send: (d, t) => c.send(d, t), on: (cb) => c.onMessage(cb) };
}

async function enterRoom(code, role) {
  ui.landingNote.textContent = 'Connecting…';
  let lib;
  try { lib = await loadLib(); }
  catch { ui.landingNote.textContent = 'Could not load the peer library. Check the connection and retry.'; return; }

  let room;
  try {
    room = lib.joinRoom({ appId: APP_ID, password: code.toLowerCase() }, 'tether:' + code);
  } catch (e) {
    ui.landingNote.textContent = 'Could not open the room. Retry in a moment.';
    return;
  }

  state.room = room;
  state.code = code;
  state.role = role;

  if (room.ready) { try { await room.ready; } catch {} }
  const self = room.getSelf ? await room.getSelf() : { peerId: lib.selfId };
  state.selfPeer = self && self.peerId ? self.peerId : lib.selfId;

  ch.sync = channel('sync');
  ch.hi = channel('hi');
  ch.queue = channel('queue');

  ch.sync.on((m, ctx) => applySync(m, ctx && ctx.peerId));
  ch.hi.on((m, ctx) => {
    if (!ctx || !ctx.peerId) return;
    const p = state.peers.get(ctx.peerId) || {};
    state.peers.set(ctx.peerId, { ...p, label: m && m.label });
    pingPeer(ctx.peerId);
    render();
  });
  ch.queue.on((m) => { if (Array.isArray(m)) { state.queue = m; render(); } });

  room.onPeerJoin((ctx) => {
    clearTimeout(state.waitTimer);
    state.peers.set(ctx.peerId, state.peers.get(ctx.peerId) || {});
    ch.hi.send({ label: deviceLabel(), role: state.role });
    if (state.role === 'host') {
      const p = playerReady ? player.getCurrentTime() : 0;
      ch.sync.send({ v: state.videoId, p, playing: state.playing, title: state.title, t: Date.now() }, ctx.peerId);
      ch.queue.send(state.queue, ctx.peerId);
    }
    pingPeer(ctx.peerId);
    render();
  });

  room.onPeerLeave((ctx) => {
    state.peers.delete(ctx.peerId);
    if (ctx.peerId === state.hostPeer) state.hostPeer = null;
    render();
  });

  if (room.onError) room.onError((e) => toast(e && e.code === 'room-full' ? 'Room is full' : 'Connection trouble'));

  showRoom();
  ch.hi.send({ label: deviceLabel(), role });
  if (role === 'guest') {
    state.lastSync = performance.now();
    ui.syncStat.textContent = 'joining…';
  }
  render();

  // peer-to-peer can be blocked by a network; say so instead of sitting silent
  clearTimeout(state.waitTimer);
  state.waitTimer = setTimeout(() => {
    if (state.room && state.peers.size === 0) {
      toast('No other device yet. Check both are online and on the same WiFi.');
    }
  }, 15000);
}

async function leaveRoom() {
  try { if (state.room) await state.room.leave(); } catch {}
  state.room = null;
  state.role = null;
  state.code = null;
  state.peers.clear();
  state.hostPeer = null;
  state.anchor = null;
  state.drift = null;
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  showLanding();
}

function becomeHost(msg) {
  state.role = 'host';
  state.hostPeer = null;
  state.lastSync = performance.now();
  ch.hi.send({ label: deviceLabel(), role: 'host' });
  if (msg) toast(msg);
  render();
  broadcast();
}

function pingPeer(peerId) {
  if (!state.room || !state.room.ping) return;
  state.room.ping(peerId).then((rtt) => {
    const p = state.peers.get(peerId) || {};
    p.latency = rtt;
    state.peers.set(peerId, p);
    render();
  }).catch(() => {});
}

/* ── search ──────────────────────────────────────────────────
   No API key: search runs against Piped, an open YouTube front end
   that answers with plain JSON and allows any origin. Instances come
   and go, so the list is tried in order. */

const PIPED = [
  'https://pipedapi.ducks.party',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de'
];

function pipedFetch(base, q) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 7000);
  const url = base + '/search?q=' + encodeURIComponent(q) + '&filter=music_songs';
  return fetch(url, { signal: ctl.signal })
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('http ' + r.status))))
    .finally(() => clearTimeout(timer));
}

function mapResults(json) {
  const items = (json && json.items) || [];
  return items
    .filter((it) => it && it.url && /^\/watch\?v=/.test(it.url) && it.type === 'stream')
    .map((it) => ({
      id: it.url.slice(9, 20),
      title: it.title || it.url,
      by: it.uploaderName || '',
      dur: it.duration || 0
    }))
    .filter((it) => /^[A-Za-z0-9_-]{11}$/.test(it.id))
    .slice(0, 8);
}

async function searchMusic(q) {
  for (const base of PIPED) {
    try {
      const list = mapResults(await pipedFetch(base, q));
      if (list.length) return list;
    } catch (e) { /* try the next instance */ }
  }
  return null;
}

function renderResults(list, message) {
  ui.results.hidden = false;
  ui.results.innerHTML = '';
  if (message) {
    const li = document.createElement('li');
    li.className = 'msg';
    li.textContent = message;
    ui.results.append(li);
    return;
  }
  list.forEach((r) => {
    const li = document.createElement('li');
    const img = document.createElement('img');
    img.src = 'https://i.ytimg.com/vi/' + r.id + '/mqdefault.jpg';
    img.alt = '';
    img.loading = 'lazy';
    const box = document.createElement('div');
    box.className = 'rt';
    const t = document.createElement('div');
    t.className = 'rt-title';
    t.textContent = r.title;
    const sub = document.createElement('div');
    sub.className = 'rt-sub';
    sub.textContent = r.by;
    box.append(t, sub);
    const d = document.createElement('span');
    d.className = 'dur';
    d.textContent = r.dur ? fmtTime(r.dur) : '';
    li.append(img, box, d);
    li.onclick = () => { clearResults(); playTrack(r.id, r.title); };
    ui.results.append(li);
  });
}

function clearResults() {
  ui.results.hidden = true;
  ui.results.innerHTML = '';
}

async function runSearch() {
  const q = ui.searchInput.value.trim();
  if (!q) { clearResults(); return; }
  if (state.role !== 'host') { toast('Only the host picks the music'); return; }
  if (state.searching) return;
  state.searching = true;
  ui.searchBtn.textContent = 'Searching';
  renderResults([], 'Searching…');
  const list = await searchMusic(q);
  state.searching = false;
  ui.searchBtn.textContent = 'Search';
  if (!list) { renderResults([], 'Search is offline right now. Paste a link below instead.'); return; }
  if (!list.length) { renderResults([], 'Nothing found for that.'); return; }
  renderResults(list);
}

function playTrack(id, title) {
  const existing = state.queue.findIndex((q) => q.id === id);
  if (existing >= 0) { playIndex(existing); return; }
  state.queue.unshift({ id, title });
  if (state.role === 'host') ch.queue.send(state.queue);
  playIndex(0);
}

/* ── tracks + queue ──────────────────────────────────────── */

const titles = new Map();

async function titleFor(id) {
  if (titles.has(id)) return titles.get(id);
  try {
    const r = await fetch('https://www.youtube.com/oembed?format=json&url=' +
      encodeURIComponent('https://www.youtube.com/watch?v=' + id));
    if (r.ok) {
      const j = await r.json();
      if (j.title) { titles.set(id, j.title); return j.title; }
    }
  } catch {}
  return id;
}

async function loadVideo(id, startAt, title, autoplay) {
  state.videoId = id;
  state.clickBoundary = -1;
  state.title = title || titles.get(id) || id;
  state.wantPlay = !!autoplay;
  ui.nowTitle.textContent = state.title;
  ui.stageEmpty.hidden = true;
  await mountPlayer(id, startAt, !!autoplay);
  if (autoplay) safePlay();

  // some videos refuse to play in an embed at all; say so instead of sitting at 0:00
  clearTimeout(state.loadWatch);
  state.loadWatch = setTimeout(() => {
    if (!playerReady || !state.videoId) return;
    const st = player.getPlayerState();
    if (st === -1 || st === 5) toast('That one cannot play here. Try another.');
  }, 8000);
  render();
  if (!title) titleFor(id).then((t) => {
    if (state.videoId === id) { state.title = t; render(); if (state.role === 'host') broadcast(); }
  });
}

async function addLink() {
  const raw = ui.linkInput.value;
  const id = parseVideoId(raw);
  if (!id && isPlaylistLink(raw)) { toast('That is a playlist. Paste one track from it.'); return; }
  if (!id) { toast('That is not a YouTube or YT Music link'); return; }
  ui.linkInput.value = '';
  const title = await titleFor(id);
  if (state.role !== 'host') { toast('Only the host picks the music'); return; }
  playTrack(id, title);
}

function playIndex(i) {
  const item = state.queue[i];
  if (!item) return;
  state.queue = [item, ...state.queue.filter((q) => q.id !== item.id)];
  if (state.role === 'host') ch.queue.send(state.queue);
  loadVideo(item.id, 0, item.title, true);
  if (state.role === 'host') setTimeout(broadcast, 60);
  render();
}

function nextTrack() {
  if (!state.queue.length) return;
  const i = state.queue.findIndex((q) => q.id === state.videoId);
  const next = state.queue[i + 1];
  if (next) playIndex(state.queue.indexOf(next));
}

/* ── rendering ───────────────────────────────────────────── */

function showLanding() {
  ui.landing.hidden = false;
  ui.room.hidden = true;
  ui.roomChip.hidden = true;
  ui.landingNote.textContent = '';
}

function showRoom() {
  ui.landing.hidden = true;
  ui.room.hidden = false;
  ui.roomChip.hidden = false;
  ui.roomCode.textContent = state.code;
}

function render() {
  ui.roleTag.textContent = state.role === 'host' ? 'host' : 'listening';
  ui.nowTitle.textContent = state.title || 'Nothing loaded';
  updatePlayUI();
  updateStat();

  const isHost = state.role === 'host';

  // queue
  ui.queue.innerHTML = '';
  state.queue.forEach((item, i) => {
    const li = document.createElement('li');
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = String(i + 1).padStart(2, '0');
    const t = document.createElement('span');
    t.className = 't' + (item.id === state.videoId ? ' playing' : '');
    t.textContent = item.title || item.id;
    li.append(n, t);
    if (isHost) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'play-row';
      b.textContent = item.id === state.videoId ? 'now' : 'play';
      b.onclick = () => playIndex(i);
      li.append(b);
    } else {
      const s = document.createElement('span');
      s.className = 'lock';
      s.textContent = item.id === state.videoId ? 'now' : '';
      li.append(s);
    }
    ui.queue.append(li);
  });

  // devices
  ui.devices.innerHTML = '';
  const rows = [{ label: deviceLabel(), you: true, latency: 0 }];
  state.peers.forEach((p) => rows.push({ label: p.label || 'Device', latency: p.latency }));
  ui.devCount.textContent = rows.length;
  rows.forEach((r) => {
    const li = document.createElement('li');
    const led = document.createElement('span');
    led.className = 'led';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = r.label;
    li.append(led, name);
    if (r.you) {
      const y = document.createElement('span');
      y.className = 'you';
      y.textContent = 'this one';
      li.append(y);
    }
    if (r.latency) {
      const p = document.createElement('span');
      p.className = 'ping';
      p.textContent = Math.round(r.latency) + ' ms';
      li.append(p);
    }
    ui.devices.append(li);
  });

  // search and link entry are the host's job
  ui.findRow.hidden = !isHost;
  ui.addRow.hidden = !isHost;
  if (!isHost) clearResults();

  // line-up tick + offset control
  ui.tickBtn.textContent = state.tick ? 'Tick on' : 'Tick off';
  ui.tickBtn.setAttribute('aria-pressed', String(state.tick));
  ui.tickBtn.disabled = !isHost;
  ui.offsetBox.classList.toggle('hide', isHost);
  ui.hostOffsetNote.hidden = !isHost;
  if (!isHost) {
    ui.offset.value = state.offsetMs;
    ui.offsetVal.textContent = state.offsetMs + ' ms';
    setFill(ui.offset);
  }
}

/* ── wiring ──────────────────────────────────────────────── */

ui.createBtn.onclick = () => {
  const code = randomCode();
  history.replaceState(null, '', location.pathname + location.search + '#r=' + code);
  enterRoom(code, 'host');
};

ui.joinBtn.onclick = () => {
  const code = ui.joinInput.value.trim().toUpperCase();
  if (code.length !== 6) { ui.landingNote.textContent = 'Room codes are six characters.'; return; }
  enterRoom(code, 'guest');
};

ui.joinInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') ui.joinBtn.click(); });
ui.joinInput.addEventListener('input', () => {
  ui.joinInput.value = ui.joinInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
});

ui.playBtn.onclick = togglePlay;

ui.seek.addEventListener('input', () => {
  state.dragging = true;
  setFill(ui.seek);
  if (playerReady) {
    const dur = player.getDuration() || 0;
    ui.tNow.textContent = fmtTime((Number(ui.seek.value) / 1000) * dur);
  }
});
ui.seek.addEventListener('change', () => {
  state.dragging = false;
  if (state.role !== 'host') { toast('The host controls playback'); return; }
  if (!playerReady) return;
  const dur = player.getDuration() || 0;
  seekTo((Number(ui.seek.value) / 1000) * dur, true);
});

ui.searchBtn.onclick = runSearch;
ui.searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runSearch(); } });
ui.searchInput.addEventListener('input', () => { if (!ui.searchInput.value.trim()) clearResults(); });

ui.addBtn.onclick = addLink;
ui.linkInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') addLink(); });

ui.offset.addEventListener('input', () => {
  state.offsetMs = Number(ui.offset.value);
  localStorage.setItem('tether.offset', String(state.offsetMs));
  ui.offsetVal.textContent = state.offsetMs + ' ms';
  setFill(ui.offset);
  if (state.role === 'guest') {          // line this speaker up again
    state.forceUntil = performance.now() + 4000;
    state.forceTries = 0;
    state.lastSeekAt = 0;
  }
});

ui.gate.onclick = () => { state.wantPlay = true; audioCtx(); safePlay(); };

ui.tickBtn.onclick = toggleTick;

ui.copyBtn.onclick = copyInvite;
ui.roomChip.onclick = copyInvite;

async function copyInvite() {
  const link = location.origin + location.pathname + '#r=' + state.code;
  try { await navigator.clipboard.writeText(link); toast('Invite link copied'); }
  catch { toast(link); }
}

ui.leaveBtn.onclick = leaveRoom;

/* boot */
setInterval(tick, TICK);
setInterval(clickLoop, 100);
setInterval(() => { if (state.role === 'host' && state.room && state.playing) broadcast(); }, HEARTBEAT);
setInterval(() => { state.peers.forEach((_, id) => pingPeer(id)); }, 8000);

(function boot() {
  const m = location.hash.match(/#r=([A-Za-z0-9]{6})/);
  if (m) {
    ui.joinInput.value = m[1].toUpperCase();
    ui.landingNote.textContent = 'Code filled in. Tap Join.';
  }
  setFill(ui.seek);
  render();
})();

/* test hook */
window.__tether = {
  state: () => ({
    role: state.role, code: state.code, videoId: state.videoId, title: state.title,
    playing: state.playing, peers: state.peers.size, hostPeer: !!state.hostPeer,
    pos: playerReady ? player.getCurrentTime() : null,
    playerState: playerReady ? player.getPlayerState() : null,
    drift: state.drift, target: state.role === 'guest' ? targetPos() : null,
    queue: state.queue.length, gate: !ui.gate.hidden,
    tick: state.tick, clicks: state.clicks, offsetMs: state.offsetMs
  }),
  seek: (s) => { if (state.role === 'host') seekTo(s, true); },
  tick: () => toggleTick(),
  search: (q) => { ui.searchInput.value = q; return runSearch(); },
  results: () => [...ui.results.querySelectorAll('li')].map((li) => li.textContent.trim()),
  rawSeek: (s) => { player.seekTo(s, true); return player.getCurrentTime(); },
  pos: () => (playerReady ? player.getCurrentTime() : null),
  offsetMs: () => state.offsetMs,
  debug: () => ({
    pos: playerReady ? player.getCurrentTime() : null,
    pstate: playerReady ? player.getPlayerState() : null,
    target: state.role === 'guest' ? targetPos() : null,
    drift: state.drift, seeks: state.seeks, offsetMs: state.offsetMs, bias: state.seekBias,
    holdLeft: Math.max(0, SEEK_HOLD - (performance.now() - state.lastSeekAt)),
    aligning: performance.now() < state.forceUntil
  }),
  offset: (ms) => { ui.offset.value = ms; ui.offset.dispatchEvent(new Event('input')); },
  add: (id) => { state.queue.push({ id, title: id }); if (state.role === 'host') { ch.queue.send(state.queue); } playIndex(0); },
  becomeHost
};
