// Girafit-Grade Local Security Camera & 24/7 NVR Suite for House Control
// Works natively on Windows PC, Surface Pro 7, iPhone/Android PWA, AND as a
// frameless embeddable widget inside Kin (kin.valentinnocruz.workers.dev) and Home Hub.
//
// Tabs: Live · Playback (24h/6h/1h Timeline) · Events · Album · Manage (+ Kin & Home Hub Studio)

import { h } from './dom.js';
import { icon } from './icons.js';
import { createQRCodeSVG } from './qr.js';
import { incoming, call, haptic } from '../bridge.js';
import { dashboardButton, inHubFrame } from '../hub.js';
import './cameras.css';

const URL_PARAMS = new URLSearchParams(location.search);
const API_TOKEN = URL_PARAMS.get('token') || '';
const IS_EMBED = URL_PARAMS.get('embed') === '1';
const EMBED_THEME = URL_PARAMS.get('theme') || '';

function withToken(url) {
  if (!API_TOKEN) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}token=${encodeURIComponent(API_TOKEN)}`;
}

async function apiJson(url, opts = {}) {
  const res = await fetch(withToken(url), {
    ...opts,
    headers: {
      ...(opts.body && typeof opts.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
      ...(API_TOKEN ? { 'X-House-Token': API_TOKEN } : {}),
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function postToParent(type, payload = {}) {
  if (!IS_EMBED || window.parent === window) return;
  try {
    window.parent.postMessage({ source: 'house-control-cameras', type, ...payload }, '*');
  } catch { /* ignore */ }
}

// The full view of one camera, from the embedded widget. Inside House Control's own panel (the picture-in-picture) the
// panel itself goes there: a new window would be a dead end on a kiosk (the home hub's frame) with no way back.
function openFullCamera(cameraId) {
  postToParent('open-full', { cameraId });
  const url = `/?mode=cameras&cam=${encodeURIComponent(cameraId)}`;
  try {
    if (window.parent !== window && window.parent.location.origin === location.origin) {
      window.parent.location.href = url;
      return;
    }
  } catch { /* embedded on another site (Kin, the hub) */ }
  window.open(url, '_blank');
}

function fmtTimeSec(sec) {
  const s = Math.max(0, Math.min(86399, Math.floor(sec)));
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function fmtToday(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtUptime(sec) {
  if (sec == null) return '—';
  const d = Math.floor(sec / 86400);
  const hh = Math.floor((sec % 86400) / 3600);
  const mm = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${hh}h`;
  if (hh > 0) return `${hh}h ${mm}m`;
  return `${mm}m`;
}

function fmtBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${(b / 1024).toFixed(0)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

function fmtRoom(raw) {
  return String(raw || '')
    .trim()
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// Visual 4-bar Wi-Fi signal strength meter (just like Girafit app)
function wifiSignalEl(rssi) {
  if (rssi == null || rssi === 0) return '';
  const level = rssi >= -55 ? 4 : rssi >= -67 ? 3 : rssi >= -78 ? 2 : 1;
  const tone = level >= 3 ? 'good' : level === 2 ? 'warn' : 'weak';
  return h(`span.cam-wifi-bars.${tone}`, { title: `Wi-Fi ${rssi} dBm` },
    ...[1, 2, 3, 4].map((n) => h(`i${n <= level ? '.on' : ''}`, { style: { height: `${n * 3 + 2}px` } })),
  );
}

// ---- Reusable Live Video Player (WebRTC -> fMP4 -> MJPEG + HD/SD + Cached Poster) ----
class LiveStreamPlayer {
  constructor(cam, { preferredMode = 'auto', quality = 'hd', muted = true, onStatus } = {}) {
    this.cam = cam;
    this.mode = preferredMode;
    this.quality = quality;
    this.muted = muted;
    this.onStatus = onStatus || (() => {});
    this.pc = null;
    this.destroyed = false;

    this.posterEl = h('img.cam-poster', {
      alt: '',
      src: cam.posterUrl ? withToken(cam.posterUrl) : '',
      hidden: !cam.posterUrl,
    });
    this.posterEl.onerror = () => { this.posterEl.hidden = true; };

    this.videoEl = h('video.cam-media', { autoplay: true, playsInline: true, muted: this.muted });
    this.videoEl.muted = this.muted;
    this.videoEl.playsInline = true;
    this.videoEl.onplaying = () => { this.posterEl.hidden = true; };

    this.imgEl = h('img.cam-media', { alt: cam.name, hidden: true });
    this.imgEl.onload = () => { this.posterEl.hidden = true; };

    this.wrap = h('div.cam-media-wrap', this.posterEl, this.videoEl, this.imgEl);
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.videoEl.muted = this.muted;
    if (!this.muted) this.videoEl.play().catch(() => {});
  }

  setZoom(scale, tx = 0, ty = 0) {
    const tf = `translate(${tx}px, ${ty}px) scale(${scale})`;
    this.videoEl.style.transform = tf;
    this.imgEl.style.transform = tf;
    this.posterEl.style.transform = tf;
  }

  async start(mode = this.mode, quality = this.quality) {
    this.stop();
    if (this.destroyed || this.cam.privacyMode || !this.cam.hasPassword) return;
    this.mode = mode;
    this.quality = quality;

    if (mode === 'mjpeg') { this.startMjpeg(); return; }
    if (mode === 'mp4') { this.startMp4(); return; }

    const ok = await this.startWebRtc();
    if (!ok && !this.destroyed) {
      if (mode === 'webrtc') this.onStatus('WebRTC failed', 'error');
      else this.startMjpeg();
    }
  }

  async startWebRtc() {
    if (typeof RTCPeerConnection === 'undefined') return false;
    this.onStatus('Connecting…', 'connecting');
    try {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
      this.pc = pc;
      pc.addTransceiver('video', { direction: 'recvonly' });
      pc.addTransceiver('audio', { direction: 'recvonly' });

      let trackTimer = null;
      const gotTrack = new Promise((resolve, reject) => {
        trackTimer = setTimeout(() => reject(new Error('WebRTC timeout')), 6500);
        pc.ontrack = (ev) => {
          if (ev.streams && ev.streams[0]) {
            this.videoEl.srcObject = ev.streams[0];
          } else {
            const ms = this.videoEl.srcObject instanceof MediaStream ? this.videoEl.srcObject : new MediaStream();
            ms.addTrack(ev.track);
            this.videoEl.srcObject = ms;
          }
          if (ev.track.kind === 'video') { clearTimeout(trackTimer); resolve(true); }
        };
        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
            clearTimeout(trackTimer);
            reject(new Error(`WebRTC ${pc.connectionState}`));
          }
        };
      });
      gotTrack.catch(() => {});

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await new Promise((resolve) => {
        if (pc.iceGatheringState === 'complete') { resolve(); return; }
        const t = setTimeout(resolve, 1100);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === 'complete') { clearTimeout(t); resolve(); }
        };
      });

      const url = withToken(`/api/cameras/${encodeURIComponent(this.cam.id)}/webrtc?quality=${this.quality}`);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: pc.localDescription.sdp,
      });
      if (!res.ok) { clearTimeout(trackTimer); throw new Error(`HTTP ${res.status}`); }
      const answerSdp = await res.text();
      if (this.destroyed || this.pc !== pc) { clearTimeout(trackTimer); return false; }

      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
      await gotTrack;
      clearTimeout(trackTimer);
      if (this.destroyed || this.pc !== pc) return false;

      this.imgEl.hidden = true;
      this.videoEl.hidden = false;
      this.videoEl.muted = this.muted;
      await this.videoEl.play().catch(() => {});
      this.onStatus(this.quality === 'sd' ? 'WebRTC SD' : 'WebRTC HD', 'is-live');
      return true;
    } catch {
      this.closePeer();
      return false;
    }
  }

  startMp4() {
    this.closePeer();
    this.imgEl.hidden = true;
    this.videoEl.hidden = false;
    this.videoEl.srcObject = null;
    this.videoEl.src = withToken(`/api/cameras/${encodeURIComponent(this.cam.id)}/stream.mp4?quality=${this.quality}&t=${Date.now()}`);
    this.videoEl.muted = this.muted;
    this.onStatus('MP4', 'is-live');
    this.videoEl.onerror = () => {
      if (!this.destroyed && this.mode === 'auto') this.startMjpeg();
    };
    this.videoEl.play().catch(() => {});
  }

  startMjpeg() {
    this.closePeer();
    this.videoEl.hidden = true;
    this.videoEl.srcObject = null;
    this.videoEl.removeAttribute('src');
    this.imgEl.hidden = false;
    this.imgEl.src = withToken(`/api/cameras/${encodeURIComponent(this.cam.id)}/mjpeg?quality=${this.quality}&t=${Date.now()}`);
    this.onStatus('MJPEG', 'is-live');
  }

  closePeer() {
    if (this.pc) { try { this.pc.close(); } catch { /* ignore */ } this.pc = null; }
  }

  stop() {
    this.closePeer();
    this.videoEl.srcObject = null;
    this.videoEl.removeAttribute('src');
    this.imgEl.removeAttribute('src');
  }

  destroy() {
    this.destroyed = true;
    this.stop();
  }
}

// ---- Main App Entry Point ----
export async function bootCameras(root) {
  document.documentElement.classList.add('mode-cameras');
  if (IS_EMBED) document.documentElement.classList.add('cam-embed-mode');
  if (EMBED_THEME) document.documentElement.dataset.camTheme = EMBED_THEME;

  const state = {
    tab: URL_PARAMS.get('tab') || 'live',
    roomFilter: 'all',
    gridCols: Number(URL_PARAMS.get('cols') || localStorage.getItem('hc.cam.grid') || 2),
    mobileCols: Number(localStorage.getItem('hc.cam.mcols') || 1),
    focusedId: URL_PARAMS.get('cam') || null,
    transport: localStorage.getItem('hc.cam.transport') || 'auto',
    quality: localStorage.getItem('hc.cam.quality') || 'hd',
    data: null,
    manifest: null,
    events: [],
    eventKindFilter: 'all',
    eventCamFilter: 'all',
    albumItems: [],
    albumFilter: 'all',
    playbackCamId: null,
    playbackSource: 'nvr', // 'nvr' | 'sd'
    playbackDate: fmtToday(0),
    playbackTimeline: null,
    playbackSegIdx: -1,
    playbackSpeed: 1,
    playbackZoomHrs: 24,
    playbackCenterSec: 12 * 3600,
    scanResults: null,
    editingCam: null,
    previewTheme: 'midnight',
    manageUnlocked: false,
    toastTimer: null,
    clipTimerInterval: null,
  };

  const activePlayers = new Map();
  let activeCleanup = null;
  function destroyPlayers() {
    clearInterval(state.clipTimerInterval);
    if (activeCleanup) { try { activeCleanup(); } catch { /* ignore */ } activeCleanup = null; }
    for (const p of activePlayers.values()) p.destroy();
    activePlayers.clear();
  }

  function syncUrlState() {
    if (IS_EMBED) return;
    try {
      const u = new URL(location.href);
      if (!/^\/cameras\/?$/i.test(u.pathname)) u.searchParams.set('mode', 'cameras');
      else u.searchParams.delete('mode');
      if (state.tab && state.tab !== 'live') u.searchParams.set('tab', state.tab);
      else u.searchParams.delete('tab');
      if (state.tab === 'live' && state.focusedId) u.searchParams.set('cam', state.focusedId);
      else u.searchParams.delete('cam');
      history.replaceState(null, '', u.pathname + u.search);
    } catch { /* ignore */ }
  }

  // ---- Toast & Lightbox ----
  const toastEl = h('div.cam-toast', { hidden: true });
  function showToast(msg, kind = 'info') {
    toastEl.textContent = msg;
    toastEl.className = `cam-toast ${kind}`;
    toastEl.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3400);
  }

  const lightboxEl = h('div.cam-lightbox', { hidden: true, onclick: () => { lightboxEl.hidden = true; } });
  function openLightbox(contentNode) {
    lightboxEl.replaceChildren(
      h('div.cam-lightbox-inner', { onclick: (ev) => ev.stopPropagation() },
        h('button.cam-lb-close', { onclick: () => { lightboxEl.hidden = true; } }, icon('close', 18)),
        contentNode,
      ),
    );
    lightboxEl.hidden = false;
  }

  function showBrowserNotification(evt) {
    if (IS_EMBED || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      const opts = {
        body: `${evt.message} (${evt.time})`,
        icon: evt.snapshotUrl ? withToken(evt.snapshotUrl) : './icon.svg',
        tag: evt.cameraId,
        data: { url: './?mode=cameras&tab=events' },
      };
      if (navigator.serviceWorker?.controller) {
        navigator.serviceWorker.ready.then((reg) => reg.showNotification(evt.cameraName, opts)).catch(() => new Notification(evt.cameraName, opts));
      } else {
        new Notification(evt.cameraName, opts);
      }
    } catch { /* ignore */ }
  }

  // ---- Header (Hidden in Embed Mode) ----
  const statusPill = h('span.cam-pill-badge', 'Connecting…');
  const armBtn = h('button.cam-head-btn', {
    onclick: async () => {
      haptic('medium');
      const nextArmed = !(state.data?.armed !== false);
      state.data = await apiJson('/api/cameras/settings', { method: 'POST', body: JSON.stringify({ armed: nextArmed }) });
      showToast(nextArmed ? 'Security Alerts Armed' : 'Security Alerts Disarmed');
      renderHeader();
    },
  });

  const notifyBtn = h('button.cam-head-btn', {
    title: 'Enable browser & desktop push notifications',
    onclick: async () => {
      haptic('light');
      if (typeof Notification === 'undefined') {
        showToast('Use ntfy.sh in Manage tab for iPhone lock-screen alerts', 'warn');
        return;
      }
      const perm = await Notification.requestPermission();
      renderHeader();
      showToast(perm === 'granted' ? 'Browser notifications enabled!' : `Notification permission: ${perm}`);
    },
  });

  const gridCycleBtn = h('button.cam-head-btn.hide-sm', {
    title: 'Switch grid layout (1x1 / 2x2 / 3x2)',
    onclick: () => {
      haptic('light');
      state.gridCols = state.gridCols === 1 ? 2 : state.gridCols === 2 ? 3 : 1;
      localStorage.setItem('hc.cam.grid', String(state.gridCols));
      if (state.tab === 'live' && !state.focusedId) renderMain();
      renderHeader();
    },
  });

  const header = h('header.cam-header',
    h('div.cam-header-left',
      IS_EMBED ? null : dashboardButton('button.cam-back-home.cam-dashboard', 16),
      h('button.cam-back-home', { onclick: () => { destroyPlayers(); location.href = './'; } }, icon('home', 16), h('span', '3D Home')),
      h('div.cam-brand', h('span.cam-brand-title', 'Cameras'), statusPill),
    ),
    h('div.cam-header-right', gridCycleBtn, armBtn, notifyBtn),
  );

  // ---- 5-Tab Girafit Navigation Bar (Live · Playback · Events · Album · Manage) ----
  const unreadBadge = h('span.cam-unread-dot', { hidden: true }, '0');
  const tabDefs = [
    { id: 'live', label: 'Live', ic: 'video' },
    { id: 'playback', label: 'Playback', ic: 'history' },
    { id: 'events', label: 'Events', ic: 'bell', badge: unreadBadge },
    { id: 'album', label: 'Album', ic: 'image' },
    { id: 'manage', label: 'Manage', ic: 'settings' },
  ];
  const tabBtns = new Map();
  const navBar = h('nav.cam-tabbar', ...tabDefs.map((t) => {
    const btn = h('button.cam-tab', {
      onclick: () => {
        haptic('light');
        state.tab = t.id;
        state.focusedId = null;
        syncUrlState();
        mainEl.scrollTop = 0;
        if (t.id === 'events') loadEvents();
        if (t.id === 'playback') loadTimeline();
        if (t.id === 'album') loadAlbum();
        if (t.id === 'manage') loadManifest();
        renderNav();
        renderMain();
      },
    }, icon(t.ic, 18), h('span', t.label), t.badge || '');
    tabBtns.set(t.id, btn);
    return btn;
  }));

  const mainEl = h('main.cam-main');
  const shell = IS_EMBED
    ? h('div.cam-app.embed', mainEl, toastEl, lightboxEl)
    : h('div.cam-app', header, mainEl, navBar, toastEl, lightboxEl);
  root.replaceChildren(shell);

  function renderHeader() {
    const cams = state.data?.cameras || [];
    const online = cams.filter((c) => c.status?.online).length;
    const rec = cams.filter((c) => c.status?.recording).length;
    statusPill.textContent = `${online}/${cams.length} Online${rec ? ` · ${rec} REC` : ''}`;
    statusPill.classList.toggle('online', online > 0);

    const armed = state.data?.armed !== false;
    const eff = state.data?.effectivelyArmed !== false;
    armBtn.classList.toggle('active-green', armed && eff);
    armBtn.classList.toggle('active-amber', armed && !eff);
    armBtn.replaceChildren(icon('shield', 15), h('span', !armed ? 'Disarmed' : eff ? 'Armed' : 'Scheduled'));

    const perm = typeof Notification !== 'undefined' ? Notification.permission : 'denied';
    notifyBtn.classList.toggle('active-blue', perm === 'granted');
    notifyBtn.replaceChildren(icon(perm === 'granted' ? 'bell' : 'bellOff', 15), h('span.hide-sm', perm === 'granted' ? 'Alerts On' : 'Alerts'));

    gridCycleBtn.hidden = state.tab !== 'live' || Boolean(state.focusedId);
    gridCycleBtn.replaceChildren(icon('grid', 15), h('span.hide-sm', `${state.gridCols}x`));

    const unread = state.data?.unreadEvents || 0;
    unreadBadge.hidden = unread <= 0;
    unreadBadge.textContent = unread > 99 ? '99+' : String(unread);

    postToParent('status', { onlineCount: online, totalCount: cams.length, recordingCount: rec, armed, unreadEvents: unread });
  }

  function renderNav() {
    for (const [id, btn] of tabBtns.entries()) btn.classList.toggle('active', state.tab === id);
    renderHeader();
  }

  // ---- Data Loaders ----
  async function refreshState(silent = false) {
    try {
      state.data = await apiJson('/api/cameras');
      if (!state.playbackCamId && state.data.cameras.length) state.playbackCamId = state.data.cameras[0].id;
      renderHeader();
      if (!silent) renderMain();
    } catch (e) {
      if (!silent) showToast(`Could not load cameras: ${e.message}`, 'error');
    }
  }

  async function loadManifest() {
    try {
      state.manifest = await apiJson('/api/v1/integration/manifest');
    } catch { /* optional */ }
  }

  async function loadEvents() {
    try {
      const q = new URLSearchParams();
      if (state.eventCamFilter !== 'all') q.set('cameraId', state.eventCamFilter);
      if (state.eventKindFilter !== 'all') q.set('kind', state.eventKindFilter);
      const r = await apiJson(`/api/cameras/events?${q.toString()}`);
      state.events = r.events || [];
      if (state.tab === 'events') renderMain();
    } catch (e) { showToast(`Events error: ${e.message}`, 'error'); }
  }

  async function loadAlbum() {
    try {
      const r = await apiJson('/api/cameras/album');
      state.albumItems = r.items || [];
      if (state.tab === 'album') renderMain();
    } catch (e) { showToast(`Album error: ${e.message}`, 'error'); }
  }

  async function loadTimeline(camId = state.playbackCamId, dateStr = state.playbackDate, source = state.playbackSource) {
    if (!camId && state.data?.cameras?.length) camId = state.data.cameras[0].id;
    if (!camId) return;
    state.playbackCamId = camId;
    state.playbackSource = source === 'sd' ? 'sd' : 'nvr';
    state.playbackDate = dateStr || fmtToday(0);
    try {
      const endpoint = state.playbackSource === 'sd'
        ? `/api/cameras/${encodeURIComponent(camId)}/sd/timeline?date=${encodeURIComponent(state.playbackDate)}`
        : `/api/cameras/${encodeURIComponent(camId)}/timeline?date=${encodeURIComponent(state.playbackDate)}`;
      state.playbackTimeline = await apiJson(endpoint);
      if (state.playbackTimeline?.date) state.playbackDate = state.playbackTimeline.date;
      const segs = state.playbackTimeline.segments || [];
      state.playbackSegIdx = segs.length ? segs.length - 1 : -1;
      if (segs.length) state.playbackCenterSec = segs[state.playbackSegIdx].startSec;
      if (state.tab === 'playback') renderMain();
    } catch (e) { showToast(`Timeline error: ${e.message}`, 'error'); }
  }

  function sdStatusBadge(cam) {
    const sd = cam?.status?.sd;
    if (!sd || !sd.checked) return '';
    if (sd.mounted && sd.health === 'ok' && sd.recordsEnabled) {
      return h('span.cam-chip.is-live', { title: `Fail-Safe microSD active (${sd.recordsMode}, ${sd.availGB} GB free)` }, `SD ${sd.availGB}GB`);
    }
    if (sd.mounted && sd.health === 'ok') {
      return h('span.cam-chip.connecting', { title: 'microSD mounted, but offline recording is OFF' }, 'SD Ready');
    }
    if (!sd.present) {
      return h('span.cam-chip.error', { title: 'No microSD inserted — offline outage recording inactive' }, 'No SD');
    }
    return h('span.cam-chip.error', { title: `microSD needs attention: ${sd.health}` }, `SD: ${sd.health}`);
  }

  incoming.camerasUpdate = (payload) => {
    const prevOnline = new Map((state.data?.cameras || []).map((c) => [c.id, Boolean(c.status?.online)]));
    state.data = payload;
    renderHeader();
    if (state.tab === 'manage') {
      renderMain();
    } else if (state.tab === 'live' && !state.focusedId) {
      const changed = (payload?.cameras || []).some((c) => Boolean(c.status?.online) !== prevOnline.get(c.id));
      if (changed) renderLiveGrid();
    }
  };
  incoming.cameraAlert = (evt) => {
    showToast(`${evt.cameraName}: ${evt.message}`, evt.kind === 'siren' ? 'danger' : 'warn');
    showBrowserNotification(evt);
    postToParent('alert', { event: evt });
    refreshState(true);
    if (state.tab === 'events') loadEvents();
  };

  // =========================================================================
  // TAB 1: LIVE VIEW (Multi-Camera Grid + Full Girafit Single-Camera View + Embed)
  // =========================================================================
  function buildPasswordOverlay(cam) {
    const input = h('input.cam-pw-input', {
      type: 'password',
      placeholder: `Enter ${cam.username || 'root'} password…`,
      autocomplete: 'current-password',
    });
    const status = h('div.cam-pw-err', cam.status?.authError || 'Enter your OpenIPC root password once to unlock live view & 24/7 recording.');
    const submitBtn = h('button.cam-btn.primary', 'Unlock');

    const doUnlock = async (ev) => {
      ev?.preventDefault?.();
      ev?.stopPropagation?.();
      const pw = input.value;
      if (!pw) { status.textContent = 'Password cannot be empty'; return; }
      submitBtn.disabled = true;
      submitBtn.textContent = 'Testing…';
      try {
        const test = await apiJson('/api/cameras/test', {
          method: 'POST',
          body: JSON.stringify({ ip: cam.ip, username: cam.username || 'root', password: pw }),
        });
        if (!test.authOk) {
          status.textContent = test.error || 'Password rejected by camera';
          submitBtn.disabled = false;
          submitBtn.textContent = 'Unlock';
          return;
        }
        const saved = await apiJson('/api/cameras', {
          method: 'POST',
          body: JSON.stringify({ id: cam.id, ip: cam.ip, password: pw }),
        });
        state.data = saved.state;
        showToast(`${cam.name} unlocked — live stream & 24/7 recording started!`, 'ok');
        renderHeader();
        renderMain();
      } catch (e) {
        status.textContent = e.message;
        submitBtn.disabled = false;
        submitBtn.textContent = 'Unlock';
      }
    };

    return h('form.cam-pw-overlay', { onsubmit: doUnlock, onclick: (ev) => ev.stopPropagation() },
      icon('lock', 20),
      status,
      h('div.cam-pw-row', input, submitBtn),
    );
  }

  function renderLiveGrid() {
    destroyPlayers();
    const allCams = state.data?.cameras || [];
    if (!allCams.length) {
      mainEl.replaceChildren(h('div.cam-empty',
        icon('camera', 42),
        h('h3', 'No cameras configured yet'),
        h('p', 'Open Manage to auto-scan your LAN for Girafit W150 OpenIPC cameras.'),
        !IS_EMBED ? h('button.cam-btn.primary', {
          onclick: () => { state.tab = 'manage'; loadManifest(); renderNav(); renderMain(); },
        }, icon('radar', 16), 'Scan Network') : '',
      ));
      return;
    }

    const rooms = [...new Set(allCams.map((c) => fmtRoom(c.room)).filter(Boolean))];
    const cams = state.roomFilter === 'all' ? allCams : allCams.filter((c) => fmtRoom(c.room) === state.roomFilter);

    const mobileDensityToggle = !IS_EMBED && allCams.length > 1
      ? h('div.cam-mobile-density',
          h(`button.cam-density-btn${state.mobileCols === 1 ? '.active' : ''}`, {
            title: 'Single-column full-width stack',
            onclick: () => {
              haptic('light');
              state.mobileCols = 1;
              localStorage.setItem('hc.cam.mcols', '1');
              renderLiveGrid();
            },
          }, '1×'),
          h(`button.cam-density-btn${state.mobileCols === 2 ? '.active' : ''}`, {
            title: '2-column compact multi-cam wall',
            onclick: () => {
              haptic('light');
              state.mobileCols = 2;
              localStorage.setItem('hc.cam.mcols', '2');
              renderLiveGrid();
            },
          }, '2×'),
        )
      : '';

    const filterRow = !IS_EMBED && (rooms.length || allCams.length > 1)
      ? h('div.cam-room-bar',
          h('div.cam-room-scroll',
            rooms.length ? h(`button.cam-filter-pill${state.roomFilter === 'all' ? '.active' : ''}`, {
              onclick: () => { state.roomFilter = 'all'; renderLiveGrid(); },
            }, `All (${allCams.length})`) : '',
            ...rooms.map((rm) => h(`button.cam-filter-pill${state.roomFilter === rm ? '.active' : ''}`, {
              onclick: () => { state.roomFilter = rm; renderLiveGrid(); },
            }, rm)),
          ),
          mobileDensityToggle,
        )
      : '';

    const effectiveCols = Math.min(state.gridCols, Math.max(1, cams.length));
    const grid = h(`div.cam-grid${state.mobileCols === 2 ? '.mobile-cols-2' : ''}`);
    grid.style.setProperty('--cols', String(effectiveCols));

    for (const cam of cams) {
      const isOnline = cam.status?.online !== false;
      const transportChip = h(`span.cam-chip${isOnline ? '.connecting' : '.offline'}`, isOnline ? 'Connecting…' : 'Offline');
      const player = new LiveStreamPlayer(cam, {
        preferredMode: state.transport,
        quality: state.quality,
        muted: true,
        onStatus: (label, kind) => {
          transportChip.textContent = label;
          transportChip.className = `cam-chip ${kind}`;
        },
      });
      activePlayers.set(cam.id, player);

      let muted = true;
      const toggleMute = (ev) => {
        ev.stopPropagation();
        haptic('light');
        muted = !muted;
        player.setMuted(muted);
        muteBtn.classList.toggle('active', !muted);
        muteBtn.replaceChildren(icon(muted ? 'mute' : 'music', 16));
        quickMuteBtn.classList.toggle('active', !muted);
        quickMuteBtn.replaceChildren(icon(muted ? 'mute' : 'music', 14));
      };
      const muteBtn = h('button.cam-icon-btn', {
        title: 'Mute / Unmute live microphone audio',
        onclick: toggleMute,
      }, icon('mute', 16));
      const quickMuteBtn = h('button.cam-float-btn', {
        title: 'Mute / Unmute audio',
        onclick: toggleMute,
      }, icon('mute', 14));

      const shutterEl = h('div.cam-shutter');
      const flashShutter = () => {
        shutterEl.classList.add('flash');
        setTimeout(() => shutterEl.classList.remove('flash'), 220);
      };
      const takeSnap = async (ev) => {
        ev.stopPropagation();
        haptic('light');
        flashShutter();
        try {
          const r = await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/snapshot`, { method: 'POST' });
          showToast(`Saved to Album: ${r.filename}`, 'ok');
        } catch (e) { showToast(e.message, 'error'); }
      };
      const triggerSiren = async (ev) => {
        ev.stopPropagation();
        haptic('medium');
        try {
          await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/siren`, { method: 'POST', body: JSON.stringify({ tone: cam.sirenTone || 'police' }) });
          showToast(`Siren sounded on ${cam.name}`, 'danger');
        } catch (e) { showToast(e.message, 'error'); }
      };

      const mobileQuickBar = IS_EMBED ? '' : h('div.cam-tile-quick',
        quickMuteBtn,
        h('button.cam-float-btn.hide-m2', { title: 'Save Snapshot to Album', onclick: takeSnap }, icon('camera', 14)),
        h('button.cam-float-btn.danger.hide-m2', { title: 'Sound Siren', onclick: triggerSiren }, icon('siren', 14)),
      );

      const stage = h('div.cam-tile-stage', {
        onclick: () => {
          haptic('light');
          if (IS_EMBED) {
            openFullCamera(cam.id);
            return;
          }
          state.focusedId = cam.id;
          renderHeader();
          renderMain();
        },
      },
        player.wrap,
        shutterEl,
        h('div.cam-tile-top',
          h('div.cam-tile-badges',
            h(`span.cam-dot.${cam.privacyMode ? 'privacy' : cam.status?.online ? 'is-live' : 'off'}`),
            h('span.cam-tile-name', cam.name),
            cam.room ? h('span.cam-room-tag.hide-m2', fmtRoom(cam.room)) : '',
            cam.status?.recording ? h('span.cam-rec-pill', 'REC') : '',
          ),
          h('div.cam-tile-meta',
            cam.status?.online && cam.status?.fps ? h('span.cam-chip.hide-m2', `${cam.status.fps} fps`) : '',
            sdStatusBadge(cam),
            wifiSignalEl(cam.status?.wifiRssi),
            transportChip,
          ),
        ),
        mobileQuickBar,
        cam.privacyMode
          ? h('div.cam-privacy-overlay', icon('eyeOff', 28), h('span', 'Privacy Sleep ON'))
          : (!cam.hasPassword || cam.status?.authError)
            ? buildPasswordOverlay(cam)
            : '',
      );

      const foot = IS_EMBED
        ? h('div.cam-embed-foot',
            muteBtn,
            h('button.cam-icon-btn', {
              title: 'Open Full Security App',
              onclick: (ev) => {
                ev.stopPropagation();
                openFullCamera(cam.id);
              },
            }, icon('external', 15)),
          )
        : h('div.cam-tile-foot',
            muteBtn,
            h('button.cam-icon-btn', {
              title: 'Save Snapshot to Album',
              onclick: takeSnap,
            }, icon('camera', 16)),
            h('button.cam-icon-btn', {
              title: '24-Hour Playback Timeline',
              onclick: (ev) => {
                ev.stopPropagation();
                state.playbackCamId = cam.id;
                state.tab = 'playback';
                renderNav();
                loadTimeline(cam.id, fmtToday(0));
              },
            }, icon('history', 16)),
            h('button.cam-icon-btn', {
              title: cam.privacyMode ? 'Wake Camera' : 'Privacy Sleep',
              onclick: async (ev) => {
                ev.stopPropagation();
                const r = await apiJson('/api/cameras', {
                  method: 'POST',
                  body: JSON.stringify({ id: cam.id, privacyMode: !cam.privacyMode }),
                });
                state.data = r.state;
                showToast(cam.privacyMode ? `${cam.name} awake` : `${cam.name} in Privacy Sleep`);
                renderMain();
              },
            }, icon(cam.privacyMode ? 'eye' : 'eyeOff', 16)),
            h('button.cam-icon-btn.danger', {
              title: 'Sound Deterrence Siren',
              onclick: triggerSiren,
            }, icon('siren', 16)),
            h('button.cam-icon-btn', {
              title: 'Full View & Camera Controls',
              onclick: (ev) => {
                ev.stopPropagation();
                state.focusedId = cam.id;
                renderHeader();
                renderMain();
              },
            }, icon('maximize', 16)),
          );

      grid.append(h('article.cam-tile', stage, foot));
      if (isOnline && !cam.privacyMode && cam.hasPassword && !cam.status?.authError) {
        player.start(state.transport, state.quality);
      }
    }

    mainEl.replaceChildren(h('div.cam-live-wrap', filterRow, grid));
  }

  // ---- Girafit Single-Camera Full View (Zoom, Pan, Record Clip, Talk, Siren, Zones, Picture) ----
  function renderFocusedCamera(cam) {
    destroyPlayers();
    let muted = true;
    let zoom = 1;
    let panX = 0;
    let panY = 0;
    let curMode = state.transport;
    let curQuality = state.quality;
    let curTone = cam.sirenTone || 'police';
    let settingsTab = 'picture'; // 'picture' | 'detection' | 'device'

    const transportChip = h('span.cam-chip', 'Connecting…');
    const player = new LiveStreamPlayer(cam, {
      preferredMode: curMode,
      quality: curQuality,
      muted: true,
      onStatus: (label, kind) => {
        transportChip.textContent = label;
        transportChip.className = `cam-chip ${kind}`;
      },
    });
    activePlayers.set(cam.id, player);

    const zoomLabel = h('span.cam-zoom-lbl', '1.0x');
    const zoomInput = h('input.cam-range', {
      type: 'range', min: '1', max: '4', step: '0.1', value: '1',
      oninput: () => applyZoom(Number(zoomInput.value)),
    });
    const zoomResetBtn = h('button.cam-btn.sm', { hidden: true, onclick: () => applyZoom(1) }, 'Reset');

    function applyZoom(nextZ) {
      zoom = Math.max(1, Math.min(4, nextZ));
      zoomInput.value = String(zoom);
      zoomLabel.textContent = `${zoom.toFixed(1)}x`;
      zoomResetBtn.hidden = zoom <= 1.05;
      if (zoom <= 1.05) { panX = 0; panY = 0; }
      player.setZoom(zoom, panX, panY);
    }

    // Drag to pan + Double-tap to zoom (just like Girafit mobile app!)
    let dragging = null;
    let lastTapAt = 0;
    player.wrap.addEventListener('pointerdown', (ev) => {
      const now = Date.now();
      if (now - lastTapAt < 280) {
        applyZoom(zoom > 1.3 ? 1 : 2.5);
        lastTapAt = 0;
        return;
      }
      lastTapAt = now;
      if (zoom <= 1.05) return;
      dragging = { x: ev.clientX - panX, y: ev.clientY - panY };
      player.wrap.setPointerCapture?.(ev.pointerId);
    });
    player.wrap.addEventListener('pointermove', (ev) => {
      if (!dragging) return;
      const limit = (zoom - 1) * 280;
      panX = Math.max(-limit, Math.min(limit, ev.clientX - dragging.x));
      panY = Math.max(-limit, Math.min(limit, ev.clientY - dragging.y));
      player.setZoom(zoom, panX, panY);
    });
    player.wrap.addEventListener('pointerup', () => { dragging = null; });
    player.wrap.addEventListener('pointercancel', () => { dragging = null; });

    // Quality + Transport pills
    const qualPills = ['hd', 'sd'].map((q) =>
      h(`button.cam-seg-btn${curQuality === q ? '.active' : ''}`, {
        onclick: () => {
          curQuality = q;
          state.quality = q;
          localStorage.setItem('hc.cam.quality', q);
          qualPills.forEach((b, i) => b.classList.toggle('active', ['hd', 'sd'][i] === q));
          player.start(curMode, q);
        },
      }, q.toUpperCase()),
    );

    const modePills = ['auto', 'webrtc', 'mp4', 'mjpeg'].map((m) =>
      h(`button.cam-seg-btn${curMode === m ? '.active' : ''}`, {
        onclick: () => {
          curMode = m;
          state.transport = m;
          localStorage.setItem('hc.cam.transport', m);
          modePills.forEach((b, i) => b.classList.toggle('active', ['auto', 'webrtc', 'mp4', 'mjpeg'][i] === m));
          player.start(m, curQuality);
        },
      }, m === 'auto' ? 'Auto' : m.toUpperCase()),
    );

    // Shutter animation
    const shutterEl = h('div.cam-shutter');

    // Manual Live Record Clip button (just like Girafit's Record button!)
    let isClipping = Boolean(cam.status?.manualClipping);
    let clipStartMs = cam.status?.manualClipStartedAt || 0;
    const clipBtn = h(`button.cam-action-btn${isClipping ? '.recording' : ''}`, {
      onclick: async () => {
        haptic('medium');
        try {
          if (!isClipping) {
            const r = await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/clip-start`, { method: 'POST' });
            isClipping = true;
            clipStartMs = r.startedAt || Date.now();
            updateClipBtn();
            showToast('Recording live clip to Album…', 'warn');
          } else {
            const r = await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/clip-stop`, { method: 'POST' });
            isClipping = false;
            updateClipBtn();
            showToast(`Clip saved to Album: ${r.filename}`, 'ok');
          }
        } catch (e) { showToast(e.message, 'error'); }
      },
    });
    function updateClipBtn() {
      clipBtn.classList.toggle('recording', isClipping);
      if (isClipping) {
        const secs = Math.max(0, Math.floor((Date.now() - clipStartMs) / 1000));
        const mm = String(Math.floor(secs / 60)).padStart(2, '0');
        const ss = String(secs % 60).padStart(2, '0');
        clipBtn.replaceChildren(icon('stop', 20), h('span', `Stop ${mm}:${ss}`));
      } else {
        clipBtn.replaceChildren(icon('video', 20), h('span', 'Record'));
      }
    }
    updateClipBtn();
    state.clipTimerInterval = setInterval(() => { if (isClipping) updateClipBtn(); }, 1000);

    // Hold-to-Talk + Hands-Free Call (Intercom) button
    let mediaRec = null;
    let recChunks = [];
    let micStream = null;
    let callActive = false;
    let callLoopTimer = null;
    const talkBtn = h('button.cam-action-btn.talk', {}, icon('mic', 20), h('span', 'Hold to Talk'));

    const sendVoiceBlob = async (blob) => {
      if (!blob || blob.size < 100) return;
      await fetch(withToken(`/api/cameras/${encodeURIComponent(cam.id)}/talk`), {
        method: 'POST',
        body: await blob.arrayBuffer(),
      }).then(async (r) => { if (!r.ok) throw new Error((await r.json()).error || `HTTP ${r.status}`); });
    };

    const startTalk = async (ev) => {
      ev.preventDefault();
      if (mediaRec || callActive) return;
      haptic('medium');
      if (!navigator.mediaDevices?.getUserMedia) {
        showToast('Microphone requires HTTPS (Tailscale HTTPS) or localhost', 'warn');
        return;
      }
      try {
        micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        recChunks = [];
        mediaRec = new MediaRecorder(micStream);
        mediaRec.ondataavailable = (e) => { if (e.data.size > 0) recChunks.push(e.data); };
        mediaRec.onstop = async () => {
          const blob = new Blob(recChunks, { type: mediaRec?.mimeType || 'audio/webm' });
          micStream?.getTracks().forEach((t) => t.stop());
          micStream = null;
          mediaRec = null;
          talkBtn.classList.remove('talking');
          talkBtn.replaceChildren(icon('mic', 20), h('span', 'Hold to Talk'));
          if (blob.size < 100) return;
          try {
            showToast('Sending voice to camera speaker…');
            await sendVoiceBlob(blob);
            showToast('Voice played on camera', 'ok');
          } catch (e) { showToast(`Talk error: ${e.message}`, 'error'); }
        };
        mediaRec.start();
        talkBtn.classList.add('talking');
        talkBtn.replaceChildren(icon('radio', 20), h('span', 'Speaking…'));
      } catch (e) { showToast(`Mic error: ${e.message}`, 'error'); }
    };
    const stopTalk = () => { if (mediaRec && mediaRec.state !== 'inactive') { try { mediaRec.stop(); } catch { /* ignore */ } } };
    talkBtn.addEventListener('pointerdown', startTalk);
    talkBtn.addEventListener('pointerup', stopTalk);
    talkBtn.addEventListener('pointercancel', stopTalk);
    talkBtn.addEventListener('pointerleave', stopTalk);

    // Hands-Free Call Camera button (unmutes camera + sends continuous 2.8s voice chunks until End Call!)
    const stopHandsFreeCall = () => {
      callActive = false;
      clearTimeout(callLoopTimer);
      if (mediaRec && mediaRec.state !== 'inactive') { try { mediaRec.stop(); } catch { /* ignore */ } }
      micStream?.getTracks().forEach((t) => t.stop());
      micStream = null;
      mediaRec = null;
      callBtn.classList.remove('talking');
      callBtn.replaceChildren(icon('phone', 20), h('span', 'Call Cam'));
    };

    const callBtn = h('button.cam-action-btn.talk', {
      onclick: async () => {
        haptic('medium');
        if (callActive) { stopHandsFreeCall(); showToast('Ended camera call'); return; }
        if (!navigator.mediaDevices?.getUserMedia) {
          showToast('Phone Call requires HTTPS (Tailscale HTTPS) or PC localhost', 'warn');
          return;
        }
        try {
          micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          callActive = true;
          // Auto-unmute camera speaker feed so it's full two-way call!
          muted = false;
          player.setMuted(false);
          listenBtn.classList.add('active');
          listenBtn.replaceChildren(icon('music', 20), h('span', 'Audio ON'));
          callBtn.classList.add('talking');
          callBtn.replaceChildren(icon('radio', 20), h('span', 'End Call'));
          showToast(`Calling ${cam.name} — speak naturally, tap End Call when done`, 'ok');

          const runChunk = () => {
            if (!callActive || !micStream) return;
            const chunks = [];
            const mr = new MediaRecorder(micStream);
            mediaRec = mr;
            mr.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
            mr.onstop = () => {
              const b = new Blob(chunks, { type: mr.mimeType || 'audio/webm' });
              sendVoiceBlob(b).catch(() => {});
              if (callActive) runChunk();
            };
            mr.start();
            callLoopTimer = setTimeout(() => {
              if (mr.state !== 'inactive') { try { mr.stop(); } catch { /* ignore */ } }
            }, 2600);
          };
          runChunk();
        } catch (e) {
          stopHandsFreeCall();
          showToast(`Call error: ${e.message}`, 'error');
        }
      },
    }, icon('phone', 20), h('span', 'Call Cam'));

    const listenBtn = h('button.cam-action-btn', {
      onclick: () => {
        haptic('light');
        muted = !muted;
        player.setMuted(muted);
        listenBtn.classList.toggle('active', !muted);
        listenBtn.replaceChildren(icon(muted ? 'mute' : 'music', 20), h('span', muted ? 'Listen' : 'Audio ON'));
      },
    }, icon('mute', 20), h('span', 'Listen'));

    const snapBtn = h('button.cam-action-btn', {
      onclick: async () => {
        haptic('medium');
        shutterEl.classList.add('flash');
        setTimeout(() => shutterEl.classList.remove('flash'), 220);
        try {
          const r = await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/snapshot`, { method: 'POST' });
          showToast(`Saved & downloading: ${r.filename}`, 'ok');
          // 1-tap direct save to phone/PC Downloads + saved in Album!
          const a = h('a', { href: withToken(r.url), download: r.filename });
          a.click();
        } catch (e) { showToast(e.message, 'error'); }
      },
    }, icon('camera', 20), h('span', 'Snapshot'));

    const playbackBtn = h('button.cam-action-btn', {
      onclick: () => {
        haptic('light');
        stopHandsFreeCall();
        state.focusedId = null;
        state.playbackCamId = cam.id;
        state.tab = 'playback';
        renderNav();
        loadTimeline(cam.id, fmtToday(0));
      },
    }, icon('history', 20), h('span', 'Playback'));

    // Continuous Siren Cycle toggle (loops until stopped or 60s safety timeout!)
    let sirenLoopOn = Boolean(cam.status?.sirenActive);
    const sirenBtn = h(`button.cam-action-btn.danger${sirenLoopOn ? '.recording' : ''}`, {
      onclick: async () => {
        haptic('error');
        try {
          if (!sirenLoopOn) {
            await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/siren-cycle`, {
              method: 'POST',
              body: JSON.stringify({ tone: curTone }),
            });
            sirenLoopOn = true;
            sirenBtn.classList.add('recording');
            sirenBtn.replaceChildren(icon('stop', 20), h('span', 'Stop Siren'));
            showToast(`Siren cycle active on ${cam.name} — tap Stop Siren to silence`, 'danger');
          } else {
            await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/siren-stop`, { method: 'POST' });
            sirenLoopOn = false;
            sirenBtn.classList.remove('recording');
            sirenBtn.replaceChildren(icon('siren', 20), h('span', 'Siren Cycle'));
            showToast(`Siren stopped on ${cam.name}`, 'ok');
          }
        } catch (e) { showToast(e.message, 'error'); }
      },
    }, icon(sirenLoopOn ? 'stop' : 'siren', 20), h('span', sirenLoopOn ? 'Stop Siren' : 'Siren Cycle'));

    // ---- Girafit 4-Tab Per-Camera Settings Panel (Picture & Quality / Detection & Zones / Schedule & Storage / Audio & Device) ----
    const hwBox = h('div.cam-hw-controls', h('div.cam-muted', 'Loading camera settings…'));
    let liveCfg = null;
    let sdFormatState = 'idle'; // 'idle' | 'confirm-reformat' | 'formatting'
    let sdFormatResetTimer = null;
    let sdFailSafeBusy = false;
    let sdEjectPaused = false;

    async function renderHwBox() {
      const applyCfg = async (patch, label) => {
        try {
          await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/config`, { method: 'POST', body: JSON.stringify(patch) });
          showToast(`${cam.name}: ${label}`, 'ok');
          liveCfg = await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/config`).catch(() => liveCfg);
          renderHwBox();
        } catch (e) { showToast(e.message, 'error'); }
      };

      const saveCamPatch = async (patch, label) => {
        try {
          const r = await apiJson('/api/cameras', { method: 'POST', body: JSON.stringify({ id: cam.id, ...patch }) });
          state.data = r.state;
          const updated = (state.data.cameras || []).find((c) => c.id === cam.id);
          if (updated) Object.assign(cam, updated);
          showToast(label, 'ok');
          renderHeader();
          renderHwBox();
        } catch (e) { showToast(e.message, 'error'); }
      };

      const subTabs = h('div.cam-subtabs',
        ...[
          ['picture', 'Picture & Quality'],
          ['detection', 'AI Detection & Zones'],
          ['schedule', 'Schedule & Storage'],
          ['device', 'Audio & Device'],
        ].map(([id, lbl]) =>
          h(`button.cam-subtab${settingsTab === id ? '.active' : ''}`, {
            onclick: () => { settingsTab = id; renderHwBox(); },
          }, lbl),
        ),
      );

      let bodyNode;
      if (settingsTab === 'picture') {
        const flipOn = Boolean(liveCfg?.image?.flip && liveCfg?.image?.mirror);
        const slowShutter = liveCfg?.isp?.slowShutter || 'high';
        const osdOn = Boolean(liveCfg?.osd?.enabled);
        const curSize = liveCfg?.video0?.size || '1920x1080';
        const curFps = Number(liveCfg?.video0?.fps || 25);
        const curBitrate = Number(liveCfg?.video0?.bitrate || 3072);
        const bright = liveCfg?.image?.luminance ?? 50;
        const contrast = liveCfg?.image?.contrast ?? 50;
        const sat = liveCfg?.image?.saturation ?? 50;

        const makeSlider = (lbl, val, field) => {
          const out = h('span.cam-zoom-lbl', `${val}`);
          const inp = h('input.cam-range', {
            type: 'range', min: '0', max: '100', value: String(val),
            oninput: () => { out.textContent = inp.value; },
            onchange: () => applyCfg({ image: { [field]: Number(inp.value) } }, `${lbl} = ${inp.value}`),
          });
          return h('div.cam-hw-row', h('span.cam-hw-lbl', lbl), inp, out);
        };

        bodyNode = h('div.cam-hw-panel',
          h('div.cam-hw-row',
            h('span.cam-hw-lbl', 'Recording Resolution'),
            h('div.cam-seg', ...[['1280x720', '720p HD'], ['1920x1080', '1080p Full HD'], ['2304x1296', '2K 3MP']].map(([sz, lbl]) =>
              h(`button.cam-seg-btn${curSize === sz ? '.active' : ''}`, {
                onclick: () => applyCfg({ video0: { size: sz } }, `Resolution ${lbl}`),
              }, lbl),
            )),
          ),
          h('div.cam-hw-row',
            h('span.cam-hw-lbl', 'Frame Rate & Bitrate'),
            h('div.cam-seg', ...[15, 20, 25].map((f) =>
              h(`button.cam-seg-btn${curFps === f ? '.active' : ''}`, {
                onclick: () => applyCfg({ video0: { fps: f } }, `${f} fps`),
              }, `${f} fps`),
            )),
            h('div.cam-seg', ...[[1536, '1.5M'], [3072, '3M'], [4096, '4M']].map(([br, lbl]) =>
              h(`button.cam-seg-btn${Math.abs(curBitrate - br) < 500 ? '.active' : ''}`, {
                onclick: () => applyCfg({ video0: { bitrate: br } }, `Bitrate ${lbl}`),
              }, lbl),
            )),
          ),
          h('div.cam-hw-row',
            h('span.cam-hw-lbl', 'Starlight Night Mode'),
            h('div.cam-seg', ...['off', 'low', 'medium', 'high'].map((lvl) =>
              h(`button.cam-seg-btn${slowShutter === lvl ? '.active' : ''}`, {
                onclick: () => applyCfg({ isp: { slowShutter: lvl } }, `Starlight ${lvl}`),
              }, lvl[0].toUpperCase() + lvl.slice(1)),
            )),
          ),
          h('div.cam-hw-grid',
            h(`button.cam-toggle-chip${flipOn ? '.on' : ''}`, {
              onclick: () => applyCfg({ image: { flip: !flipOn, mirror: !flipOn } }, !flipOn ? 'Rotated 180°' : 'Normal orientation'),
            }, icon('flip', 15), h('span', flipOn ? 'Rotate 180°: ON' : 'Rotate 180°: OFF')),
            h(`button.cam-toggle-chip${osdOn ? '.on' : ''}`, {
              onclick: () => applyCfg({ osd: { enabled: !osdOn } }, !osdOn ? 'Timestamp Overlay ON' : 'Timestamp Overlay OFF'),
            }, icon('clock', 15), h('span', osdOn ? 'Timestamp OSD: ON' : 'Timestamp OSD: OFF')),
          ),
          liveCfg ? makeSlider('Brightness', bright, 'luminance') : '',
          liveCfg ? makeSlider('Contrast', contrast, 'contrast') : '',
          liveCfg ? makeSlider('Saturation', sat, 'saturation') : '',
        );
      } else if (settingsTab === 'detection') {
        const zones = [...(cam.detectionZones || Array(48).fill(true))];
        const sens = cam.motionSensitivity || 'medium';
        const cool = cam.motionCooldownSec || 25;
        const dt = cam.detectTypes || { person: true, vehicle: true, pet: true, motion: true };
        const aiOn = Boolean(state.data?.capabilities?.aiDetector);

        const zoneGrid = h('div.cam-zone-grid',
          ...zones.map((active, idx) => h(`button.cam-zone-cell${active ? '.active' : ''}`, {
            type: 'button',
            onclick: (ev) => {
              zones[idx] = !zones[idx];
              ev.currentTarget.classList.toggle('active', zones[idx]);
            },
          })),
        );
        const zonePreview = h('div.cam-zone-wrap',
          cam.posterUrl ? h('img.cam-zone-bg', { src: withToken(cam.posterUrl), alt: '' }) : '',
          zoneGrid,
        );

        const toggleDetectType = (key, label) => saveCamPatch(
          { detectTypes: { ...dt, [key]: !dt[key] } },
          `${label} detection ${!dt[key] ? 'ON' : 'OFF'}`,
        );

        bodyNode = h('div.cam-hw-panel',
          h('div.cam-row-between',
            h('span.cam-hw-lbl', 'Local AI Detection Targets'),
            h(`span.cam-chip.${aiOn ? 'is-live' : 'connecting'}`, aiOn ? 'YOLOv8n Local AI Active' : 'AI Loading…'),
          ),
          h('div.cam-hw-grid',
            h(`button.cam-toggle-chip${dt.person ? '.on' : ''}`, { onclick: () => toggleDetectType('person', 'Person') }, icon('walk', 15), h('span', `Person: ${dt.person ? 'ON' : 'OFF'}`)),
            h(`button.cam-toggle-chip${dt.vehicle ? '.on' : ''}`, { onclick: () => toggleDetectType('vehicle', 'Vehicle') }, icon('compass', 15), h('span', `Vehicle: ${dt.vehicle ? 'ON' : 'OFF'}`)),
            h(`button.cam-toggle-chip${dt.pet ? '.on' : ''}`, { onclick: () => toggleDetectType('pet', 'Pet') }, icon('star', 15), h('span', `Pet: ${dt.pet ? 'ON' : 'OFF'}`)),
            h(`button.cam-toggle-chip${dt.motion ? '.on' : ''}`, { onclick: () => toggleDetectType('motion', 'Other Motion') }, icon('activity', 15), h('span', `Other Motion: ${dt.motion ? 'ON' : 'OFF'}`)),
            h('button.cam-btn.sm', {
              onclick: async () => {
                showToast('Running live AI + Zone scan on camera…');
                try {
                  const r = await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/test-ai`, { method: 'POST' });
                  showToast(r.result?.message || 'AI scan finished — check Events!', 'ok');
                } catch (e) { showToast(e.message, 'error'); }
              },
            }, icon('sparkles', 14), 'Test AI Now'),
          ),
          h('div.cam-hw-grid',
            h(`button.cam-toggle-chip${cam.motionEnabled ? '.on' : ''}`, {
              onclick: () => saveCamPatch({ motionEnabled: !cam.motionEnabled }, cam.motionEnabled ? 'Detection OFF' : 'Detection ON'),
            }, icon('bell', 15), h('span', cam.motionEnabled ? 'Detection: ON' : 'Detection: OFF')),
            h(`button.cam-toggle-chip${cam.notificationsEnabled ? '.on' : ''}`, {
              onclick: () => saveCamPatch({ notificationsEnabled: !cam.notificationsEnabled }, cam.notificationsEnabled ? 'Push Muted' : 'Push ON'),
            }, icon('phone', 15), h('span', cam.notificationsEnabled ? 'Push Notify: ON' : 'Push Notify: OFF')),
          ),
          h('div.cam-hw-row',
            h('span.cam-hw-lbl', 'Sensitivity'),
            h('div.cam-seg', ...['low', 'medium', 'high'].map((lvl) =>
              h(`button.cam-seg-btn${sens === lvl ? '.active' : ''}`, {
                onclick: async () => {
                  const sensVal = lvl === 'high' ? 4 : lvl === 'low' ? 1 : 2;
                  await saveCamPatch({ motionSensitivity: lvl }, `Sensitivity: ${lvl}`);
                  if (liveCfg) applyCfg({ motionDetect: { enabled: true, sensitivity: sensVal } }, `Camera sensitivity ${lvl}`);
                },
              }, lvl[0].toUpperCase() + lvl.slice(1)),
            )),
          ),
          h('div.cam-hw-row',
            h('span.cam-hw-lbl', 'Alert Cooldown'),
            h('div.cam-seg', ...[10, 25, 60, 300].map((sec) =>
              h(`button.cam-seg-btn${cool === sec ? '.active' : ''}`, {
                onclick: () => saveCamPatch({ motionCooldownSec: sec }, `Cooldown: ${sec}s`),
              }, sec >= 60 ? `${sec / 60}m` : `${sec}s`),
            )),
          ),
          h('div.cam-zone-head',
            h('span.cam-hw-lbl', 'Activity Zones (enforced on AI & motion — tap cells to mask out)'),
            h('div.cam-row-gap',
              h('button.cam-btn.sm', { onclick: () => { zones.fill(true); zoneGrid.querySelectorAll('.cam-zone-cell').forEach((c) => c.classList.add('active')); } }, 'Select All'),
              h('button.cam-btn.sm', { onclick: () => { zones.fill(false); zoneGrid.querySelectorAll('.cam-zone-cell').forEach((c) => c.classList.remove('active')); } }, 'Clear'),
              h('button.cam-btn.sm.primary', { onclick: () => saveCamPatch({ detectionZones: zones }, 'Saved & active detection zones!') }, 'Save Zones'),
            ),
          ),
          zonePreview,
        );
      } else if (settingsTab === 'schedule') {
        const recMode = cam.recordingMode || 'continuous';
        const sc = cam.schedule || { enabled: false, startTime: '22:00', endTime: '07:00', days: [0, 1, 2, 3, 4, 5, 6], applyToRecording: false };
        const daySet = new Set(sc.days || [0, 1, 2, 3, 4, 5, 6]);
        const sEn = h('input', { type: 'checkbox', checked: Boolean(sc.enabled) });
        const sRec = h('input', { type: 'checkbox', checked: Boolean(sc.applyToRecording) });
        const sStart = h('input.cam-input', { type: 'time', value: sc.startTime || '22:00' });
        const sEnd = h('input.cam-input', { type: 'time', value: sc.endTime || '07:00' });
        const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const dayChips = dayNames.map((dn, di) => h(`button.cam-filter-pill${daySet.has(di) ? '.active' : ''}`, {
          type: 'button',
          onclick: (ev) => {
            if (daySet.has(di)) daySet.delete(di); else daySet.add(di);
            ev.currentTarget.classList.toggle('active', daySet.has(di));
          },
        }, dn));

        const sd = cam.status?.sd || {};
        const sdEnabled = liveCfg ? Boolean(liveCfg?.records?.enabled) : Boolean(sd.recordsEnabled);
        const sdMode = liveCfg ? String(liveCfg?.records?.mode || 'continuous') : String(sd.recordsMode || 'continuous');
        const sdMaxUsage = Number(liveCfg?.records?.maxUsage || sd.recordsMaxUsage || 85);
        const sdSplit = Number(liveCfg?.records?.split || sd.recordsSplitMin || 2);
        const isFat32 = Boolean(sd.present && sd.mounted && sd.health === 'ok' && /^(vfat|fat32)$/i.test(sd.fs || ''));
        const sdProtected = Boolean(sd.mounted && sd.health === 'ok' && sdEnabled);
        const writtenMB = Number(cam.status?.recordsBytesWrittenMB || 0);
        const writtenFrags = Number(cam.status?.recordsFragmentsWritten || 0);

        const sdHealthText = !sd.checked
          ? 'Checking camera microSD status…'
          : !sd.present
            ? 'No microSD card detected in camera — insert a microSD card (and click Format SD if not FAT32) for power-outage recording.'
            : sd.health === 'ok'
              ? `${sd.model ? `${sd.model} · ` : ''}${String(sd.fs || 'vfat').toUpperCase()} · ${sd.usedGB} GB / ${sd.totalGB} GB used (${sd.availGB} GB free)${writtenMB > 0 ? ` · Actively writing (${writtenMB} MB / ${writtenFrags} frags)` : ''}${sd.lastSyncAt ? ` · Last outage sync: ${new Date(sd.lastSyncAt).toLocaleTimeString()} (+${sd.lastSyncedCount})` : ''}`
              : `microSD card detected (${sd.totalGB} GB), status: ${sd.health} — click Format SD (FAT32) below.`;

        const runSdOp = async (op, label, confirmMsg = '') => {
          if (confirmMsg && !confirm(confirmMsg)) return false;
          showToast(`${cam.name}: ${label}…`);
          try {
            const r = await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/sd/action`, {
              method: 'POST',
              body: JSON.stringify({ op, fs: 'vfat' }),
            });
            await refreshState(true);
            const updated = (state.data?.cameras || []).find((c) => c.id === cam.id);
            if (updated) Object.assign(cam, updated);
            showToast(`${cam.name}: ${label} complete${r.sd?.health ? ` (${r.sd.health})` : ''}`, 'ok');
            renderHwBox();
            return true;
          } catch (e) {
            showToast(e.message, 'error');
            return false;
          }
        };

        // Fail-Safe button color: Green when active & verified, Orange while enabling, Blue when off
        const failSafeSel = sdFailSafeBusy
          ? 'button.cam-btn.sm.state-orange'
          : sdProtected
            ? 'button.cam-btn.sm.state-green'
            : 'button.cam-btn.sm.primary';
        const failSafeLabel = sdFailSafeBusy
          ? 'Enabling Fail-Safe…'
          : sdProtected
            ? 'Fail-Safe Offline Recording: ON'
            : 'Enable Fail-Safe Offline Recording';

        // Format SD button color:
        // - Red ONLY when card is NOT FAT32
        // - Green when formatted as FAT32
        // - Orange when clicked to reformat (confirm arm) OR while formatting
        const fmtBtnSel = sdFormatState === 'formatting' || sdFormatState === 'confirm-reformat'
          ? 'button.cam-btn.sm.state-orange'
          : isFat32
            ? 'button.cam-btn.sm.state-green'
            : 'button.cam-btn.sm.state-red';
        const fmtBtnLabel = sdFormatState === 'formatting'
          ? (isFat32 ? 'Reformatting FAT32…' : 'Formatting FAT32…')
          : sdFormatState === 'confirm-reformat'
            ? 'Click Again to Reformat FAT32'
            : isFat32
              ? 'SD Format: FAT32 (Reformat)'
              : 'Format SD (Needs FAT32)';

        const doFormatClick = async () => {
          if (sdFormatState === 'formatting') return;
          // If already FAT32: 1st click turns button ORANGE to confirm reformat, 2nd click executes in ORANGE then turns GREEN!
          if (isFat32 && sdFormatState !== 'confirm-reformat') {
            sdFormatState = 'confirm-reformat';
            clearTimeout(sdFormatResetTimer);
            sdFormatResetTimer = setTimeout(() => {
              if (sdFormatState === 'confirm-reformat') { sdFormatState = 'idle'; renderHwBox(); }
            }, 10000);
            showToast('Reformat armed — click the orange button again within 10s to wipe & reformat FAT32', 'warn');
            renderHwBox();
            return;
          }
          clearTimeout(sdFormatResetTimer);
          sdFormatState = 'formatting';
          renderHwBox();
          try {
            const r = await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/sd/action`, {
              method: 'POST',
              body: JSON.stringify({ op: 'format', fs: 'vfat' }),
            });
            await refreshState(true);
            const updated = (state.data?.cameras || []).find((c) => c.id === cam.id);
            if (updated) Object.assign(cam, updated);
            sdFormatState = 'idle';
            showToast(`${cam.name}: FAT32 format & capacity check complete (${r.sd?.health || 'ok'})`, 'ok');
            renderHwBox();
          } catch (e) {
            sdFormatState = 'idle';
            showToast(e.message, 'error');
            renderHwBox();
          }
        };

        bodyNode = h('div.cam-hw-panel',
          h('div.cam-hw-row',
            h('span.cam-hw-lbl', 'PC NVR Recording Mode'),
            h('div.cam-seg', ...[['continuous', '24/7 Always'], ['motion', 'Motion Only'], ['off', 'Off']].map(([m, lbl]) =>
              h(`button.cam-seg-btn${recMode === m ? '.active' : ''}`, {
                onclick: () => saveCamPatch({ recordingMode: m }, `Recording mode: ${lbl}`),
              }, lbl),
            )),
          ),
          h('div.cam-subcard',
            h('div.cam-row-between',
              h('strong', 'Outage Fail-Safe: On-Camera microSD Recording'),
              h(`span.cam-chip.${sdProtected ? 'is-live' : sd.present ? 'connecting' : 'error'}`,
                sdProtected ? 'Fail-Safe Active (Survives PC & Wi-Fi Outage)' : sd.present ? `SD ${sd.health || 'Ready'}` : 'No microSD Inserted'),
            ),
            h('p.cam-muted', sdHealthText),
            sd.present && sd.totalGB > 0
              ? h('div.cam-storage-bar', h('div.cam-storage-fill', { style: { width: `${Math.min(100, sd.usedPct || 0)}%` } }))
              : '',
            h('p.cam-muted', 'Records 1-second power-loss-safe H.264 fMP4 directly onto the camera microSD card. Keeps recording if your PC shuts off or your Wi-Fi router loses power, then auto-syncs missing outage clips back to House Control when connection returns.'),
            h('div.cam-hw-grid',
              h(failSafeSel, {
                disabled: sdFailSafeBusy,
                onclick: async () => {
                  sdFailSafeBusy = true;
                  renderHwBox();
                  showToast(`Configuring Fail-Safe offline recording on ${cam.name}…`);
                  try {
                    await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/sd/failsafe`, {
                      method: 'POST',
                      body: JSON.stringify({ mode: sdMode === 'motion' ? 'motion' : 'continuous', splitMin: sdSplit, maxUsage: sdMaxUsage }),
                    });
                    liveCfg = await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/config`).catch(() => liveCfg);
                    await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/sd`).catch(() => {});
                    await refreshState(true);
                    const updated = (state.data?.cameras || []).find((c) => c.id === cam.id);
                    if (updated) Object.assign(cam, updated);
                    sdFailSafeBusy = false;
                    showToast(`${cam.name}: Fail-Safe offline recording verified ON!`, 'ok');
                    renderHwBox();
                  } catch (e) {
                    sdFailSafeBusy = false;
                    showToast(e.message, 'error');
                    renderHwBox();
                  }
                },
              }, icon(sdProtected ? 'check' : 'shield', 14), failSafeLabel),
              h(`button.cam-toggle-chip${sdEnabled ? '.on' : ''}`, {
                onclick: () => applyCfg({ records: { enabled: !sdEnabled, mode: sdMode, maxUsage: sdMaxUsage, split: sdSplit } }, !sdEnabled ? 'On-camera SD loop ON' : 'On-camera SD loop OFF'),
              }, icon('drive', 15), h('span', sdEnabled ? 'SD Loop Rec: ON' : 'SD Loop Rec: OFF')),
              h('button.cam-toggle-chip', {
                onclick: () => {
                  const nextMode = sdMode === 'motion' ? 'continuous' : 'motion';
                  applyCfg({ records: { enabled: true, mode: nextMode, maxUsage: sdMaxUsage } }, nextMode === 'continuous' ? 'SD Mode: 24/7 Always' : 'SD Mode: Motion Only');
                },
              }, h('span', sdMode === 'motion' ? 'SD Mode: Motion Only' : 'SD Mode: 24/7 Always')),
              h('button.cam-toggle-chip.on', {
                onclick: () => {
                  const nextMax = sdMaxUsage === 85 ? 90 : 85;
                  applyCfg({ records: { maxUsage: nextMax, purgeSeconds: 60 } }, `Auto-clear SD at ${nextMax}% full`);
                },
              }, h('span', `Auto-Clear SD at ${sdMaxUsage}%`)),
              h('button.cam-toggle-chip', {
                onclick: () => {
                  const nextSplit = sdSplit === 1 ? 2 : sdSplit === 2 ? 5 : 1;
                  applyCfg({ records: { split: nextSplit } }, `SD clip split: ${nextSplit} min`);
                },
              }, h('span', `Clip Split: ${sdSplit}m`)),
            ),
            h('div.cam-row-gap',
              h('button.cam-btn.sm', {
                onclick: async () => {
                  showToast(`Syncing missing outage clips from ${cam.name} microSD…`);
                  try {
                    const r = await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/sd/sync`, { method: 'POST', body: JSON.stringify({ maxDays: 3 }) });
                    showToast(r.synced > 0 ? `Synced ${r.synced} outage clip(s) to Playback timeline!` : (r.note || `Timeline already up to date (${r.checked || 0} clips checked)`), 'ok');
                    await refreshState(true);
                    renderHwBox();
                  } catch (e) { showToast(e.message, 'error'); }
                },
              }, icon('sync', 14), sd.syncing ? 'Syncing…' : 'Sync Outage Clips Now'),
              h('button.cam-btn.sm', {
                onclick: async () => {
                  await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/sd`).catch(() => {});
                  await refreshState(true);
                  const updated = (state.data?.cameras || []).find((c) => c.id === cam.id);
                  if (updated) Object.assign(cam, updated);
                  renderHwBox();
                  showToast('Refreshed microSD status');
                },
              }, icon('radar', 14), 'Check SD'),
              sd.present && !sd.mounted
                ? h('button.cam-btn.sm', { onclick: () => runSdOp('mount', 'Mount SD') }, 'Mount SD')
                : '',
              h(`button.cam-btn.sm${sdEjectPaused ? '.state-orange' : ''}`, {
                onclick: async () => {
                  const ok = await runSdOp('standdown', 'Pause SD for Safe Eject');
                  if (ok) { sdEjectPaused = true; renderHwBox(); }
                },
              }, sdEjectPaused ? 'SD Paused — Safe to Eject' : 'Safe Eject Pause'),
              h('button.cam-btn.sm', {
                onclick: async () => {
                  const ok = await runSdOp('resume', 'Resume SD Recording');
                  if (ok) { sdEjectPaused = false; renderHwBox(); }
                },
              }, 'Resume SD'),
              sd.present
                ? h(fmtBtnSel, {
                    disabled: sdFormatState === 'formatting',
                    onclick: doFormatClick,
                  }, icon(isFat32 && sdFormatState === 'idle' ? 'check' : 'drive', 14), fmtBtnLabel)
                : '',
              sdFormatState === 'confirm-reformat'
                ? h('button.cam-btn.sm', {
                    onclick: () => { clearTimeout(sdFormatResetTimer); sdFormatState = 'idle'; renderHwBox(); },
                  }, 'Cancel')
                : '',
            ),
          ),
          h('div.cam-subcard',
            h('strong', `Per-Camera Schedule (${cam.name})`),
            h('label.cam-check-row', sEn, h('span', 'Enable custom active schedule for this camera (unchecked = 24/7)')),
            h('div.cam-form-grid',
              h('label', 'Active From', sStart),
              h('label', 'Active Until', sEnd),
            ),
            h('div.cam-room-bar', ...dayChips),
            h('label.cam-check-row', sRec, h('span', 'Also apply this schedule to Recording (not just alerts)')),
            h('button.cam-btn.primary.sm', {
              onclick: () => saveCamPatch({
                schedule: { enabled: sEn.checked, startTime: sStart.value, endTime: sEnd.value, days: [...daySet].sort(), applyToRecording: sRec.checked },
              }, `Saved schedule for ${cam.name}`),
            }, icon('check', 14), 'Save Camera Schedule'),
          ),
        );
      } else {
        const vol = liveCfg?.audio?.outputVolume ?? cam.sirenVolume ?? 85;
        const micOn = liveCfg?.audio?.enabled !== false;
        const volVal = h('span.cam-zoom-lbl', `${vol}%`);
        const volRange = h('input.cam-range', {
          type: 'range', min: '0', max: '100', value: String(vol),
          oninput: () => { volVal.textContent = `${volRange.value}%`; },
          onchange: () => {
            saveCamPatch({ sirenVolume: Number(volRange.value) }, `Volume ${volRange.value}%`);
            if (liveCfg) applyCfg({ audio: { outputEnabled: true, outputVolume: Number(volRange.value) } }, `Speaker volume ${volRange.value}%`);
          },
        });

        bodyNode = h('div.cam-hw-panel',
          h('div.cam-hw-grid',
            h(`button.cam-toggle-chip${micOn ? '.on' : ''}`, {
              onclick: () => applyCfg({ audio: { enabled: !micOn } }, !micOn ? 'Audio Recording ON' : 'Audio Recording OFF'),
            }, icon('mic', 15), h('span', micOn ? 'Audio Recording (Mic): ON' : 'Audio Recording (Mic): OFF')),
            h(`button.cam-toggle-chip${cam.privacyMode ? '.warn' : ''}`, {
              onclick: () => saveCamPatch({ privacyMode: !cam.privacyMode }, cam.privacyMode ? 'Camera Awake' : 'Privacy Sleep ON'),
            }, icon(cam.privacyMode ? 'eyeOff' : 'eye', 15), h('span', cam.privacyMode ? 'Privacy Sleep: ON' : 'Privacy Sleep: OFF')),
            h('button.cam-toggle-chip', {
              onclick: async () => {
                try {
                  const tz = state.data?.settings?.timezone || 'America/Los_Angeles';
                  await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/timezone`, { method: 'POST', body: JSON.stringify({ timezone: tz }) });
                  showToast(`Synced timezone (${tz}) to ${cam.name}`, 'ok');
                } catch (e) { showToast(e.message, 'error'); }
              },
            }, icon('clock', 15), h('span', `Sync Timezone (${state.data?.settings?.timezone || 'Local'})`)),
            h('button.cam-toggle-chip', {
              onclick: async () => {
                if (!confirm(`Reboot ${cam.name}?`)) return;
                try { await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/reboot`, { method: 'POST' }); showToast(`Rebooting ${cam.name}…`, 'warn'); }
                catch (e) { showToast(e.message, 'error'); }
              },
            }, icon('rotate', 15), h('span', 'Reboot Camera')),
          ),
          h('div.cam-hw-row',
            h('span.cam-hw-lbl', 'Siren Sound'),
            h('div.cam-seg', ...[['police', 'Police Siren'], ['alarm', 'Buzzer'], ['chime', 'Door Chime']].map(([t, lbl]) =>
              h(`button.cam-seg-btn${curTone === t ? '.active' : ''}`, {
                onclick: () => { curTone = t; saveCamPatch({ sirenTone: t }, `Siren sound: ${lbl}`); },
              }, lbl),
            )),
            h('button.cam-btn.sm', {
              onclick: async () => {
                try { await apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/siren`, { method: 'POST', body: JSON.stringify({ tone: curTone }) }); showToast(`Played 1 burst (${curTone})`); }
                catch (e) { showToast(e.message, 'error'); }
              },
            }, 'Test 1 Burst'),
          ),
          h('div.cam-hw-row', h('span.cam-hw-lbl', 'Speaker Volume'), volRange, volVal),
          h('div.cam-hw-stats',
            h('span', `IP: ${cam.ip}`),
            cam.status?.wifiRssi != null ? h('span', `Wi-Fi: ${cam.status.wifiRssi} dBm (${cam.status.wifiBitrateMbps || '—'} Mbps)`) : '',
            cam.status?.ramFreeMB != null ? h('span', `Free RAM: ${cam.status.ramFreeMB} MB`) : '',
            h('span', `Uptime: ${fmtUptime(cam.status?.uptimeSec)}`),
            // In the hub's frame it opens in place (the hub's bar then shows the way back); a new window would trap the kiosk
            h('a.cam-link', { href: `http://${cam.ip}/`, target: inHubFrame ? '_self' : '_blank', rel: 'noopener' }, 'OpenIPC Admin ↗'),
          ),
        );
      }

      hwBox.replaceChildren(subTabs, bodyNode);
    }

    const view = h('div.cam-focus',
      h('div.cam-focus-top',
        h('button.cam-btn', { onclick: () => { stopHandsFreeCall(); state.focusedId = null; syncUrlState(); renderHeader(); renderMain(); } }, icon('back', 16), 'All Cameras'),
        h('div.cam-focus-title',
          h(`span.cam-dot.${cam.privacyMode ? 'privacy' : cam.status?.online ? 'is-live' : 'off'}`),
          h('strong', cam.name),
          cam.status?.recording ? h('span.cam-rec-pill', cam.status.recordingType === 'motion' ? 'MOTION REC' : 'REC') : '',
          sdStatusBadge(cam),
          wifiSignalEl(cam.status?.wifiRssi),
          transportChip,
        ),
        h('div.cam-row-gap', h('div.cam-seg', ...qualPills), h('div.cam-seg', ...modePills)),
      ),

      h('div.cam-focus-stage',
        player.wrap,
        shutterEl,
        cam.privacyMode
          ? h('div.cam-privacy-overlay', icon('eyeOff', 36), h('span', 'Privacy Sleep is ON'))
          : (!cam.hasPassword || cam.status?.authError)
            ? buildPasswordOverlay(cam)
            : '',
      ),

      h('div.cam-zoom-bar', icon('zoomOut', 15), zoomInput, icon('zoomIn', 15), zoomLabel, zoomResetBtn, h('span.cam-muted.hide-sm', 'Double-tap video to zoom')),
      h('div.cam-action-bar.seven', listenBtn, callBtn, talkBtn, snapBtn, clipBtn, playbackBtn, sirenBtn),
      hwBox,
    );

    activeCleanup = stopHandsFreeCall;
    mainEl.replaceChildren(view);
    if (!cam.privacyMode && cam.hasPassword && !cam.status?.authError) player.start(curMode, curQuality);
    Promise.all([
      apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/config`).catch(() => null),
      apiJson(`/api/cameras/${encodeURIComponent(cam.id)}/sd`).catch(() => null),
    ]).then(([c, sdRes]) => {
      liveCfg = (c && !c._offline) ? c : null;
      if (sdRes?.sd) {
        cam.status = { ...(cam.status || {}), sd: sdRes.sd };
      }
      renderHwBox();
    }).catch(() => renderHwBox());
  }

  // =========================================================================
  // TAB 2: PLAYBACK (Zoomable 24h / 6h / 1h Girafit Timeline + Clip Exporter)
  // =========================================================================
  function renderPlayback() {
    destroyPlayers();
    const cams = state.data?.cameras || [];
    if (!cams.length) {
      mainEl.replaceChildren(h('div.cam-empty', icon('history', 40), h('h3', 'No cameras configured')));
      return;
    }

    const camSel = h('select.cam-select', {
      onchange: () => loadTimeline(camSel.value, state.playbackDate),
    }, ...cams.map((c) => h('option', { value: c.id, selected: c.id === state.playbackCamId }, c.name)));

    const dateInput = h('input.cam-date-input', {
      type: 'date', value: state.playbackDate,
      onchange: () => loadTimeline(state.playbackCamId, dateInput.value),
    });

    const tl = state.playbackTimeline;
    const segs = tl?.segments || [];
    const evts = tl?.events || [];
    const availDates = tl?.availableDates || [];

    const datePills = availDates.slice(0, 7).map((d) =>
      h(`button.cam-filter-pill${state.playbackDate === d ? '.active' : ''}`, {
        onclick: () => loadTimeline(state.playbackCamId, d),
      }, h('span.cam-dot.is-live'), d === fmtToday(0) ? 'Today' : d === fmtToday(-1) ? 'Yesterday' : d),
    );

    const videoEl = h('video.cam-pb-video', { controls: true, playsInline: true });
    videoEl.playsInline = true;
    const curLabel = h('span.cam-pb-cur', segs.length ? 'Select a point on the timeline' : 'No recordings for this date yet');
    const dlLink = h('a.cam-btn', { hidden: true, download: '' }, icon('download', 15), 'Download 1m');

    // Window range for 24h / 6h / 1h zoom
    const winSec = state.playbackZoomHrs * 3600;
    const winStart = state.playbackZoomHrs >= 24
      ? 0
      : Math.max(0, Math.min(86400 - winSec, Math.floor(state.playbackCenterSec - winSec / 2)));
    const winEnd = winStart + winSec;

    const playhead = h('div.cam-tl-head');
    const hoverTip = h('div.cam-tl-tip', { hidden: true });

    function playSeg(idx, offsetSec = 0) {
      if (idx < 0 || idx >= segs.length) return;
      state.playbackSegIdx = idx;
      const seg = segs[idx];
      videoEl.src = withToken(seg.url);
      videoEl.playbackRate = state.playbackSpeed;
      curLabel.textContent = `${state.playbackDate} · ${fmtTimeSec(seg.startSec)} (${fmtBytes(seg.sizeBytes)})`;
      dlLink.href = withToken(seg.downloadUrl);
      dlLink.hidden = false;
      videoEl.onloadedmetadata = () => {
        if (offsetSec > 0 && offsetSec < videoEl.duration) videoEl.currentTime = offsetSec;
        videoEl.playbackRate = state.playbackSpeed;
        videoEl.play().catch(() => {});
      };
      videoEl.onended = () => {
        if (state.playbackSegIdx + 1 < segs.length) playSeg(state.playbackSegIdx + 1, 0);
      };
    }

    function seekToSec(targetSec) {
      if (!segs.length) return;
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < segs.length; i++) {
        const start = segs[i].startSec;
        const end = start + segs[i].durationSec;
        if (targetSec >= start && targetSec <= end) { playSeg(i, targetSec - start); return; }
        const d = Math.abs(start - targetSec);
        if (d < bestDist) { bestDist = d; bestIdx = i; }
      }
      playSeg(bestIdx, 0);
    }

    // Build zoomable timeline track
    const track = h('div.cam-timeline-track');
    for (const s of segs) {
      const sEnd = s.startSec + s.durationSec;
      if (sEnd < winStart || s.startSec > winEnd) continue;
      const leftPct = Math.max(0, ((s.startSec - winStart) / winSec) * 100);
      const rightPct = Math.min(100, ((sEnd - winStart) / winSec) * 100);
      track.append(h('div.cam-tl-block', {
        style: { left: `${leftPct}%`, width: `${Math.max(0.28, rightPct - leftPct)}%` },
      }));
    }
    for (const e of evts) {
      const sec = e.secOfDay || 0;
      if (sec < winStart || sec > winEnd) continue;
      track.append(h('div.cam-tl-event', {
        style: { left: `${((sec - winStart) / winSec) * 100}%` },
        title: `${e.time} — ${e.message}`,
      }));
    }
    track.append(playhead, hoverTip);

    const calcSecFromX = (clientX) => {
      const rect = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return { ratio, sec: Math.floor(winStart + ratio * winSec) };
    };
    track.addEventListener('pointermove', (ev) => {
      const { ratio, sec } = calcSecFromX(ev.clientX);
      hoverTip.hidden = false;
      hoverTip.style.left = `${ratio * 100}%`;
      hoverTip.textContent = fmtTimeSec(sec);
    });
    track.addEventListener('pointerleave', () => { hoverTip.hidden = true; });
    track.addEventListener('click', (ev) => {
      const { ratio, sec } = calcSecFromX(ev.clientX);
      playhead.style.left = `${ratio * 100}%`;
      state.playbackCenterSec = sec;
      seekToSec(sec);
    });

    videoEl.addEventListener('timeupdate', () => {
      const seg = segs[state.playbackSegIdx];
      if (!seg) return;
      const curSec = seg.startSec + (videoEl.currentTime || 0);
      state.playbackCenterSec = curSec;
      if (curSec >= winStart && curSec <= winEnd) {
        playhead.style.left = `${((curSec - winStart) / winSec) * 100}%`;
      }
      curLabel.textContent = `${state.playbackDate} · ${fmtTimeSec(curSec)}`;
    });

    // Hour labels for current zoom window
    const ticks = 6;
    const hourMarks = h('div.cam-tl-hours', ...Array.from({ length: ticks + 1 }, (_, i) =>
      h('span', fmtTimeSec(winStart + (winSec * i) / ticks).slice(0, 5)),
    ));

    const zoomPills = [24, 6, 1].map((hrs) =>
      h(`button.cam-seg-btn${state.playbackZoomHrs === hrs ? '.active' : ''}`, {
        onclick: () => { state.playbackZoomHrs = hrs; renderPlayback(); },
      }, `${hrs}h`),
    );

    const speedBtns = [0.5, 1, 2, 4, 8].map((spd) =>
      h(`button.cam-seg-btn${state.playbackSpeed === spd ? '.active' : ''}`, {
        onclick: () => {
          state.playbackSpeed = spd;
          videoEl.playbackRate = spd;
          speedBtns.forEach((b, i) => b.classList.toggle('active', [0.5, 1, 2, 4, 8][i] === spd));
        },
      }, `${spd}x`),
    );

    const jumpEvent = (dir) => {
      if (!evts.length) { showToast('No motion events on this date'); return; }
      const cur = state.playbackCenterSec;
      const target = dir > 0
        ? (evts.find((e) => e.secOfDay > cur + 2) || evts[0])
        : ([...evts].reverse().find((e) => e.secOfDay < cur - 2) || evts[evts.length - 1]);
      state.playbackCenterSec = target.secOfDay;
      seekToSec(Math.max(0, target.secOfDay - 3));
      showToast(`Jumped to ${target.time} (${target.kind})`);
    };

    const exportBtn = h('button.cam-btn', {
      title: 'Merge next 3 minutes from current segment into a downloadable MP4 clip',
      onclick: async () => {
        const seg = segs[state.playbackSegIdx];
        if (!seg) return;
        exportBtn.disabled = true;
        exportBtn.textContent = 'Exporting…';
        try {
          const r = await apiJson(`/api/cameras/${encodeURIComponent(state.playbackCamId)}/export`, {
            method: 'POST',
            body: JSON.stringify({ date: state.playbackDate, startFile: seg.file, minutes: 3 }),
          });
          showToast(`Exported ${r.segmentsMerged}m clip to Album!`, 'ok');
          const a = h('a', { href: withToken(r.url), download: r.filename });
          a.click();
        } catch (e) { showToast(e.message, 'error'); }
        exportBtn.disabled = false;
        exportBtn.replaceChildren(icon('film', 15), h('span', 'Export 3m Clip'));
      },
    }, icon('film', 15), h('span', 'Export 3m Clip'));

    const sourcePills = [['nvr', 'PC NVR (Auto-Synced)'], ['sd', 'Camera microSD']].map(([src, lbl]) =>
      h(`button.cam-seg-btn${state.playbackSource === src ? '.active' : ''}`, {
        onclick: () => loadTimeline(state.playbackCamId, state.playbackDate, src),
      }, lbl),
    );

    const syncSdBtn = h('button.cam-btn', {
      title: 'Pull any missing outage recordings from this camera microSD into PC NVR',
      onclick: async () => {
        showToast('Syncing missing outage clips from camera microSD…');
        try {
          const r = await apiJson(`/api/cameras/${encodeURIComponent(state.playbackCamId)}/sd/sync`, { method: 'POST', body: JSON.stringify({ maxDays: 3 }) });
          showToast(r.synced > 0 ? `Synced ${r.synced} outage clip(s)!` : (r.note || 'Timeline already up to date'), 'ok');
          loadTimeline(state.playbackCamId, state.playbackDate, state.playbackSource);
        } catch (e) { showToast(e.message, 'error'); }
      },
    }, icon('drive', 15), 'Sync SD');

    const view = h('div.cam-playback',
      h('div.cam-pb-toolbar',
        camSel,
        h('div.cam-seg', ...sourcePills),
        dateInput,
        h('div.cam-row-gap',
          syncSdBtn,
          h('button.cam-btn', { onclick: () => loadTimeline(state.playbackCamId, state.playbackDate, state.playbackSource) }, icon('sync', 15), 'Refresh'),
        ),
      ),
      availDates.length ? h('div.cam-room-bar', ...datePills) : '',
      h('div.cam-pb-stage',
        segs.length
          ? videoEl
          : h('div.cam-empty',
              icon('drive', 36),
              h('h3', state.playbackSource === 'sd' ? 'No microSD recordings for this date' : 'No recordings for this date yet'),
              h('p', state.playbackSource === 'sd'
                ? (tl?.sdError || 'Insert a FAT32 microSD card into the camera and click "Enable Fail-Safe Offline Recording" in the camera’s Schedule & Storage tab.')
                : 'Continuous 1-minute MP4s and auto-synced outage recordings from each camera’s microSD appear here automatically.'),
            ),
      ),
      h('div.cam-pb-controls',
        h('div.cam-pb-left',
          h('button.cam-btn.sm', { onclick: () => jumpEvent(-1) }, '← Prev Event'),
          h('button.cam-btn.sm', { onclick: () => { videoEl.currentTime = Math.max(0, videoEl.currentTime - 15); } }, '-15s'),
          h('button.cam-btn.sm', { onclick: () => { videoEl.currentTime = Math.min(videoEl.duration || 60, videoEl.currentTime + 15); } }, '+15s'),
          h('button.cam-btn.sm', { onclick: () => jumpEvent(1) }, 'Next Event →'),
          h('div.cam-seg', ...speedBtns),
        ),
        curLabel,
        h('div.cam-row-gap', dlLink, (segs.length && state.playbackSource === 'nvr') ? exportBtn : ''),
      ),
      h('div.cam-timeline-card',
        h('div.cam-row-between',
          h('div.cam-tl-legend',
            h('span', h('i.leg-rec'), `Continuous (${segs.length} clips)`),
            h('span', h('i.leg-evt'), `Events (${evts.length})`),
          ),
          h('div.cam-row-gap', h('span.cam-muted', 'Zoom:'), h('div.cam-seg', ...zoomPills)),
        ),
        track,
        hourMarks,
      ),
    );

    mainEl.replaceChildren(view);
    if (segs.length) playSeg(state.playbackSegIdx >= 0 ? state.playbackSegIdx : segs.length - 1, 0);
  }

  // =========================================================================
  // TAB 3: EVENTS & ALERTS CENTER (Grouped by Date + Filter + Lightbox)
  // =========================================================================
  function renderEvents() {
    destroyPlayers();
    const cams = state.data?.cameras || [];
    const evts = state.events || [];

    const camFilter = h('select.cam-select', {
      onchange: () => { state.eventCamFilter = camFilter.value; loadEvents(); },
    }, h('option', { value: 'all', selected: state.eventCamFilter === 'all' }, 'All Cameras'),
    ...cams.map((c) => h('option', { value: c.id, selected: state.eventCamFilter === c.id }, c.name)));

    const kindPills = [
      ['all', 'All'], ['person', 'Person'], ['vehicle', 'Vehicle'], ['pet', 'Pet'],
      ['motion', 'Motion'], ['siren', 'Siren'], ['offline', 'Offline'],
    ].map(([k, lbl]) =>
      h(`button.cam-seg-btn${state.eventKindFilter === k ? '.active' : ''}`, {
        onclick: () => { state.eventKindFilter = k; loadEvents(); },
      }, lbl),
    );

    const topBar = h('div.cam-events-toolbar',
      h('div.cam-events-row1',
        camFilter,
        h('button.cam-btn.sm', {
          onclick: async () => {
            await apiJson('/api/cameras/events/mark-read', { method: 'POST' });
            await refreshState(true);
            await loadEvents();
            showToast('All events marked read', 'ok');
          },
        }, icon('checkAll', 14), 'Mark Read'),
        h('button.cam-btn.sm', {
          onclick: async () => {
            if (!confirm('Clear all event history?')) return;
            await apiJson('/api/cameras/events/clear', { method: 'POST' });
            await refreshState(true);
            await loadEvents();
          },
        }, icon('trash', 14), 'Clear'),
      ),
      h('div.cam-seg.cam-seg-scroll', ...kindPills),
    );

    if (!evts.length) {
      mainEl.replaceChildren(h('div.cam-events-wrap', topBar,
        h('div.cam-empty', icon('bell', 40), h('h3', 'No matching events'), h('p', 'Motion, siren, and offline alerts appear here with instant snapshot previews.')),
      ));
      return;
    }

    // Group events by date (Today / Yesterday / YYYY-MM-DD)
    const groups = new Map();
    for (const e of evts) {
      const k = e.date || 'Recent';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(e);
    }

    const sections = [];
    for (const [dateKey, list] of groups.entries()) {
      const niceDate = dateKey === fmtToday(0) ? 'Today' : dateKey === fmtToday(-1) ? 'Yesterday' : dateKey;
      sections.push(h('div.cam-date-group',
        h('h4.cam-group-title', `${niceDate} (${list.length})`),
        h('div.cam-events-grid', ...list.map((e) =>
          h(`article.cam-event-card${e.seen ? '' : '.unread'}`,
            e.snapshotUrl
              ? h('img.cam-evt-thumb', {
                  src: withToken(e.snapshotUrl), alt: e.message, loading: 'lazy',
                  onclick: () => openLightbox(h('div.cam-lb-body',
                    h('img.cam-lb-img', { src: withToken(e.snapshotUrl) }),
                    h('div.cam-lb-bar', h('strong', `${e.cameraName} · ${e.date} ${e.time}`),
                      h('button.cam-btn.primary', {
                        onclick: () => {
                          lightboxEl.hidden = true;
                          state.playbackCamId = e.cameraId;
                          state.playbackDate = e.date;
                          state.tab = 'playback';
                          renderNav();
                          loadTimeline(e.cameraId, e.date);
                        },
                      }, icon('play', 14), 'Jump to Timeline')),
                  )),
                })
              : h('div.cam-evt-thumb.placeholder', icon(e.kind === 'siren' ? 'siren' : e.kind === 'offline' ? 'alert' : 'camera', 26)),
            h('div.cam-evt-body',
              h('div.cam-evt-head',
                h(`span.cam-chip.${e.kind === 'siren' ? 'error' : e.kind === 'offline' ? 'connecting' : 'is-live'}`, e.kind.toUpperCase()),
                h('strong', e.cameraName),
                h('span.cam-muted', e.time),
              ),
              h('p.cam-evt-msg', e.message),
              h('div.cam-row-gap',
                h('button.cam-btn.sm', {
                  onclick: () => {
                    state.playbackCamId = e.cameraId;
                    state.playbackDate = e.date;
                    state.tab = 'playback';
                    renderNav();
                    loadTimeline(e.cameraId, e.date);
                  },
                }, icon('play', 14), 'Watch Playback'),
                e.snapshotUrl ? h('a.cam-btn.sm', { href: withToken(e.snapshotUrl), download: `${e.cameraId}_${e.date}.jpg` }, icon('download', 14), 'Photo') : '',
              ),
            ),
          ),
        )),
      ));
    }

    mainEl.replaceChildren(h('div.cam-events-wrap', topBar, ...sections));
  }

  // =========================================================================
  // TAB 4: ALBUM (Saved Snapshots & Recorded Live Clips — Girafit Album!)
  // =========================================================================
  function renderAlbum() {
    destroyPlayers();
    const items = (state.albumItems || []).filter((it) => state.albumFilter === 'all' || it.kind === state.albumFilter);
    const pills = [['all', 'All'], ['photo', 'Snapshots'], ['video', 'Video Clips']].map(([k, lbl]) =>
      h(`button.cam-seg-btn${state.albumFilter === k ? '.active' : ''}`, {
        onclick: () => { state.albumFilter = k; renderAlbum(); },
      }, lbl),
    );

    const topBar = h('div.cam-pb-toolbar',
      h('strong', `Saved Album (${items.length})`),
      h('div.cam-row-gap', h('div.cam-seg', ...pills), h('button.cam-btn', { onclick: () => loadAlbum() }, icon('sync', 15), 'Refresh')),
    );

    if (!items.length) {
      mainEl.replaceChildren(h('div.cam-events-wrap', topBar,
        h('div.cam-empty', icon('image', 40), h('h3', 'Your Album is empty'),
          h('p', 'Tap Snapshot or Record on any camera, or Export a clip from Playback — all saved photos and videos appear here.')),
      ));
      return;
    }

    const grid = h('div.cam-events-grid', ...items.map((it) =>
      h('article.cam-event-card',
        it.kind === 'photo'
          ? h('img.cam-evt-thumb', {
              src: withToken(it.url), alt: it.filename, loading: 'lazy',
              onclick: () => openLightbox(h('img.cam-lb-img', { src: withToken(it.url) })),
            })
          : h('video.cam-evt-thumb', { src: withToken(it.url), controls: true, preload: 'metadata' }),
        h('div.cam-evt-body',
          h('div.cam-evt-head',
            h(`span.cam-chip.${it.kind === 'video' ? 'is-live' : 'connecting'}`, it.kind === 'video' ? 'MP4 CLIP' : 'PHOTO'),
            h('strong', it.cameraName),
            h('span.cam-muted', fmtBytes(it.sizeBytes)),
          ),
          h('p.cam-evt-msg', it.filename),
          h('div.cam-row-gap',
            h('a.cam-btn.sm.primary', { href: withToken(it.downloadUrl), download: it.filename }, icon('download', 14), 'Download'),
            h('button.cam-btn.sm.danger', {
              onclick: async () => {
                await apiJson(`/api/cameras/album/${it.kind}/${encodeURIComponent(it.cameraId)}/${encodeURIComponent(it.filename)}`, { method: 'DELETE' });
                showToast('Deleted from Album');
                loadAlbum();
              },
            }, icon('trash', 14), 'Delete'),
          ),
        ),
      ),
    ));

    mainEl.replaceChildren(h('div.cam-events-wrap', topBar, grid));
  }

  // =========================================================================
  // TAB 5: MANAGE, SCHEDULE, PUSH ALERTS & KIN / HOME-HUB INTEGRATION STUDIO
  // =========================================================================
  function renderManage() {
    destroyPlayers();
    const d = state.data || {};
    const cams = d.cameras || [];
    const settings = d.settings || {};

    // Family / Admin PIN Guard (lets wife/family freely use Live/Playback/Events/Album/Call while protecting Manage)
    if (settings.hasManagePin && !state.manageUnlocked) {
      const pinIn = h('input.cam-input', { type: 'password', inputMode: 'numeric', placeholder: 'Enter Admin PIN…' });
      const errEl = h('div.cam-test-out');
      mainEl.replaceChildren(h('div.cam-empty',
        icon('lock', 38),
        h('h3', 'Manage Tab Protected'),
        h('p', 'Live View, Playback, Events, Album, Call, and Siren remain unlocked for everyone. Enter Admin PIN to edit camera settings.'),
        h('div.cam-pw-row', pinIn, h('button.cam-btn.primary', {
          onclick: async () => {
            const r = await apiJson('/api/cameras/verify-pin', { method: 'POST', body: JSON.stringify({ pin: pinIn.value }) });
            if (r.ok) { state.manageUnlocked = true; renderManage(); }
            else errEl.textContent = 'Incorrect PIN';
          },
        }, 'Unlock')),
        errEl,
      ));
      return;
    }

    const sched = settings.armSchedule || { enabled: false, mode: 'always', startTime: '22:00', endTime: '07:00' };
    const storage = d.storage || { usedGB: 0, maxGB: 50, retentionDays: 7, fileCount: 0 };
    const remote = d.remote || { lanIp: location.hostname, tailscaleIp: '', tailscaleActive: false };
    const timezones = d.timezones || [{ name: 'America/Los_Angeles', label: 'Pacific Time (Los Angeles)' }];
    const backendPort = window.__HOUSE_BOOT__?.lan?.port || 5200;
    const lanBase = `http://${remote.lanIp}:${backendPort}`;
    const homeCamUrl = `${lanBase}/cameras`;
    const publicBaseClean = String(settings.publicBaseUrl || '').trim().replace(/\/+$/, '');
    const remoteCamUrl = publicBaseClean
      ? `${publicBaseClean}/cameras`
      : (remote.tailscaleActive ? `http://${remote.tailscaleIp}:${backendPort}/cameras` : '');
    const remoteIsHttps = remoteCamUrl.startsWith('https://');

    // 1. Cameras List + Auto-Scan + Reorder
    const scanBtn = h('button.cam-btn.primary', {
      onclick: async () => {
        scanBtn.disabled = true;
        scanBtn.textContent = 'Scanning LAN…';
        try {
          const r = await apiJson('/api/cameras/scan', { method: 'POST' });
          state.scanResults = r.found || [];
          renderMain();
        } catch (e) { showToast(e.message, 'error'); }
      },
    }, icon('radar', 15), 'Auto-Scan Girafit W150s');

    const moveCam = async (idx, delta) => {
      const order = cams.map((c) => c.id);
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= order.length) return;
      [order[idx], order[nextIdx]] = [order[nextIdx], order[idx]];
      state.data = await apiJson('/api/cameras/reorder', { method: 'POST', body: JSON.stringify({ order }) });
      renderMain();
    };

    const camListCard = h('div.cam-card',
      h('div.cam-card-head', h('h3', `Configured Cameras (${cams.length})`), scanBtn),
      state.scanResults ? h('div.cam-scan-list', ...state.scanResults.map((s) =>
        h('div.cam-list-row',
          h('div', h('strong', s.ip), h('span.cam-muted', ` · ${s.mac} · `), h(`span.cam-chip.${s.openipc ? 'is-live' : 'connecting'}`, s.firmware)),
          s.openipc && !s.alreadyAdded
            ? h('button.cam-btn.sm.primary', {
                onclick: () => { state.editingCam = { name: `W150 (${s.ip.split('.').pop()})`, ip: s.ip, mac: s.mac, username: 'root' }; renderMain(); },
              }, icon('plus', 14), 'Add')
            : h('span.cam-muted', s.alreadyAdded ? 'Added' : 'Flash OpenIPC first'),
        ),
      )) : '',
      ...cams.map((c, idx) => h('div.cam-list-row',
        h('div.cam-row-gap',
          h(`span.cam-dot.${c.status?.online ? 'is-live' : 'off'}`),
          h('strong', c.name),
          c.room ? h('span.cam-room-tag', fmtRoom(c.room)) : '',
          sdStatusBadge(c),
          h('span.cam-muted', `${c.ip} · ${c.hasPassword ? (c.status?.recording ? 'Recording 24/7' : 'Ready') : 'Needs password'}`),
        ),
        h('div.cam-row-gap',
          idx > 0 ? h('button.cam-btn.sm', { onclick: () => moveCam(idx, -1), title: 'Move up' }, '↑') : '',
          idx < cams.length - 1 ? h('button.cam-btn.sm', { onclick: () => moveCam(idx, 1), title: 'Move down' }, '↓') : '',
          h('button.cam-btn.sm', { onclick: () => { state.editingCam = c; renderMain(); } }, 'Edit'),
          h('button.cam-btn.sm.danger', {
            onclick: async () => {
              if (!confirm(`Remove ${c.name}? Saved recordings stay in .house-data/recordings.`)) return;
              const r = await apiJson(`/api/cameras/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
              state.data = r.state;
              renderHeader();
              renderMain();
            },
          }, icon('trash', 14)),
        ),
      )),
    );

    // 2. Add / Edit Camera Form
    const ed = state.editingCam || { name: '', room: '', ip: '', mac: '', username: 'root', password: '' };
    const fName = h('input.cam-input', { placeholder: 'e.g. Front Window', value: ed.name || '' });
    const fRoom = h('input.cam-input', { placeholder: 'e.g. Living Room', value: ed.room || '' });
    const fIp = h('input.cam-input', { placeholder: '192.168.4.155', value: ed.ip || '' });
    const fUser = h('input.cam-input', { placeholder: 'root', value: ed.username || 'root' });
    const fPass = h('input.cam-input', { type: 'password', placeholder: ed.id ? '(leave blank to keep)' : 'Camera root password' });
    const testOut = h('div.cam-test-out');

    const camForm = h('div.cam-card',
      h('h3', ed.id ? `Edit Camera: ${ed.name}` : 'Add OpenIPC / RTSP Camera'),
      h('div.cam-form-grid',
        h('label', 'Camera Name', fName),
        h('label', 'Room / Group', fRoom),
        h('label', 'Camera IP', fIp),
        h('label', 'Username', fUser),
        h('label', 'Password', fPass),
      ),
      testOut,
      h('div.cam-row-gap',
        h('button.cam-btn', {
          onclick: async () => {
            testOut.textContent = 'Testing connection…';
            try {
              const r = await apiJson('/api/cameras/test', {
                method: 'POST', body: JSON.stringify({ ip: fIp.value, username: fUser.value, password: fPass.value }),
              });
              testOut.textContent = r.authOk
                ? `Connected! OpenIPC=${r.openipc ? 'Yes' : 'RTSP'} · Snapshot ${fmtBytes(r.snapshotBytes || 0)} · Wi-Fi ${r.wifiRssi ?? '—'} dBm`
                : `Online=${r.online} · ${r.error || 'Auth check failed'}`;
            } catch (e) { testOut.textContent = e.message; }
          },
        }, icon('wifi', 15), 'Test Connection'),
        h('button.cam-btn.primary', {
          onclick: async () => {
            try {
              const r = await apiJson('/api/cameras', {
                method: 'POST',
                body: JSON.stringify({
                  id: ed.id || undefined,
                  name: fName.value || `Camera ${fIp.value}`,
                  room: fRoom.value,
                  ip: fIp.value,
                  mac: ed.mac || '',
                  username: fUser.value || 'root',
                  password: fPass.value,
                }),
              });
              state.data = r.state;
              state.editingCam = null;
              showToast(`Saved ${r.camera.name}`, 'ok');
              renderHeader();
              renderMain();
            } catch (e) { showToast(e.message, 'error'); }
          },
        }, icon('check', 15), ed.id ? 'Update Camera' : 'Save Camera'),
        ed.id ? h('button.cam-btn', { onclick: () => { state.editingCam = null; renderMain(); } }, 'Cancel') : '',
      ),
    );

    // 3. Kin & Home Hub Dashboard Integration Studio!
    const copyText = (txt, label) => {
      navigator.clipboard?.writeText(txt).then(() => showToast(`Copied ${label}!`, 'ok')).catch(() => showToast(txt));
    };
    const previewThemes = [
      ['midnight', 'Home Hub Midnight'],
      ['lilac', 'Home Hub Lilac'],
      ['rose', 'Home Hub Rose'],
      ['kin-light', 'Kin Light'],
      ['kin-dark', 'Kin Dark'],
    ];
    const pubInput = h('input.cam-input', {
      placeholder: 'Optional HTTPS URL (Tailscale HTTPS / Cloudflare Tunnel, e.g. https://cams.yourdomain.com)',
      value: settings.publicBaseUrl || '',
    });
    const reqTokChk = h('input', { type: 'checkbox', checked: Boolean(settings.requireTokenForExternal) });
    const embedUrl = `${settings.publicBaseUrl || lanBase}/?mode=cameras&embed=1&theme=${state.previewTheme}${settings.requireTokenForExternal ? `&token=${settings.integrationToken}` : ''}`;

    const kinCard = h('div.cam-card.kin-card',
      h('div.cam-card-head',
        h('h3', 'Kin App & Home Hub Dashboard Integration'),
        h('span.cam-chip.is-live', 'CORS + Private Network + Embed Ready'),
      ),
      h('p.cam-muted', 'Embed live cameras directly inside your Kin dashboard (kin.valentinnocruz.workers.dev) and your Surface Pro 7 Home Hub (GridStack widget), or poll the JSON/SSE API.'),
      h('div.cam-integration-links',
        ...[
          ['Home Hub App URL (BUILT_IN_APPS)', homeCamUrl],
          ['Home Hub / Kin Iframe Embed URL', embedUrl],
          ['Live Summary JSON API', `${lanBase}/api/v1/integration/summary`],
          ['Integration Manifest JSON', `${lanBase}/api/v1/integration/manifest`],
          ['Real Lights API (for home-hub lights.ts)', `${lanBase}/api/v1/integration/lights`],
        ].map(([lbl, u]) => h('div.cam-copy-row',
          h('div.cam-copy-meta', h('span.cam-muted', lbl), h('code', u)),
          h('button.cam-btn.sm', { onclick: () => copyText(u, lbl) }, icon('copy', 14), 'Copy'),
        )),
      ),
      h('div.cam-hw-row',
        h('span.cam-hw-lbl', 'Embed Theme Preview'),
        h('div.cam-seg', ...previewThemes.map(([id, lbl]) =>
          h(`button.cam-seg-btn${state.previewTheme === id ? '.active' : ''}`, {
            onclick: () => { state.previewTheme = id; renderMain(); },
          }, lbl),
        )),
      ),
      h('iframe.cam-embed-preview', {
        src: `/?mode=cameras&embed=1&theme=${state.previewTheme}&cols=2`,
        title: 'Kin & Home Hub Embed Preview',
      }),
      h('div.cam-form-grid',
        h('label', 'Public HTTPS Tunnel URL (needed for HTTPS Kin when away from home)', pubInput),
        h('label', 'External API Security Token',
          h('div.cam-row-gap',
            h('code.cam-tok-box', settings.integrationToken || '—'),
            h('button.cam-btn.sm', { onclick: () => copyText(settings.integrationToken || '', 'API Token') }, icon('copy', 14)),
            h('button.cam-btn.sm', {
              onclick: async () => {
                state.data = await apiJson('/api/cameras/settings', { method: 'POST', body: JSON.stringify({ regenerateToken: true }) });
                showToast('Generated new integration token', 'warn');
                renderMain();
              },
            }, icon('rotate', 14)),
          ),
        ),
      ),
      h('label.cam-check-row', reqTokChk, h('span', 'Require X-House-Token / ?token= for non-LAN external connections (recommended for Cloudflare Tunnel)')),
      h('div.cam-row-gap',
        h('button.cam-btn.primary', {
          onclick: async () => {
            state.data = await apiJson('/api/cameras/settings', {
              method: 'POST',
              body: JSON.stringify({ publicBaseUrl: pubInput.value.trim(), requireTokenForExternal: reqTokChk.checked }),
            });
            showToast('Saved Kin & Home Hub integration settings', 'ok');
            renderMain();
          },
        }, icon('check', 15), 'Save Integration Settings'),
      ),
    );

    // 4. Detection Schedule, Storage & Push Notifications
    const sRet = h('input.cam-input', { type: 'number', min: '1', max: '90', value: String(settings.retentionDays || 7) });
    const sMaxGb = h('input.cam-input', { type: 'number', min: '2', max: '2000', value: String(settings.maxStorageGB || 50) });
    const sNtfy = h('input.cam-input', { placeholder: 'e.g. valentinno-home-cams-9482', value: settings.ntfyTopic || '' });
    const sWebhook = h('input.cam-input', { placeholder: 'Discord / Home Assistant webhook URL', value: settings.webhookUrl || '' });
    const sTz = h('select.cam-select', {}, ...timezones.map((tz) =>
      h('option', { value: tz.name, selected: tz.name === (settings.timezone || 'America/Los_Angeles') }, tz.label),
    ));
    const sPin = h('input.cam-input', { type: 'password', inputMode: 'numeric', placeholder: settings.hasManagePin ? '(PIN set — enter new or leave blank)' : 'Optional 4-6 digit Admin PIN' });
    const sFlash = h('input', { type: 'checkbox', checked: Boolean(settings.flashLightsOnAlarm) });
    const sOffline = h('input', { type: 'checkbox', checked: settings.offlineAlerts !== false });
    const sAutoSd = h('input', { type: 'checkbox', checked: settings.autoSyncSdOnReconnect !== false });
    const sSdAlert = h('input', { type: 'checkbox', checked: settings.sdHealthAlerts !== false });
    const sSchedOn = h('input', { type: 'checkbox', checked: Boolean(sched.enabled) });
    const sStart = h('input.cam-input', { type: 'time', value: sched.startTime || '22:00' });
    const sEnd = h('input.cam-input', { type: 'time', value: sched.endTime || '07:00' });

    const nvrCard = h('div.cam-card',
      h('h3', '24/7 NVR Storage, Timezone, AI Engine & Push Alerts'),
      h('div.cam-storage-bar-wrap',
        h('div.cam-row-between',
          h('span', `Storage: ${storage.usedGB} GB / ${storage.maxGB} GB (${storage.fileCount} files)`),
          h('span.cam-muted', `AI: ${d.capabilities?.aiDetector ? 'YOLOv8n ON' : 'Starting…'} · go2rtc: ${d.capabilities?.go2rtcRunning ? 'ON' : 'Fallback'} · ffmpeg: ${d.capabilities?.ffmpeg ? 'ON' : 'Missing'}`),
        ),
        h('div.cam-storage-bar', h('div.cam-storage-fill', { style: { width: `${Math.min(100, (storage.usedGB / Math.max(1, storage.maxGB)) * 100)}%` } })),
      ),
      h('div.cam-form-grid',
        h('label', 'Keep Recordings (days)', sRet),
        h('label', 'Max Storage Cap (GB)', sMaxGb),
        h('label', 'Camera & NVR Timezone', sTz),
        h('label', 'Family Share Admin PIN (optional)', sPin),
        h('label', 'ntfy.sh Topic (Both Phones Lock-Screen Push)', sNtfy),
        h('label', 'Webhook URL (Discord / Custom)', sWebhook),
        h('label', 'Global Quiet Hours Start', sStart),
        h('label', 'Global Quiet Hours End', sEnd),
      ),
      h('label.cam-check-row', sSchedOn, h('span', 'Enable global alert schedule (per-camera schedules are inside each camera’s Schedule & Storage tab)')),
      h('label.cam-check-row', sAutoSd, h('span', 'Auto-sync missing outage clips from camera microSD whenever PC or Wi-Fi reconnects')),
      h('label.cam-check-row', sSdAlert, h('span', 'Send Safety Alert if any camera’s fail-safe microSD card fails, unmounts, or goes read-only')),
      h('label.cam-check-row', sOffline, h('span', 'Send Offline Alert if any camera disconnects for > 60 seconds')),
      h('label.cam-check-row', sFlash, h('span', 'Flash color Govee house lights red on Siren / Person Alarm')),
      h('div.cam-row-gap',
        h('button.cam-btn.primary', {
          onclick: async () => {
            const payload = {
              retentionDays: Number(sRet.value),
              maxStorageGB: Number(sMaxGb.value),
              timezone: sTz.value,
              ntfyTopic: sNtfy.value.trim(),
              webhookUrl: sWebhook.value.trim(),
              flashLightsOnAlarm: sFlash.checked,
              offlineAlerts: sOffline.checked,
              autoSyncSdOnReconnect: sAutoSd.checked,
              sdHealthAlerts: sSdAlert.checked,
              armSchedule: { enabled: sSchedOn.checked, mode: sSchedOn.checked ? 'schedule' : 'always', startTime: sStart.value, endTime: sEnd.value, days: [0, 1, 2, 3, 4, 5, 6] },
            };
            if (sPin.value.trim()) payload.managePin = sPin.value.trim();
            state.data = await apiJson('/api/cameras/settings', { method: 'POST', body: JSON.stringify(payload) });
            showToast('Saved NVR, timezone & notification settings', 'ok');
            renderHeader();
            renderMain();
          },
        }, icon('check', 15), 'Save Settings'),
        h('button.cam-btn', {
          onclick: async () => {
            showToast(`Syncing ${sTz.value} to all cameras…`);
            try {
              const r = await apiJson('/api/cameras/timezone', { method: 'POST', body: JSON.stringify({ timezone: sTz.value }) });
              const okCount = (r.results || []).filter((x) => x.ok).length;
              showToast(`Timezone ${sTz.value} synced to ${okCount}/${(r.results || []).length} camera(s)`, 'ok');
            } catch (e) { showToast(e.message, 'error'); }
          },
        }, icon('clock', 15), 'Sync Timezone to All Cameras'),
        h('button.cam-btn', {
          onclick: async () => {
            try { await apiJson('/api/cameras/test-push', { method: 'POST' }); showToast('Test alert sent!', 'ok'); }
            catch (e) { showToast(e.message, 'error'); }
          },
        }, icon('bell', 15), 'Send Test Alert'),
        settings.hasManagePin ? h('button.cam-btn.danger', {
          onclick: async () => {
            state.data = await apiJson('/api/cameras/settings', { method: 'POST', body: JSON.stringify({ managePin: '' }) });
            showToast('Removed Manage Admin PIN');
            renderMain();
          },
        }, 'Clear PIN') : '',
      ),
    );

    // 5. Phone PWA & Away-From-Home Access Card
    const autostartBtn = h('button.cam-btn', {
      onclick: async () => {
        try {
          const cur = await call('system.autostart');
          if (cur?.systemd) {
            showToast('24/7 systemd service is always enabled on this Linux server', 'ok');
            return;
          }
          const next = await call('system.autostart', { enable: !cur?.enabled });
          autostartBtn.replaceChildren(icon('zap', 15), h('span', next?.enabled ? 'Windows 24/7 Auto-Start: ON' : 'Enable Windows Auto-Start'));
          showToast(next?.enabled ? 'Auto-start enabled on Windows login!' : 'Auto-start disabled', 'ok');
        } catch (e) { showToast(e.message, 'error'); }
      },
    }, icon('zap', 15), h('span', '24/7 Auto-Start'));
    call('system.autostart').then((s) => {
      if (s?.systemd) autostartBtn.replaceChildren(icon('zap', 15), h('span', '24/7 Linux systemd: ON'));
      else if (s) autostartBtn.replaceChildren(icon('zap', 15), h('span', s.enabled ? 'Windows 24/7 Auto-Start: ON' : 'Enable Windows Auto-Start'));
    }).catch(() => {});

    const phoneCard = h('div.cam-card',
      h('div.cam-card-head', h('h3', 'Phone App & Away-From-Home Access'), autostartBtn),
      h('div.cam-qr-grid',
        h('div.cam-qr-box',
          createQRCodeSVG(homeCamUrl, 132),
          h('div.cam-qr-meta',
            h('strong', 'Home Wi-Fi Phone App'),
            h('code', homeCamUrl),
            h('p.cam-muted', 'Scan on iPhone → Safari → Share → "Add to Home Screen" for a native full-screen Security Cameras app.'),
          ),
        ),
        remoteCamUrl
          ? h('div.cam-qr-box',
              createQRCodeSVG(remoteCamUrl, 132),
              h('div.cam-qr-meta',
                h('strong', remoteIsHttps ? 'Away-From-Home HTTPS (Tailscale Active)' : 'Away-From-Home (Tailscale Active)'),
                h('code', remoteCamUrl),
                h('p.cam-muted', remoteIsHttps
                  ? 'Works on 5G/cellular anywhere with trusted HTTPS — enables iPhone Safari 2-way mic talk & Kin live embeds with zero open router ports.'
                  : 'Works on 5G/cellular anywhere in the world — end-to-end encrypted, zero open router ports.'),
              ),
            )
          : h('div.cam-remote-tip',
              h('strong', 'Watch Anywhere (5G / Cellular / Kin HTTPS)'),
              h('ol',
                h('li', 'Install free Tailscale on this server and your phone — your private QR code appears here automatically.'),
                h('li', 'For live cameras inside HTTPS Kin and iPhone Safari 2-way mic talk, enable Tailscale Serve HTTPS and save the HTTPS URL above.'),
                h('li', 'Install the free "ntfy" iPhone app + subscribe to your topic above for instant lock-screen motion snapshots.'),
              ),
            ),
      ),
    );

    mainEl.replaceChildren(h('div.cam-manage', camListCard, camForm, kinCard, nvrCard, phoneCard));
  }

  function renderMain() {
    if (!state.data) return;
    if (IS_EMBED) {
      if (state.focusedId) {
        const cam = (state.data.cameras || []).find((c) => c.id === state.focusedId);
        if (cam) {
          // Single-cam clean embed tile
          state.gridCols = 1;
          state.data = { ...state.data, cameras: [cam] };
        }
      }
      renderLiveGrid();
      return;
    }

    if (state.tab === 'live') {
      if (state.focusedId) {
        const cam = (state.data.cameras || []).find((c) => c.id === state.focusedId);
        if (cam) { renderFocusedCamera(cam); return; }
        state.focusedId = null;
      }
      renderLiveGrid();
    } else if (state.tab === 'playback') {
      renderPlayback();
    } else if (state.tab === 'events') {
      renderEvents();
    } else if (state.tab === 'album') {
      renderAlbum();
    } else {
      renderManage();
    }
  }

  renderNav();
  await refreshState(false);
  if (!IS_EMBED) {
    if (state.tab === 'events') await loadEvents();
    if (state.tab === 'playback') await loadTimeline();
    if (state.tab === 'album') await loadAlbum();
    if (state.tab === 'manage') await loadManifest();
  }
  postToParent('ready', { version: '2.0' });

  setInterval(() => { if (!document.hidden) refreshState(true); }, 5000);
}
