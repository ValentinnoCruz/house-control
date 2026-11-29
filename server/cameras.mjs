// Local NVR, Streaming Proxy, Local AI Person/Car/Pet Detector, 8x6 Zone Filter,
// Motion-Only & 24/7 Recording, Per-Camera Schedules, Continuous Siren Cycle,
// Album, Clip Exporter, On-Camera SD Auto-Clear, HTTP Timezone Sync & Kin/Home-Hub Integration.
//
// Zero npm dependencies: Node built-ins + local ffmpeg + managed go2rtc + local YOLOv8n ONNX worker.
// All credentials, models, recordings, clips, snapshots, and events stay strictly inside DATA_DIR (.house-data/).

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GO2RTC_PORT = Number(process.env.GO2RTC_PORT || 1984);
// A camera must be unreachable this long before an "offline" alert fires (avoids Wi-Fi blips).
const OFFLINE_ALERT_MS = 3 * 60 * 1000;
const GO2RTC_RTSP_PORT = Number(process.env.GO2RTC_RTSP_PORT || 8554);
const GO2RTC_WEBRTC_PORT = Number(process.env.GO2RTC_WEBRTC_PORT || 8555);

export const TIMEZONE_PRESETS = [
  { name: 'America/Los_Angeles', label: 'Pacific Time (Los Angeles)', posix: 'PST8PDT,M3.2.0,M11.1.0' },
  { name: 'America/Denver', label: 'Mountain Time (Denver)', posix: 'MST7MDT,M3.2.0,M11.1.0' },
  { name: 'America/Phoenix', label: 'Arizona (No DST)', posix: 'MST7' },
  { name: 'America/Chicago', label: 'Central Time (Chicago)', posix: 'CST6CDT,M3.2.0,M11.1.0' },
  { name: 'America/New_York', label: 'Eastern Time (New York)', posix: 'EST5EDT,M3.2.0,M11.1.0' },
  { name: 'America/Anchorage', label: 'Alaska Time', posix: 'AKST9AKDT,M3.2.0,M11.1.0' },
  { name: 'Pacific/Honolulu', label: 'Hawaii Time', posix: 'HST10' },
  { name: 'Europe/London', label: 'London (GMT/BST)', posix: 'GMT0BST,M3.5.0/1,M10.5.0' },
  { name: 'Europe/Berlin', label: 'Central Europe (CET)', posix: 'CET-1CEST,M3.5.0,M10.5.0/3' },
  { name: 'Asia/Tokyo', label: 'Tokyo (JST)', posix: 'JST-9' },
  { name: 'UTC', label: 'UTC (GMT0)', posix: 'GMT0' },
];

function safeReadJSON(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function safeWriteJSON(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function findBinary(candidates) {
  for (const c of candidates) {
    if (!c) continue;
    if (path.isAbsolute(c) && fs.existsSync(c)) return c;
  }
  const pathEnv = (process.env.PATH || '').split(path.delimiter);
  for (const name of candidates) {
    if (!name || path.isAbsolute(name)) continue;
    for (const dir of pathEnv) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function sanitizeId(raw, fallback = 'cam') {
  const s = String(raw || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  return s || `${fallback}_${crypto.randomBytes(3).toString('hex')}`;
}

function formatDateLocal(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatTimeFile(d = new Date()) {
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}-${mm}-${ss}`;
}

function buildBasicAuth(username, password) {
  if (!username && !password) return null;
  return `Basic ${Buffer.from(`${username || 'root'}:${password || ''}`).toString('base64')}`;
}

function buildRtspUrl(cam, subStream = false) {
  if (!subStream && cam.rtspUrl && /^rtsp:\/\//i.test(cam.rtspUrl)) return cam.rtspUrl;
  const user = encodeURIComponent(cam.username || 'root');
  const pass = encodeURIComponent(cam.password || '');
  const auth = (cam.username || cam.password) ? `${user}:${pass}@` : '';
  const port = Number(cam.rtspPort || 554);
  const rawPath = subStream ? (cam.subRtspPath || '/stream=1') : (cam.rtspPath || '/stream=0');
  const p = String(rawPath).startsWith('/') ? rawPath : `/${rawPath}`;
  return `rtsp://${auth}${cam.ip}:${port}${p}`;
}

function httpRequestRaw(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 4500 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: `${u.pathname}${u.search}`,
      method,
      headers,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`Timeout after ${timeoutMs}ms`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function parsePromMetrics(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const sp = t.indexOf(' ');
    if (sp < 0) continue;
    const key = t.slice(0, sp);
    const val = Number(t.slice(sp + 1));
    if (Number.isFinite(val)) out[key] = val;
  }
  return out;
}

function generateSirenPCM(tone = 'police', durationSec = 3.5, volume = 0.85) {
  const sr = 8000;
  const total = Math.floor(sr * durationSec);
  const buf = Buffer.alloc(total * 2);
  let phase = 0;
  const amp = Math.max(0.1, Math.min(1, volume)) * 28000;
  for (let i = 0; i < total; i++) {
    const sec = i / sr;
    let freq = 1050;
    let env = 1;
    if (tone === 'chime') {
      freq = sec < 0.45 ? 659.25 : sec < 1.1 ? 523.25 : 0;
      env = sec < 0.45 ? Math.exp(-sec * 4) : Math.exp(-(sec - 0.45) * 3.5);
    } else if (tone === 'alarm') {
      const beat = (sec * 5) % 1;
      freq = beat < 0.55 ? 1680 : 0;
      env = beat < 0.55 ? 1 : 0;
    } else {
      freq = (Math.floor(sec * 2.5) % 2 === 0) ? 980 : 1480;
    }
    phase += (2 * Math.PI * freq) / sr;
    const sample = freq > 0
      ? Math.max(-32767, Math.min(32767, Math.round(Math.sin(phase) * amp * env)))
      : 0;
    buf.writeInt16LE(sample, i * 2);
  }
  return buf;
}

function isWithinSchedule(sched, now = new Date()) {
  if (!sched || !sched.enabled || sched.mode === 'always') return true;
  const day = now.getDay();
  if (Array.isArray(sched.days) && sched.days.length && !sched.days.includes(day)) return false;
  const curMins = now.getHours() * 60 + now.getMinutes();
  const [sh, sm] = String(sched.startTime || '22:00').split(':').map(Number);
  const [eh, em] = String(sched.endTime || '07:00').split(':').map(Number);
  const startMins = (sh || 0) * 60 + (sm || 0);
  const endMins = (eh || 0) * 60 + (em || 0);
  if (startMins <= endMins) return curMins >= startMins && curMins <= endMins;
  return curMins >= startMins || curMins <= endMins;
}

function isPrivateIp(addr) {
  const s = String(addr || '').replace(/^::ffff:/, '');
  return s === '127.0.0.1' || s === '::1'
    || /^10\./.test(s)
    || /^192\.168\./.test(s)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(s)
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(s);
}

function normalizeCameraDefaults(cam) {
  const recordingMode = cam.recordingMode || (cam.recordingEnabled === false ? 'off' : 'continuous');
  return {
    ...cam,
    recordingMode, // 'continuous' | 'motion' | 'off'
    recordingEnabled: recordingMode !== 'off',
    detectTypes: {
      person: cam.detectTypes?.person !== false,
      vehicle: cam.detectTypes?.vehicle !== false,
      pet: cam.detectTypes?.pet !== false,
      motion: cam.detectTypes?.motion !== false,
    },
    schedule: {
      enabled: Boolean(cam.schedule?.enabled),
      startTime: String(cam.schedule?.startTime || '22:00'),
      endTime: String(cam.schedule?.endTime || '07:00'),
      days: Array.isArray(cam.schedule?.days) && cam.schedule.days.length ? cam.schedule.days.map(Number) : [0, 1, 2, 3, 4, 5, 6],
      applyToRecording: Boolean(cam.schedule?.applyToRecording),
    },
    detectionZones: Array.isArray(cam.detectionZones) && cam.detectionZones.length === 48
      ? cam.detectionZones.map(Boolean)
      : Array(48).fill(true),
  };
}

export class CameraService {
  constructor({ dataDir, logEvent, broadcastSSE, onAlarmLightFlash, onMotionEvent, getLanIp, port = 5200, getLightsSummary }) {
    this.dataDir = dataDir;
    this.port = port;
    this.logEvent = logEvent || ((m) => console.log(`[Cameras] ${m}`));
    this.broadcastSSE = broadcastSSE || (() => {});
    this.onAlarmLightFlash = onAlarmLightFlash || (async () => {});
    this.onMotionEvent = onMotionEvent || null;
    this.getLanIp = getLanIp || null;
    this.getLightsSummary = getLightsSummary || (() => ({ total: 0, on: 0 }));

    this.files = {
      config: path.join(dataDir, 'cameras.json'),
      events: path.join(dataDir, 'camera-events.json'),
      go2rtcYaml: path.join(dataDir, 'go2rtc.yaml'),
      aiModel: path.join(dataDir, 'models', 'yolov8n.onnx'),
    };
    this.dirs = {
      recordings: path.join(dataDir, 'recordings'),
      events: path.join(dataDir, 'events'),
      snapshots: path.join(dataDir, 'snapshots'),
      clips: path.join(dataDir, 'clips'),
      posters: path.join(dataDir, 'posters'),
      models: path.join(dataDir, 'models'),
      bin: path.join(dataDir, 'bin'),
    };
    for (const d of Object.values(this.dirs)) fs.mkdirSync(d, { recursive: true });

    this.ffmpegPath = findBinary([
      process.env.FFMPEG_PATH,
      'C:\\ffmpeg\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
      process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg',
      '/usr/bin/ffmpeg',
    ]);
    this.go2rtcPath = findBinary([
      process.env.GO2RTC_PATH,
      path.join(this.dirs.bin, process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc'),
      process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc',
      '/usr/local/bin/go2rtc',
    ]);
    this.pythonPath = findBinary([
      process.env.PYTHON_PATH,
      'C:\\Users\\Didis\\AppData\\Local\\Programs\\Python\\Python310\\python.exe',
      process.platform === 'win32' ? 'python.exe' : 'python3',
      '/usr/bin/python3',
    ]);

    const saved = safeReadJSON(this.files.config, null);
    this.state = {
      armed: saved?.armed !== false,
      settings: {
        retentionDays: Number(saved?.settings?.retentionDays) || 7,
        maxStorageGB: Number(saved?.settings?.maxStorageGB) || 50,
        segmentSec: Number(saved?.settings?.segmentSec) || 60,
        ntfyUrl: String(saved?.settings?.ntfyUrl || 'https://ntfy.sh'),
        ntfyTopic: String(saved?.settings?.ntfyTopic || ''),
        pushoverUser: String(saved?.settings?.pushoverUser || ''),
        pushoverToken: String(saved?.settings?.pushoverToken || ''),
        webhookUrl: String(saved?.settings?.webhookUrl || ''),
        flashLightsOnAlarm: Boolean(saved?.settings?.flashLightsOnAlarm),
        offlineAlerts: saved?.settings?.offlineAlerts !== false,
        autoSyncSdOnReconnect: saved?.settings?.autoSyncSdOnReconnect !== false,
        sdHealthAlerts: saved?.settings?.sdHealthAlerts !== false,
        timezone: String(saved?.settings?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Los_Angeles'),
        managePin: String(saved?.settings?.managePin || ''),
        integrationToken: String(saved?.settings?.integrationToken || crypto.randomBytes(16).toString('hex')),
        requireTokenForExternal: Boolean(saved?.settings?.requireTokenForExternal),
        quickKeyRequired: Boolean(saved?.settings?.quickKeyRequired),
        publicBaseUrl: String(saved?.settings?.publicBaseUrl || ''),
        kinUrl: String(saved?.settings?.kinUrl || 'https://kin.valentinnocruz.workers.dev'),
        homeHubUrl: String(saved?.settings?.homeHubUrl || ''),
        armSchedule: saved?.settings?.armSchedule || {
          enabled: false,
          mode: 'always',
          startTime: '22:00',
          endTime: '07:00',
          days: [0, 1, 2, 3, 4, 5, 6],
        },
      },
      cameras: Array.isArray(saved?.cameras) ? saved.cameras.map(normalizeCameraDefaults) : [],
    };

    if (!saved) {
      this.state.cameras.push(normalizeCameraDefaults({
        id: 'desk_w150',
        name: 'Desk Window Cam',
        room: 'Office',
        ip: '192.168.4.155',
        mac: '68:ee:4b:3e:3c:96',
        username: 'root',
        password: '',
        rtspPort: 554,
        rtspPath: '/stream=0',
        subRtspPath: '/stream=1',
        recordingMode: 'continuous',
        motionEnabled: true,
        motionSensitivity: 'medium',
        motionCooldownSec: 25,
        notificationsEnabled: true,
        privacyMode: false,
        sirenVolume: 85,
        sirenTone: 'police',
        addedAt: Date.now(),
      }));
      this.saveConfig();
    } else {
      this.saveConfig();
    }

    this.events = safeReadJSON(this.files.events, []);
    if (!Array.isArray(this.events)) this.events = [];

    this.liveStatus = new Map();
    this.sdSyncing = new Set();
    this.sdAlerted = new Set();
    this.recorders = new Map();
    this.motionClips = new Map(); // camId -> { proc, stopAt }
    this.manualClips = new Map(); // camId -> { proc, filePath, filename, startedAt }
    this.sirenLoops = new Map();  // camId -> { active, tone, timer, startedAt }
    this.go2rtcProc = null;
    this.go2rtcReady = false;
    this.aiProc = null;
    this.aiReady = false;
    this.aiPending = new Map();
    this.shuttingDown = false;

    this.startGo2Rtc();
    this.startAiWorker();
    this.startBackgroundLoops();
  }

  saveConfig() {
    safeWriteJSON(this.files.config, this.state);
  }

  saveEvents() {
    if (this.events.length > 500) this.events = this.events.slice(-500);
    safeWriteJSON(this.files.events, this.events);
  }

  getCamera(id) {
    return this.state.cameras.find((c) => c.id === id) || null;
  }

  publicCamera(cam) {
    const st = this.liveStatus.get(cam.id) || {};
    const rec = this.recorders.get(cam.id);
    const mRec = this.motionClips.get(cam.id);
    const clip = this.manualClips.get(cam.id);
    const siren = this.sirenLoops.get(cam.id);
    const posterPath = path.join(this.dirs.posters, `${cam.id}.jpg`);
    const hasPoster = fs.existsSync(posterPath);
    return {
      id: cam.id,
      name: cam.name,
      room: cam.room || '',
      ip: cam.ip,
      mac: cam.mac || '',
      username: cam.username || 'root',
      hasPassword: Boolean(cam.password),
      rtspPort: Number(cam.rtspPort || 554),
      rtspPath: cam.rtspPath || '/stream=0',
      subRtspPath: cam.subRtspPath || '/stream=1',
      recordingMode: cam.recordingMode || 'continuous',
      recordingEnabled: (cam.recordingMode || 'continuous') !== 'off',
      motionEnabled: cam.motionEnabled !== false,
      motionSensitivity: cam.motionSensitivity || 'medium',
      motionCooldownSec: Number(cam.motionCooldownSec || 25),
      detectTypes: cam.detectTypes || { person: true, vehicle: true, pet: true, motion: true },
      schedule: cam.schedule || { enabled: false, startTime: '22:00', endTime: '07:00', days: [0, 1, 2, 3, 4, 5, 6], applyToRecording: false },
      scheduleActiveNow: isWithinSchedule(cam.schedule),
      notificationsEnabled: cam.notificationsEnabled !== false,
      privacyMode: Boolean(cam.privacyMode),
      sirenVolume: Number(cam.sirenVolume ?? 85),
      sirenTone: cam.sirenTone || 'police',
      detectionZones: cam.detectionZones || Array(48).fill(true),
      posterUrl: hasPoster ? `/api/cameras/${encodeURIComponent(cam.id)}/poster.jpg?t=${Math.floor(st.lastPosterAt || 0)}` : '',
      status: {
        online: Boolean(st.online),
        fps: st.fps ?? 0,
        bitrateKbps: st.bitrateKbps ?? 0,
        wifiRssi: st.wifiRssi ?? null,
        wifiBitrateMbps: st.wifiBitrateMbps ?? null,
        ramFreeMB: st.ramFreeMB ?? null,
        uptimeSec: st.uptimeSec ?? null,
        luma: st.luma ?? null,
        nightActive: Boolean(st.nightActive),
        analyticsCount: st.lastAnalytics ?? 0,
        authOk: st.authError ? false : (st.authChecked ? true : null),
        authError: st.authError || '',
        recording: Boolean((rec && rec.proc && !rec.stopping) || mRec),
        recordingType: (rec && rec.proc && !rec.stopping) ? 'continuous' : mRec ? 'motion' : 'idle',
        manualClipping: Boolean(clip),
        manualClipStartedAt: clip?.startedAt || null,
        sirenActive: Boolean(siren?.active),
        lastMotionAt: st.lastMotionAt || null,
        lastPollAt: st.lastPollAt || null,
        offlineSince: st.online ? null : (st.offlineSince || null),
        recordsState: st.recordsState ?? null,
        recordsBytesWrittenMB: st.recordsBytesWrittenMB ?? 0,
        recordsFragmentsWritten: st.recordsFragmentsWritten ?? 0,
        sd: st.sd || {
          checked: false,
          present: false,
          mounted: false,
          health: 'unknown',
          fs: '',
          model: '',
          totalGB: 0,
          usedGB: 0,
          availGB: 0,
          usedPct: 0,
          recordsEnabled: false,
          recordsMode: 'continuous',
          recordsSplitMin: 2,
          recordsMaxUsage: 85,
          videoCodec: '',
          lastSyncAt: null,
          lastSyncedCount: 0,
          totalSyncedCount: 0,
          syncing: this.sdSyncing.has(cam.id),
          checkedAt: null,
        },
      },
    };
  }

  listPayload() {
    const unread = this.events.filter((e) => !e.seen).length;
    const schedActive = isWithinSchedule(this.state.settings.armSchedule);
    return {
      armed: this.state.armed,
      scheduleActiveNow: schedActive,
      effectivelyArmed: this.state.armed && schedActive,
      settings: {
        ...this.state.settings,
        pushoverToken: '',
        hasPushoverToken: Boolean(this.state.settings.pushoverToken),
        managePin: '',
        hasManagePin: Boolean(this.state.settings.managePin),
      },
      timezones: TIMEZONE_PRESETS,
      capabilities: {
        ffmpeg: Boolean(this.ffmpegPath),
        go2rtc: Boolean(this.go2rtcPath),
        go2rtcRunning: this.go2rtcReady,
        go2rtcPort: GO2RTC_PORT,
        aiDetector: this.aiReady,
        aiModel: fs.existsSync(this.files.aiModel) ? 'YOLOv8n (Person / Vehicle / Pet)' : 'Not installed',
      },
      storage: this.getStorageStats(),
      remote: this.getRemoteAccessInfo(),
      unreadEvents: unread,
      cameras: this.state.cameras.map((c) => this.publicCamera(c)),
    };
  }

  // ---- Local Zero-Cloud AI Object Detector Worker (YOLOv8n ONNX + 8x6 Zone Filter) ----
  startAiWorker() {
    const script = path.join(__dirname, 'ai_detector.py');
    if (!this.pythonPath || !fs.existsSync(script) || !fs.existsSync(this.files.aiModel)) return;
    this.stopAiWorker();
    try {
      const proc = spawn(this.pythonPath, [script, this.files.aiModel], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      this.aiProc = proc;
      const rl = readline.createInterface({ input: proc.stdout });
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.ready === true) {
            this.aiReady = true;
            this.logEvent(`Local AI Detector ready (${msg.model}: Person / Vehicle / Pet + 8x6 Zones)`, 'camera');
            return;
          }
          if (msg.id && this.aiPending.has(msg.id)) {
            const p = this.aiPending.get(msg.id);
            this.aiPending.delete(msg.id);
            clearTimeout(p.timer);
            p.resolve(msg);
          }
        } catch { /* ignore */ }
      });
      proc.on('exit', () => {
        if (this.aiProc === proc) {
          this.aiProc = null;
          this.aiReady = false;
          for (const p of this.aiPending.values()) { clearTimeout(p.timer); p.resolve(null); }
          this.aiPending.clear();
          if (!this.shuttingDown) setTimeout(() => { if (!this.shuttingDown) this.startAiWorker(); }, 5000);
        }
      });
    } catch (e) {
      this.logEvent(`AI worker failed to start: ${e.message}`, 'camera');
    }
  }

  stopAiWorker() {
    this.aiReady = false;
    if (this.aiProc) {
      try { this.aiProc.kill(); } catch { /* ignore */ }
      this.aiProc = null;
    }
  }

  runAiDetect({ imagePath, prevImagePath = '', outAnnotatedPath = '', zones, sensitivity = 'medium', detectTypes }) {
    if (!this.aiReady || !this.aiProc?.stdin?.writable) return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = `ai_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
      const timer = setTimeout(() => {
        this.aiPending.delete(id);
        resolve(null);
      }, 6000);
      this.aiPending.set(id, { resolve, timer });
      try {
        this.aiProc.stdin.write(`${JSON.stringify({ id, imagePath, prevImagePath, outAnnotatedPath, zones, sensitivity, detectTypes })}\n`);
      } catch {
        clearTimeout(timer);
        this.aiPending.delete(id);
        resolve(null);
      }
    });
  }

  // ---- Kin & Home-Hub Integration Manifest & Summary ----
  getIntegrationManifest(reqHost = '') {
    const rem = this.getRemoteAccessInfo();
    const lanBase = `http://${rem.lanIp}:${this.port}`;
    const tsBase = rem.tailscaleActive ? `http://${rem.tailscaleIp}:${this.port}` : '';
    const pubBase = (this.state.settings.publicBaseUrl || '').replace(/\/+$/, '');
    const preferredBase = pubBase || tsBase || (reqHost ? `http://${reqHost}` : lanBase);
    const tokQ = this.state.settings.requireTokenForExternal
      ? `&token=${encodeURIComponent(this.state.settings.integrationToken)}`
      : '';

    return {
      service: 'house-control-cameras',
      version: '2.1',
      name: 'House Control Security & Smart Home',
      urls: {
        lan: lanBase,
        tailscale: tsBase,
        publicHttps: pubBase,
        preferred: preferredBase,
        fullApp: `${lanBase}/?mode=cameras`,
        embedGridMidnight: `${lanBase}/?mode=cameras&embed=1&theme=midnight${tokQ}`,
        embedGridLilac: `${lanBase}/?mode=cameras&embed=1&theme=lilac${tokQ}`,
        embedGridKinLight: `${preferredBase}/?mode=cameras&embed=1&theme=kin-light${tokQ}`,
        embedGridKinDark: `${preferredBase}/?mode=cameras&embed=1&theme=kin-dark${tokQ}`,
      },
      endpoints: {
        summary: '/api/v1/integration/summary',
        cameras: '/api/cameras',
        events: '/api/cameras/events',
        sse: '/api/events',
        lights: '/api/v1/integration/lights',
      },
      auth: {
        requireTokenForExternal: Boolean(this.state.settings.requireTokenForExternal),
        headerName: 'X-House-Token',
        queryParam: 'token',
      },
      postMessageEvents: [
        'house-control-cameras:ready',
        'house-control-cameras:status',
        'house-control-cameras:alert',
        'house-control-cameras:open-full',
      ],
    };
  }

  getIntegrationSummary() {
    const payload = this.listPayload();
    const cams = payload.cameras;
    const latestEvent = this.events.length ? this.events[this.events.length - 1] : null;
    return {
      ts: Date.now(),
      armed: payload.armed,
      effectivelyArmed: payload.effectivelyArmed,
      aiDetectorReady: payload.capabilities.aiDetector,
      onlineCount: cams.filter((c) => c.status.online).length,
      recordingCount: cams.filter((c) => c.status.recording).length,
      totalCount: cams.length,
      unreadEvents: payload.unreadEvents,
      latestEvent,
      storage: payload.storage,
      lights: this.getLightsSummary(),
      cameras: cams.map((c) => ({
        id: c.id,
        name: c.name,
        room: c.room,
        online: c.status.online,
        recording: c.status.recording,
        recordingMode: c.recordingMode,
        sdHealth: c.status.sd?.health || 'unknown',
        sdRecording: Boolean(c.status.sd?.mounted && c.status.sd?.recordsEnabled),
        sdAvailGB: c.status.sd?.availGB || 0,
        privacyMode: c.privacyMode,
        fps: c.status.fps,
        wifiRssi: c.status.wifiRssi,
        posterUrl: c.posterUrl,
        snapshotUrl: `/api/cameras/${encodeURIComponent(c.id)}/snapshot.jpg`,
        mjpegUrl: `/api/cameras/${encodeURIComponent(c.id)}/mjpeg`,
        webrtcUrl: `/api/cameras/${encodeURIComponent(c.id)}/webrtc`,
        embedUrl: `/?mode=cameras&embed=1&cam=${encodeURIComponent(c.id)}`,
      })),
    };
  }

  // ---- go2rtc managed sidecar ----
  writeGo2RtcYaml() {
    const lines = [
      'api:',
      `  listen: "127.0.0.1:${GO2RTC_PORT}"`,
      '  origin: "*"',
      'rtsp:',
      `  listen: "127.0.0.1:${GO2RTC_RTSP_PORT}"`,
      'webrtc:',
      `  listen: ":${GO2RTC_WEBRTC_PORT}"`,
    ];
    if (this.ffmpegPath) lines.push('ffmpeg:', `  bin: "${this.ffmpegPath.replace(/\\/g, '/')}"`);
    lines.push('streams:');
    let count = 0;
    for (const cam of this.state.cameras) {
      if (!cam.ip || cam.privacyMode) continue;
      lines.push(`  ${cam.id}:`, `    - "${buildRtspUrl(cam, false)}"`);
      if (this.ffmpegPath) lines.push(`    - "ffmpeg:${cam.id}#audio=opus"`);
      lines.push(`  ${cam.id}_sd:`, `    - "${buildRtspUrl(cam, true)}"`);
      if (this.ffmpegPath) lines.push(`    - "ffmpeg:${cam.id}_sd#audio=opus"`);
      count++;
    }
    if (count === 0) lines.push('  {}');
    fs.writeFileSync(this.files.go2rtcYaml, `${lines.join('\n')}\n`, 'utf8');
  }

  stopGo2Rtc() {
    this.go2rtcReady = false;
    if (this.go2rtcProc) { try { this.go2rtcProc.kill(); } catch { /* ignore */ } this.go2rtcProc = null; }
  }

  startGo2Rtc() {
    if (!this.go2rtcPath) return;
    this.stopGo2Rtc();
    this.writeGo2RtcYaml();
    try {
      const proc = spawn(this.go2rtcPath, ['-config', this.files.go2rtcYaml], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      this.go2rtcProc = proc;
      proc.on('exit', (code) => {
        if (this.go2rtcProc === proc) {
          this.go2rtcProc = null;
          this.go2rtcReady = false;
          if (!this.shuttingDown) {
            this.logEvent(`go2rtc exited (code ${code}), restarting in 4s…`, 'camera');
            setTimeout(() => { if (!this.shuttingDown) this.startGo2Rtc(); }, 4000);
          }
        }
      });
      setTimeout(async () => {
        try {
          const r = await httpRequestRaw(`http://127.0.0.1:${GO2RTC_PORT}/api`, { timeoutMs: 2000 });
          if (r.status === 200) {
            this.go2rtcReady = true;
            this.logEvent(`go2rtc WebRTC/MSE engine ready on 127.0.0.1:${GO2RTC_PORT}`, 'camera');
          }
        } catch { /* retry on demand */ }
      }, 900);
    } catch (e) { this.logEvent(`Could not start go2rtc: ${e.message}`, 'camera'); }
  }

  async syncGo2RtcStream(cam) {
    if (!this.go2rtcPath) return;
    this.writeGo2RtcYaml();
    if (!this.go2rtcProc) { this.startGo2Rtc(); return; }
    try {
      for (const [streamName, isSub] of [[cam.id, false], [`${cam.id}_sd`, true]]) {
        if (cam.privacyMode || !cam.ip) {
          await httpRequestRaw(`http://127.0.0.1:${GO2RTC_PORT}/api/streams?src=${encodeURIComponent(streamName)}`, { method: 'DELETE', timeoutMs: 2000 });
        } else {
          await httpRequestRaw(
            `http://127.0.0.1:${GO2RTC_PORT}/api/streams?name=${encodeURIComponent(streamName)}&src=${encodeURIComponent(buildRtspUrl(cam, isSub))}`,
            { method: 'PUT', timeoutMs: 2500 },
          );
          this.go2rtcReady = true;
        }
      }
    } catch { this.startGo2Rtc(); }
  }

  // ---- Background Loops ----
  startBackgroundLoops() {
    setTimeout(() => this.pollAllCameras(), 800);
    this.pollTimer = setInterval(() => this.pollAllCameras(), 3000);
    setTimeout(() => this.syncAllRecorders(), 2500);
    this.recCheckTimer = setInterval(() => this.syncAllRecorders(), 15000);
    setTimeout(() => this.pollAllCameraSd(), 4500);
    this.sdPollTimer = setInterval(() => this.pollAllCameraSd(), 60 * 1000);
    setTimeout(() => this.syncAllCamerasSd(), 14000);
    this.sdSyncTimer = setInterval(() => this.syncAllCamerasSd(), 10 * 60 * 1000);
    setTimeout(() => this.pruneRecordings(), 10000);
    this.pruneTimer = setInterval(() => this.pruneRecordings(), 10 * 60 * 1000);
  }

  shutdown() {
    this.shuttingDown = true;
    clearInterval(this.pollTimer);
    clearInterval(this.recCheckTimer);
    clearInterval(this.sdPollTimer);
    clearInterval(this.sdSyncTimer);
    clearInterval(this.pruneTimer);
    for (const id of [...this.sirenLoops.keys()]) this.stopSirenCycle(id);
    for (const id of [...this.recorders.keys()]) this.stopRecorder(id);
    for (const id of [...this.manualClips.keys()]) this.stopManualClip(id).catch(() => {});
    this.stopGo2Rtc();
    this.stopAiWorker();
  }

  async pollAllCameras() {
    if (this.shuttingDown) return;
    let changed = false;
    const now = Date.now();
    await Promise.all(this.state.cameras.map(async (cam) => {
      if (!cam.ip) return;
      const prev = this.liveStatus.get(cam.id) || {};
      try {
        const r = await httpRequestRaw(`http://${cam.ip}/metrics`, { timeoutMs: 2400 });
        if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
        const m = parsePromMetrics(r.body.toString('utf8'));
        const frames = m.venc0_encoded_frames_total ?? 0;
        let fps = prev.fps ?? 0;
        if (prev.lastPollAt && prev.lastFrames != null && frames >= prev.lastFrames) {
          const dt = (now - prev.lastPollAt) / 1000;
          if (dt > 0.4) fps = Math.round(((frames - prev.lastFrames) / dt) * 10) / 10;
        }
        const analytics = m.analytics_events_total ?? 0;
        const next = {
          ...prev,
          online: true,
          offlineSince: null,
          offlineAlerted: false,
          fps,
          bitrateKbps: Math.round(m.venc0_bitrate_kbps ?? 0),
          wifiRssi: m.wifi_rssi_dbm ?? null,
          wifiBitrateMbps: m.wifi_bitrate_mbps ?? null,
          ramFreeMB: m.node_memory_MemAvailable_bytes != null ? Math.round((m.node_memory_MemAvailable_bytes / (1024 * 1024)) * 10) / 10 : null,
          uptimeSec: (m.app_wall_time_seconds && m.app_boot_time_seconds) ? Math.max(0, Math.round(m.app_wall_time_seconds - m.app_boot_time_seconds)) : null,
          luma: m.isp_avelum ?? null,
          nightActive: Boolean(m.picture_night),
          recordsState: m.records_state ?? null,
          recordsBytesWrittenMB: m.records_bytes_written_total != null ? Math.round((m.records_bytes_written_total / (1024 * 1024)) * 10) / 10 : (prev.recordsBytesWrittenMB ?? 0),
          recordsFragmentsWritten: m.records_fragments_written_total ?? (prev.recordsFragmentsWritten ?? 0),
          lastFrames: frames,
          lastAnalytics: analytics,
          lastPollAt: now,
        };
        if (!prev.online) {
          changed = true;
          // Camera just came online (after power/Wi-Fi/PC outage) -> check SD, sync LAN clock & backfill outage clips!
          if (cam.password) {
            setTimeout(() => {
              if (this.shuttingDown) return;
              this.syncClockToCamera(cam).catch(() => {});
              this.pollCameraSd(cam).then(() => {
                if (this.state.settings.autoSyncSdOnReconnect !== false) {
                  this.syncCameraSd(cam.id).catch(() => {});
                }
              }).catch(() => {});
            }, 3500);
          }
        }
        this.liveStatus.set(cam.id, next);

        if (cam.password && !cam.privacyMode && (!next.lastPosterAt || (now - next.lastPosterAt) > 90000)) {
          next.lastPosterAt = now;
          this.fetchSnapshotBuffer(cam).then((buf) => {
            if (buf && buf.length > 500) fs.writeFileSync(path.join(this.dirs.posters, `${cam.id}.jpg`), buf);
          }).catch(() => {});
        }

        // Hardware motion trigger -> respect global Arm + Global Schedule + Per-Camera Schedule + AI/Zone Filter!
        if (prev.lastAnalytics != null && analytics > prev.lastAnalytics) {
          const cooldownMs = Math.max(5, Number(cam.motionCooldownSec || 25)) * 1000;
          const lastM = next.lastMotionAt || 0;
          const globalSchedOk = isWithinSchedule(this.state.settings.armSchedule);
          const camSchedOk = isWithinSchedule(cam.schedule);
          if (this.state.armed && globalSchedOk && camSchedOk && cam.motionEnabled !== false && !cam.privacyMode && (now - lastM) >= cooldownMs) {
            next.lastMotionAt = now;
            this.liveStatus.set(cam.id, next);
            this.evaluateMotionWithAi(cam).catch(() => {});
          }
        }
      } catch {
        if (prev.online) changed = true;
        // Track offline time even for cameras that were never reachable since boot,
        // so an unplugged camera still raises exactly one alert per outage.
        const offlineSince = prev.offlineSince || now;
        const next = { ...prev, online: false, fps: 0, offlineSince, lastPollAt: now };
        if (!prev.offlineSince) changed = true;
        if (this.state.settings.offlineAlerts && !prev.offlineAlerted && (now - offlineSince) > OFFLINE_ALERT_MS) {
          next.offlineAlerted = true;
          changed = true;
          const mins = Math.round((now - offlineSince) / 60000);
          this.recordEvent(cam, 'offline', `${cam.name} is offline (unreachable for ${mins} min)`, '').catch(() => {});
        }
        this.liveStatus.set(cam.id, next);
      }
    }));

    if (changed) this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
  }

  // ---- AI Person / Vehicle / Pet Classification + 8x6 Zone Enforcement ----
  async evaluateMotionWithAi(cam, forceTrigger = false) {
    const now = new Date();
    const date = formatDateLocal(now);
    const timeStr = formatTimeFile(now);
    const id = `evt_${now.getTime()}_${crypto.randomBytes(2).toString('hex')}`;
    const evtDir = path.join(this.dirs.events, cam.id);
    fs.mkdirSync(evtDir, { recursive: true });
    const rawSnapPath = path.join(evtDir, `${date}_${timeStr}_${id}.jpg`);
    const prevPosterPath = path.join(this.dirs.posters, `${cam.id}.jpg`);

    let hasSnap = false;
    try {
      const snap = await this.fetchSnapshotBuffer(cam);
      if (snap && snap.length > 500) {
        fs.writeFileSync(rawSnapPath, snap);
        hasSnap = true;
      }
    } catch { /* no snapshot available */ }

    let kind = 'motion';
    let message = `Motion detected on ${cam.name}`;
    let detections = [];

    if (hasSnap && this.aiReady) {
      const aiRes = await this.runAiDetect({
        imagePath: rawSnapPath,
        prevImagePath: fs.existsSync(prevPosterPath) ? prevPosterPath : '',
        outAnnotatedPath: rawSnapPath, // Overwrites with crisp labeled bounding boxes when objects found!
        zones: cam.detectionZones,
        sensitivity: cam.motionSensitivity || 'medium',
        detectTypes: cam.detectTypes,
      });

      // Refresh baseline poster for next zone diff
      try { fs.copyFileSync(rawSnapPath, prevPosterPath); } catch { /* ignore */ }

      if (aiRes && !aiRes.triggered && !forceTrigger) {
        // Suppressed cleanly (outside active 8x6 zone OR non-matching object type e.g. Person-Only mode)
        try { fs.unlinkSync(rawSnapPath); } catch { /* ignore */ }
        return { suppressed: true, ai: aiRes };
      }
      if (aiRes) {
        kind = aiRes.primaryLabel && aiRes.primaryLabel !== 'none' ? aiRes.primaryLabel : 'motion';
        message = aiRes.summary || message;
        detections = aiRes.detections || [];
      }
    }

    // If camera is in "Motion Only" recording mode, record a 45s event clip onto the 24h timeline!
    if (cam.recordingMode === 'motion' && (!cam.schedule?.applyToRecording || isWithinSchedule(cam.schedule))) {
      this.triggerMotionClipRecording(cam, 45);
    }

    return await this.recordEvent(cam, kind, message, hasSnap ? path.basename(rawSnapPath) : '', detections);
  }

  async recordEvent(cam, kind = 'motion', message = '', snapshotFile = '', detections = []) {
    const now = new Date();
    const ts = now.getTime();
    const date = formatDateLocal(now);
    const id = `evt_${ts}_${crypto.randomBytes(2).toString('hex')}`;

    const evt = {
      id,
      cameraId: cam.id,
      cameraName: cam.name,
      room: cam.room || '',
      kind, // 'person' | 'vehicle' | 'pet' | 'motion' | 'siren' | 'offline'
      message: message || `Motion detected on ${cam.name}`,
      detections,
      ts,
      date,
      time: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`,
      snapshotUrl: snapshotFile ? `/api/cameras/${encodeURIComponent(cam.id)}/event-image/${encodeURIComponent(snapshotFile)}` : '',
      seen: false,
    };

    this.events.push(evt);
    this.saveEvents();
    this.logEvent(`Camera Alert [${cam.name} · ${kind}]: ${evt.message}`, 'camera');
    this.broadcastSSE('incoming', { fn: 'cameraAlert', args: [evt] });

    if (cam.notificationsEnabled !== false) {
      const snapAbs = snapshotFile ? path.join(this.dirs.events, cam.id, snapshotFile) : null;
      this.sendExternalPush(evt, snapAbs).catch(() => {});
    }
    if (this.state.settings.flashLightsOnAlarm && ['person', 'motion', 'siren'].includes(kind)) {
      this.onAlarmLightFlash(cam, evt).catch(() => {});
    }
    if (this.onMotionEvent && ['motion', 'person', 'vehicle', 'pet'].includes(kind)) {
      Promise.resolve(this.onMotionEvent(cam, evt)).catch(() => {});
    }
    return evt;
  }

  buildAlertClickUrl(cameraId = '') {
    const rem = this.getRemoteAccessInfo();
    const lan = this.getLanIp ? this.getLanIp() : 'localhost';
    const base = (this.state.settings.publicBaseUrl || (rem.tailscaleIp ? `http://${rem.tailscaleIp}:${this.port}` : `http://${lan}:${this.port}`)).replace(/\/+$/, '');
    const camQ = cameraId ? `?cam=${encodeURIComponent(cameraId)}` : '';
    return `${base}/cameras${camQ}`;
  }

  async sendExternalPush(evt, snapshotAbsPath) {
    const { ntfyUrl, ntfyTopic, pushoverUser, pushoverToken, webhookUrl } = this.state.settings;
    const clickUrl = this.buildAlertClickUrl(evt.cameraId);
    const titles = {
      person: 'Person Detected',
      vehicle: 'Vehicle Detected',
      pet: 'Pet Detected',
      siren: 'Siren Alarm',
      offline: 'Camera Offline',
      motion: 'Motion Detected',
    };
    const title = `${evt.cameraName} — ${titles[evt.kind] || 'Alert'}`;
    const sent = [];
    const errors = [];

    if (ntfyTopic) {
      try {
        const base = (ntfyUrl || 'https://ntfy.sh').replace(/\/+$/, '');
        const target = `${base}/${encodeURIComponent(ntfyTopic.trim())}`;
        const headers = {
          Title: title,
          Click: clickUrl,
          Priority: evt.kind === 'siren' || evt.kind === 'person' ? 'urgent' : 'high',
          Tags: evt.kind === 'person' ? 'walking,camera' : evt.kind === 'vehicle' ? 'car,camera' : evt.kind === 'pet' ? 'dog,camera' : evt.kind === 'siren' ? 'rotating_light' : 'camera',
        };
        if (snapshotAbsPath && fs.existsSync(snapshotAbsPath)) {
          const imgBuf = fs.readFileSync(snapshotAbsPath);
          headers.Filename = path.basename(snapshotAbsPath);
          headers['Content-Type'] = 'image/jpeg';
          headers['Content-Length'] = String(imgBuf.length);
          const r = await httpRequestRaw(target, { method: 'PUT', headers, body: imgBuf, timeoutMs: 7000 });
          if (r.status >= 200 && r.status < 300) sent.push('ntfy');
          else errors.push(`ntfy HTTP ${r.status}`);
        } else {
          const body = Buffer.from(`${evt.message} (${evt.date} ${evt.time})`, 'utf8');
          headers['Content-Type'] = 'text/plain; charset=utf-8';
          headers['Content-Length'] = String(body.length);
          const r = await httpRequestRaw(target, { method: 'POST', headers, body, timeoutMs: 5000 });
          if (r.status >= 200 && r.status < 300) sent.push('ntfy');
          else errors.push(`ntfy HTTP ${r.status}`);
        }
      } catch (e) {
        errors.push(`ntfy: ${e.message || e}`);
      }
    }

    if (pushoverUser && pushoverToken) {
      try {
        const form = new FormData();
        form.append('token', pushoverToken);
        form.append('user', pushoverUser);
        form.append('title', title);
        form.append('message', `${evt.message} (${evt.date} ${evt.time})`);
        form.append('url', clickUrl);
        form.append('url_title', 'Open Live Camera');
        form.append('priority', (evt.kind === 'siren' || evt.kind === 'person') ? '1' : '0');
        if (snapshotAbsPath && fs.existsSync(snapshotAbsPath)) {
          const imgBuf = fs.readFileSync(snapshotAbsPath);
          form.append('attachment', new Blob([imgBuf], { type: 'image/jpeg' }), path.basename(snapshotAbsPath));
        }
        const resp = await fetch('https://api.pushover.net/1/messages.json', {
          method: 'POST',
          body: form,
          signal: AbortSignal.timeout(8000),
        });
        if (resp.ok) sent.push('pushover');
        else errors.push(`pushover HTTP ${resp.status}`);
      } catch (e) {
        errors.push(`pushover: ${e.message || e}`);
      }
    }

    if (webhookUrl && /^https?:\/\//i.test(webhookUrl)) {
      try {
        const payload = Buffer.from(JSON.stringify({
          content: `**${evt.cameraName}** (${evt.kind.toUpperCase()}): ${evt.message} (${evt.date} ${evt.time}) — ${clickUrl}`,
          event: evt,
          url: clickUrl,
        }), 'utf8');
        const r = await httpRequestRaw(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) },
          body: payload,
          timeoutMs: 5000,
        });
        if (r.status >= 200 && r.status < 300) sent.push('webhook');
        else errors.push(`webhook HTTP ${r.status}`);
      } catch (e) {
        errors.push(`webhook: ${e.message || e}`);
      }
    }
    return { sent, errors, clickUrl };
  }

  async sendTestPush(cameraId = '') {
    const cam = (cameraId && this.getCamera(cameraId)) || this.state.cameras[0] || null;
    const posterPath = cam ? path.join(this.dirs.posters, `${cam.id}.jpg`) : '';
    const hasPoster = Boolean(posterPath && fs.existsSync(posterPath));
    const evt = {
      id: `test_${Date.now()}`,
      cameraId: cam?.id || 'house',
      cameraName: cam?.name || 'House Control',
      kind: 'motion',
      message: 'Test lock-screen alert from House Control (Tailscale ready)',
      date: formatDateLocal(),
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
    const res = await this.sendExternalPush(evt, hasPoster ? posterPath : '');
    return {
      ok: res.sent.length > 0 && res.errors.length === 0,
      hasPoster,
      ...res,
    };
  }

  // ---- Recording Engines: 24/7 Continuous + Motion-Only Event Recording ----
  syncAllRecorders() {
    if (this.shuttingDown || !this.ffmpegPath) return;
    const today = formatDateLocal();
    for (const cam of this.state.cameras) {
      const st = this.liveStatus.get(cam.id);
      const schedOk = !cam.schedule?.applyToRecording || isWithinSchedule(cam.schedule);
      const shouldContinuous = Boolean(
        cam.ip && cam.password && cam.recordingMode === 'continuous' && schedOk && !cam.privacyMode && st?.online,
      );
      const existing = this.recorders.get(cam.id);
      if (shouldContinuous) {
        if (!existing || existing.date !== today) {
          if (existing) this.stopRecorder(cam.id);
          this.startRecorder(cam, today);
        }
      } else if (existing) {
        this.stopRecorder(cam.id);
      }
    }
  }

  startRecorder(cam, dateStr = formatDateLocal()) {
    if (!this.ffmpegPath || this.shuttingDown) return;
    this.stopRecorder(cam.id);

    const outDir = path.join(this.dirs.recordings, cam.id, dateStr);
    fs.mkdirSync(outDir, { recursive: true });
    const pattern = path.join(outDir, '%H-%M-%S.mp4');
    const segSec = Math.max(15, Math.min(300, Number(this.state.settings.segmentSec || 60)));

    const proc = spawn(this.ffmpegPath, [
      '-hide_banner', '-loglevel', 'warning',
      '-rtsp_transport', 'tcp',
      '-fflags', '+genpts+discardcorrupt',
      '-use_wallclock_as_timestamps', '1',
      '-i', buildRtspUrl(cam, false),
      '-map', '0:v:0', '-map', '0:a?',
      '-c:v', 'copy',
      '-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '48k',
      '-f', 'segment',
      '-segment_time', String(segSec),
      '-segment_atclocktime', '1',
      '-reset_timestamps', '1',
      '-strftime', '1',
      '-segment_format_options', 'movflags=+faststart',
      pattern,
    ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });

    const entry = { proc, date: dateStr, startedAt: Date.now(), stopping: false };
    this.recorders.set(cam.id, entry);
    proc.stderr.on('data', (chunk) => {
      if (/401 Unauthorized/i.test(chunk.toString('utf8'))) {
        const st = this.liveStatus.get(cam.id) || {};
        st.authError = 'Camera password rejected (401)';
        this.liveStatus.set(cam.id, st);
      }
    });
    proc.on('exit', () => { if (this.recorders.get(cam.id) === entry) this.recorders.delete(cam.id); });
    this.logEvent(`Started 24/7 recorder for ${cam.name}`, 'camera');
  }

  stopRecorder(camId) {
    const entry = this.recorders.get(camId);
    if (!entry) return;
    entry.stopping = true;
    this.recorders.delete(camId);
    try { entry.proc.kill('SIGTERM'); } catch { /* ignore */ }
    setTimeout(() => { try { if (!entry.proc.killed) entry.proc.kill('SIGKILL'); } catch { /* ignore */ } }, 1500);
  }

  triggerMotionClipRecording(cam, durationSec = 45) {
    if (!this.ffmpegPath || !cam.password || cam.privacyMode || this.motionClips.has(cam.id)) return;
    const now = new Date();
    const outDir = path.join(this.dirs.recordings, cam.id, formatDateLocal(now));
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, `${formatTimeFile(now)}.mp4`);
    const proc = spawn(this.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-rtsp_transport', 'tcp',
      '-i', buildRtspUrl(cam, false),
      '-map', '0:v:0', '-map', '0:a?',
      '-c:v', 'copy',
      '-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '48k',
      '-t', String(durationSec),
      '-movflags', '+faststart',
      outPath,
    ], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    const entry = { proc, outPath, startedAt: Date.now() };
    this.motionClips.set(cam.id, entry);
    proc.on('exit', () => {
      if (this.motionClips.get(cam.id) === entry) this.motionClips.delete(cam.id);
      this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    });
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    this.logEvent(`Motion-Only clip recording (${durationSec}s) started on ${cam.name}`, 'camera');
  }

  // ---- Manual Live Record Clip -> Album ----
  startManualClip(camId) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    if (!this.ffmpegPath) throw new Error('ffmpeg not installed');
    if (!cam.password) throw new Error('Unlock camera with password first');
    if (this.manualClips.has(camId)) return { ok: true, alreadyRecording: true };

    const dir = path.join(this.dirs.clips, cam.id);
    fs.mkdirSync(dir, { recursive: true });
    const filename = `${formatDateLocal()}_${formatTimeFile()}.mp4`;
    const filePath = path.join(dir, filename);

    const proc = spawn(this.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-rtsp_transport', 'tcp',
      '-i', buildRtspUrl(cam, false),
      '-map', '0:v:0', '-map', '0:a?',
      '-c:v', 'copy',
      '-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '48k',
      '-movflags', '+faststart',
      '-t', '300',
      filePath,
    ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });

    const entry = { proc, filePath, filename, startedAt: Date.now() };
    this.manualClips.set(camId, entry);
    proc.on('exit', () => {
      if (this.manualClips.get(camId) === entry) this.manualClips.delete(camId);
      this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    });
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    return { ok: true, filename, startedAt: entry.startedAt };
  }

  async stopManualClip(camId) {
    const entry = this.manualClips.get(camId);
    if (!entry) return { ok: true, stopped: false };
    this.manualClips.delete(camId);
    await new Promise((resolve) => {
      entry.proc.once('exit', () => resolve());
      try { entry.proc.stdin.write('q\n'); entry.proc.stdin.end(); } catch { /* ignore */ }
      setTimeout(() => { try { entry.proc.kill('SIGTERM'); } catch { /* ignore */ } resolve(); }, 2500);
    });
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    return {
      ok: true,
      stopped: true,
      filename: entry.filename,
      url: `/api/cameras/${encodeURIComponent(camId)}/saved-clip/${encodeURIComponent(entry.filename)}?download=1`,
    };
  }

  // ---- Continuous Siren Cycle (Start / Stop Repeating Deterrence Loop) ----
  async startSirenCycle(camId, toneOverride) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    this.stopSirenCycle(camId);

    const tone = toneOverride || cam.sirenTone || 'police';
    const dur = tone === 'chime' ? 1.4 : 3.5;
    const pcm = generateSirenPCM(tone, dur, (cam.sirenVolume ?? 85) / 100);
    const loop = { active: true, tone, startedAt: Date.now(), timer: null };
    this.sirenLoops.set(camId, loop);

    // Fire first burst immediately & log event
    await this.playPcmOnCamera(cam, pcm);
    await this.recordEvent(cam, 'siren', `Siren cycle (${tone}) active on ${cam.name}`);
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });

    const scheduleNext = () => {
      if (!loop.active || (Date.now() - loop.startedAt) > 60000) {
        this.stopSirenCycle(camId);
        return;
      }
      loop.timer = setTimeout(async () => {
        if (!loop.active) return;
        try {
          await this.playPcmOnCamera(cam, pcm);
          if (this.state.settings.flashLightsOnAlarm && tone !== 'chime') {
            this.onAlarmLightFlash(cam).catch(() => {});
          }
        } catch {
          this.stopSirenCycle(camId);
          return;
        }
        scheduleNext();
      }, Math.round(dur * 1000) + 250);
    };
    scheduleNext();
    return { ok: true, active: true, tone };
  }

  stopSirenCycle(camId) {
    const loop = this.sirenLoops.get(camId);
    if (!loop) return { ok: true, active: false };
    loop.active = false;
    if (loop.timer) clearTimeout(loop.timer);
    this.sirenLoops.delete(camId);
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    return { ok: true, active: false };
  }

  // ---- OpenIPC HTTP Timezone Sync (POST /cgi-bin/time.cgi) ----
  async syncTimezoneToCamera(cam, tzName) {
    const preset = TIMEZONE_PRESETS.find((t) => t.name === tzName) || { name: tzName, posix: 'PST8PDT,M3.2.0,M11.1.0' };
    const auth = buildBasicAuth(cam.username, cam.password);
    const form = new URLSearchParams({
      action: 'update',
      tz_name: preset.name,
      tz_data: preset.posix,
      server_0: 'pool.ntp.org',
      server_1: 'time.google.com',
      server_2: 'time.cloudflare.com',
      server_3: '',
    }).toString();
    const r = await httpRequestRaw(`http://${cam.ip}/cgi-bin/time.cgi`, {
      method: 'POST',
      headers: {
        ...(auth ? { Authorization: auth } : {}),
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(Buffer.byteLength(form)),
      },
      body: Buffer.from(form, 'utf8'),
      timeoutMs: 5000,
    });
    if (r.status === 401) throw new Error('HTTP 401 — unlock camera password first');
    this.logEvent(`Synced timezone ${preset.name} (${preset.posix}) to ${cam.name}`, 'camera');
    return { ok: true, cameraId: cam.id, timezone: preset.name, posix: preset.posix };
  }

  async syncTimezoneAll(tzName) {
    this.state.settings.timezone = tzName;
    this.saveConfig();
    const results = [];
    for (const cam of this.state.cameras) {
      if (!cam.ip || !cam.password) {
        results.push({ id: cam.id, name: cam.name, ok: false, reason: 'No password set' });
        continue;
      }
      try {
        await this.syncTimezoneToCamera(cam, tzName);
        results.push({ id: cam.id, name: cam.name, ok: true });
      } catch (e) {
        results.push({ id: cam.id, name: cam.name, ok: false, reason: e.message });
      }
    }
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    return { ok: true, timezone: tzName, results };
  }

  // ---- Album, Export, Storage, Timeline ----
  listAlbum(camFilter = '') {
    const items = [];
    const camNames = new Map(this.state.cameras.map((c) => [c.id, c.name]));
    const scanDir = (baseDir, kind) => {
      if (!fs.existsSync(baseDir)) return;
      for (const camDir of fs.readdirSync(baseDir, { withFileTypes: true })) {
        if (!camDir.isDirectory()) continue;
        const cid = camDir.name;
        if (camFilter && cid !== camFilter) continue;
        const fullDir = path.join(baseDir, cid);
        for (const f of fs.readdirSync(fullDir)) {
          const full = path.join(fullDir, f);
          let st;
          try { st = fs.statSync(full); } catch { continue; }
          if (!st.isFile() || st.size < 256) continue;
          items.push({
            id: `${kind}_${cid}_${f}`,
            kind,
            cameraId: cid,
            cameraName: camNames.get(cid) || cid,
            filename: f,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
            url: kind === 'photo'
              ? `/api/cameras/${encodeURIComponent(cid)}/saved-snapshot/${encodeURIComponent(f)}`
              : `/api/cameras/${encodeURIComponent(cid)}/saved-clip/${encodeURIComponent(f)}`,
            downloadUrl: kind === 'photo'
              ? `/api/cameras/${encodeURIComponent(cid)}/saved-snapshot/${encodeURIComponent(f)}?download=1`
              : `/api/cameras/${encodeURIComponent(cid)}/saved-clip/${encodeURIComponent(f)}?download=1`,
          });
        }
      }
    };
    scanDir(this.dirs.snapshots, 'photo');
    scanDir(this.dirs.clips, 'video');
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items.slice(0, 300);
  }

  deleteAlbumItem(kind, camId, filename) {
    const dir = kind === 'video' ? this.dirs.clips : this.dirs.snapshots;
    const target = path.join(dir, sanitizeId(camId), path.basename(filename));
    if (fs.existsSync(target)) fs.unlinkSync(target);
    return { ok: true };
  }

  async exportTimeRange(camId, dateStr, startFile, count = 3) {
    if (!this.ffmpegPath) throw new Error('ffmpeg not installed');
    const cleanCam = sanitizeId(camId);
    const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : formatDateLocal();
    const dir = path.join(this.dirs.recordings, cleanCam, cleanDate);
    if (!fs.existsSync(dir)) throw new Error('No recordings for this date');
    const all = fs.readdirSync(dir).filter((f) => /^\d{2}-\d{2}-\d{2}\.mp4$/.test(f)).sort();
    const idx = all.indexOf(path.basename(startFile || ''));
    if (idx < 0) throw new Error('Start segment not found');
    const slice = all.slice(idx, idx + Math.max(1, Math.min(10, Number(count) || 3)));

    const outDir = path.join(this.dirs.clips, cleanCam);
    fs.mkdirSync(outDir, { recursive: true });
    const outName = `export_${cleanDate}_${slice[0].replace('.mp4', '')}_${slice.length}m.mp4`;
    const outPath = path.join(outDir, outName);

    if (slice.length === 1) {
      fs.copyFileSync(path.join(dir, slice[0]), outPath);
    } else {
      const listPath = path.join(outDir, `.concat_${Date.now()}.txt`);
      fs.writeFileSync(listPath, slice.map((f) => `file '${path.join(dir, f).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
      try {
        await new Promise((resolve, reject) => {
          const proc = spawn(this.ffmpegPath, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'concat', '-safe', '0', '-i', listPath,
            '-c', 'copy', '-movflags', '+faststart', outPath,
          ], { windowsHide: true });
          proc.on('error', reject);
          proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg export failed (${code})`))));
        });
      } finally { try { fs.unlinkSync(listPath); } catch { /* ignore */ } }
    }
    return {
      ok: true,
      filename: outName,
      segmentsMerged: slice.length,
      url: `/api/cameras/${encodeURIComponent(cleanCam)}/saved-clip/${encodeURIComponent(outName)}?download=1`,
    };
  }

  getStorageStats() {
    let totalBytes = 0;
    let fileCount = 0;
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile()) { try { totalBytes += fs.statSync(full).size; fileCount++; } catch { /* ignore */ } }
      }
    };
    walk(this.dirs.recordings); walk(this.dirs.events); walk(this.dirs.snapshots); walk(this.dirs.clips);
    return {
      usedMB: Math.round((totalBytes / (1024 * 1024)) * 10) / 10,
      usedGB: Math.round((totalBytes / (1024 * 1024 * 1024)) * 100) / 100,
      maxGB: this.state.settings.maxStorageGB,
      retentionDays: this.state.settings.retentionDays,
      fileCount,
    };
  }

  pruneRecordings() {
    const maxAgeMs = Math.max(1, this.state.settings.retentionDays) * 86400 * 1000;
    const maxBytes = Math.max(1, this.state.settings.maxStorageGB) * 1024 * 1024 * 1024;
    const now = Date.now();
    const files = [];
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full);
          try { if (fs.readdirSync(full).length === 0) fs.rmdirSync(full); } catch { /* ignore */ }
        } else if (ent.isFile() && ent.name.endsWith('.mp4')) {
          try {
            const st = fs.statSync(full);
            if (now - st.mtimeMs > maxAgeMs) fs.unlinkSync(full);
            else files.push({ full, mtimeMs: st.mtimeMs, size: st.size });
          } catch { /* ignore */ }
        }
      }
    };
    walk(this.dirs.recordings);
    let total = files.reduce((a, f) => a + f.size, 0);
    if (total > maxBytes) {
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const f of files) {
        if (total <= maxBytes * 0.9) break;
        try { fs.unlinkSync(f.full); total -= f.size; } catch { /* ignore */ }
      }
    }
  }

  listRecordingDates(camId) {
    const dir = path.join(this.dirs.recordings, sanitizeId(camId));
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map((e) => e.name).sort().reverse();
  }

  getTimeline(camId, dateStr = formatDateLocal()) {
    const cleanCam = sanitizeId(camId);
    const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? dateStr : formatDateLocal();
    const dir = path.join(this.dirs.recordings, cleanCam, cleanDate);
    const segSec = Number(this.state.settings.segmentSec || 60);
    const segments = [];
    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir).filter((f) => /^\d{2}-\d{2}-\d{2}\.mp4$/.test(f)).sort();
      const now = Date.now();
      for (const file of files) {
        const full = path.join(dir, file);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.size < 4096) continue;
        const [hh, mm, ss] = file.slice(0, 8).split('-').map(Number);
        segments.push({
          file,
          startSec: hh * 3600 + mm * 60 + ss,
          durationSec: segSec,
          sizeBytes: st.size,
          isWriting: (now - st.mtimeMs) < 3500,
          url: `/api/cameras/${encodeURIComponent(cleanCam)}/recording?date=${cleanDate}&file=${encodeURIComponent(file)}`,
          downloadUrl: `/api/cameras/${encodeURIComponent(cleanCam)}/recording?date=${cleanDate}&file=${encodeURIComponent(file)}&download=1`,
        });
      }
    }
    const dayEvents = this.events
      .filter((e) => e.cameraId === cleanCam && e.date === cleanDate)
      .map((e) => {
        const [hh, mm, ss] = String(e.time || '00:00:00').split(':').map(Number);
        return { ...e, secOfDay: (hh || 0) * 3600 + (mm || 0) * 60 + (ss || 0) };
      });
    return { cameraId: cleanCam, date: cleanDate, availableDates: this.listRecordingDates(cleanCam), segments, events: dayEvents };
  }

  // ---- Snapshot, Config, Audio Talk, Siren & Reboot Proxy ----
  async fetchSnapshotBuffer(cam) {
    if (cam.privacyMode) return null;
    const auth = buildBasicAuth(cam.username, cam.password);
    const r = await httpRequestRaw(`http://${cam.ip}/image.jpg`, { headers: auth ? { Authorization: auth } : {}, timeoutMs: 4000 });
    const st = this.liveStatus.get(cam.id) || {};
    st.authChecked = true;
    if (r.status === 401) { st.authError = 'Invalid camera password (HTTP 401)'; this.liveStatus.set(cam.id, st); throw new Error('HTTP 401 Unauthorized'); }
    if (r.status !== 200) throw new Error(`Camera returned HTTP ${r.status}`);
    st.authError = '';
    this.liveStatus.set(cam.id, st);
    return r.body;
  }

  async saveManualSnapshot(camId) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    const buf = await this.fetchSnapshotBuffer(cam);
    if (!buf) throw new Error('Camera is in Privacy Sleep');
    const dir = path.join(this.dirs.snapshots, cam.id);
    fs.mkdirSync(dir, { recursive: true });
    const fname = `${formatDateLocal()}_${formatTimeFile()}.jpg`;
    fs.writeFileSync(path.join(dir, fname), buf);
    try { fs.writeFileSync(path.join(this.dirs.posters, `${cam.id}.jpg`), buf); } catch { /* ignore */ }
    return {
      ok: true,
      filename: fname,
      url: `/api/cameras/${encodeURIComponent(cam.id)}/saved-snapshot/${encodeURIComponent(fname)}?download=1`,
    };
  }

  async getOpenIPCConfig(camId) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    const auth = buildBasicAuth(cam.username, cam.password);
    const r = await httpRequestRaw(`http://${cam.ip}/api/v1/config.json`, { headers: auth ? { Authorization: auth } : {}, timeoutMs: 4000 });
    if (r.status === 401) throw new Error('HTTP 401 — set camera root password first');
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    return JSON.parse(r.body.toString('utf8'));
  }

  async setOpenIPCConfig(camId, patch) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    const auth = buildBasicAuth(cam.username, cam.password);
    const body = Buffer.from(JSON.stringify(patch), 'utf8');
    // Note: OpenIPC Majestic uses GET /api/v1/config.json for reading, and POST /api/v1/config for saving!
    const r = await httpRequestRaw(`http://${cam.ip}/api/v1/config`, {
      method: 'POST',
      headers: { ...(auth ? { Authorization: auth } : {}), 'Content-Type': 'application/json', 'Content-Length': String(body.length) },
      body,
      timeoutMs: 6000,
    });
    if (r.status === 401) throw new Error('HTTP 401 — set camera root password first');
    if (r.status >= 400) throw new Error(`Camera config rejected (HTTP ${r.status}): ${r.body.toString('utf8').slice(0, 120)}`);
    if (patch && (patch.records || patch.video0)) {
      await httpRequestRaw(`http://${cam.ip}/cgi-bin/j/mj-apply.cgi`, {
        method: 'POST',
        headers: auth ? { Authorization: auth } : {},
        timeoutMs: 3500,
      }).catch(() => {});
      setTimeout(() => this.pollCameraSd(cam).catch(() => {}), 2500);
    }
    this.logEvent(`Updated OpenIPC config on ${cam.name}`, 'camera');
    try { return JSON.parse(r.body.toString('utf8')); } catch { return { ok: true }; }
  }

  // ---- Autonomous Fail-Safe MicroSD Recording, Health Guard & Outage Backfill Sync ----
  async syncClockToCamera(cam) {
    if (!cam?.ip || !cam.password) return { ok: false };
    const auth = buildBasicAuth(cam.username, cam.password);
    const epoch = Math.floor(Date.now() / 1000);
    const r = await httpRequestRaw(`http://${cam.ip}/cgi-bin/j/time.cgi?set=${epoch}`, {
      method: 'POST',
      headers: auth ? { Authorization: auth } : {},
      timeoutMs: 4000,
    });
    return { ok: r.status === 200, epoch };
  }

  async pollAllCameraSd() {
    if (this.shuttingDown) return;
    await Promise.all(this.state.cameras.map((cam) => this.pollCameraSd(cam).catch(() => {})));
  }

  async pollCameraSd(cam) {
    if (!cam?.ip || !cam.password) return null;
    const st = this.liveStatus.get(cam.id) || {};
    if (st.online === false) return st.sd || null;
    const auth = buildBasicAuth(cam.username, cam.password);
    const headers = auth ? { Authorization: auth } : {};

    const [sdResp, cfgResp] = await Promise.all([
      httpRequestRaw(`http://${cam.ip}/cgi-bin/j/sdcard.cgi`, { headers, timeoutMs: 4500 }).catch(() => null),
      httpRequestRaw(`http://${cam.ip}/api/v1/config.json`, { headers, timeoutMs: 4500 }).catch(() => null),
    ]);
    if (!sdResp || sdResp.status !== 200) return st.sd || null;

    let sdJson = {};
    try { sdJson = JSON.parse(sdResp.body.toString('utf8')); } catch { return st.sd || null; }
    let cfgJson = null;
    if (cfgResp && cfgResp.status === 200) {
      try { cfgJson = JSON.parse(cfgResp.body.toString('utf8')); } catch { /* ignore */ }
    }

    const totalKb = Number(sdJson.totalKb || 0);
    const usedKb = Number(sdJson.usedKb || 0);
    const availKb = Number(sdJson.availKb || 0);
    const totalGB = totalKb > 0 ? Math.round((totalKb / (1024 * 1024)) * 10) / 10 : Math.round(((Number(sdJson.sizeBytes || 0)) / (1024 ** 3)) * 10) / 10;
    const usedGB = Math.round((usedKb / (1024 * 1024)) * 10) / 10;
    const availGB = Math.round((availKb / (1024 * 1024)) * 10) / 10;
    const usedPct = totalKb > 0 ? Math.round((usedKb / totalKb) * 100) : 0;

    const prevSd = st.sd || {};
    const nextSd = {
      checked: true,
      present: Boolean(sdJson.present),
      mounted: Boolean(sdJson.mounted),
      health: String(sdJson.health || 'absent'),
      fs: String(sdJson.fs || ''),
      model: String(sdJson.model || ''),
      mountpoint: String(sdJson.mountpoint || '/mnt/mmcblk0p1'),
      totalGB,
      usedGB,
      availGB,
      usedPct,
      canFsck: Boolean(sdJson.canFsck),
      mkfs: Array.isArray(sdJson.mkfs) ? sdJson.mkfs : ['vfat'],
      recordsEnabled: cfgJson ? Boolean(cfgJson.records?.enabled) : Boolean(prevSd.recordsEnabled),
      recordsMode: cfgJson ? String(cfgJson.records?.mode || 'continuous') : String(prevSd.recordsMode || 'continuous'),
      recordsSplitMin: cfgJson ? Number(cfgJson.records?.split || 2) : Number(prevSd.recordsSplitMin || 2),
      recordsMaxUsage: cfgJson ? Number(cfgJson.records?.maxUsage || 85) : Number(prevSd.recordsMaxUsage || 85),
      videoCodec: cfgJson ? String(cfgJson.video0?.codec || '') : String(prevSd.videoCodec || ''),
      lastSyncAt: prevSd.lastSyncAt || null,
      lastSyncedCount: prevSd.lastSyncedCount || 0,
      totalSyncedCount: prevSd.totalSyncedCount || 0,
      syncing: this.sdSyncing.has(cam.id),
      checkedAt: Date.now(),
    };

    st.sd = nextSd;
    this.liveStatus.set(cam.id, st);

    // Proactive SD Safety Alert if a working SD card becomes absent/readonly/unreadable
    const hadHealthySd = prevSd.health === 'ok' || (prevSd.checked && prevSd.recordsEnabled);
    if (this.state.settings.sdHealthAlerts !== false && hadHealthySd && nextSd.health !== 'ok') {
      if (!this.sdAlerted.has(cam.id)) {
        this.sdAlerted.add(cam.id);
        this.recordEvent(
          cam,
          'offline',
          `${cam.name} microSD fail-safe warning (${nextSd.health}) — check or format SD card`,
          '',
        ).catch(() => {});
      }
    } else if (nextSd.health === 'ok') {
      this.sdAlerted.delete(cam.id);
    }

    if (prevSd.health !== nextSd.health || prevSd.recordsEnabled !== nextSd.recordsEnabled || prevSd.mounted !== nextSd.mounted) {
      this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    }
    return nextSd;
  }

  async enableFailSafeSd(camId, opts = {}) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    const mode = opts.mode === 'motion' ? 'motion' : 'continuous';
    const split = Math.max(1, Math.min(10, Number(opts.splitMin) || 2));
    const maxUsage = Math.max(50, Math.min(95, Number(opts.maxUsage) || 85));
    const patch = {
      video0: { codec: 'h264' },
      records: {
        enabled: true,
        mode,
        path: '/mnt/mmcblk0p1/%F',
        filename: '%H-%M-%S',
        split,
        maxUsage,
        purgeSeconds: 60,
        fragmentMs: 1000,
        syncSeconds: 15,
      },
      watchdog: { enabled: true, timeout: 300 },
    };
    await this.setOpenIPCConfig(camId, patch);
    await this.syncClockToCamera(cam).catch(() => {});
    await this.syncTimezoneToCamera(cam, this.state.settings.timezone).catch(() => {});
    const sd = await this.pollCameraSd(cam).catch(() => null);
    this.logEvent(`Enabled Fail-Safe offline microSD recording (${mode}, ${split}m fMP4, ${maxUsage}% loop) on ${cam.name}`, 'camera');
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    return { ok: true, sd, applied: patch };
  }

  async sdAction(camId, op, extra = {}) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    const auth = buildBasicAuth(cam.username, cam.password);
    const baseHeaders = auth ? { Authorization: auth } : {};

    if (op === 'standdown' || op === 'resume') {
      const r = await httpRequestRaw(`http://${cam.ip}/api/v1/records/${op}`, {
        method: 'POST',
        headers: baseHeaders,
        timeoutMs: 8000,
      });
      if (r.status === 401) throw new Error('HTTP 401 — set camera root password first');
      if (r.status >= 400) throw new Error(`Camera returned HTTP ${r.status}`);
      const sd = await this.pollCameraSd(cam).catch(() => null);
      this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
      return { ok: true, op, sd };
    }

    const allowed = new Set(['format', 'mount', 'unmount', 'fsck', 'reprobe']);
    if (!allowed.has(op)) throw new Error(`Unsupported SD operation: ${op}`);
    const params = new URLSearchParams({ op });
    if (op === 'format') params.set('fs', String(extra.fs || 'vfat'));
    const body = Buffer.from(params.toString(), 'utf8');
    const timeoutMs = op === 'format' ? 180000 : op === 'fsck' ? 60000 : 15000;

    const r = await httpRequestRaw(`http://${cam.ip}/cgi-bin/j/sdcard.cgi`, {
      method: 'POST',
      headers: { ...baseHeaders, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(body.length) },
      body,
      timeoutMs,
    });
    if (r.status === 401) throw new Error('HTTP 401 — set camera root password first');
    let parsed = { ok: r.status === 200 };
    try { parsed = JSON.parse(r.body.toString('utf8')); } catch { /* raw */ }
    if (!parsed.ok) throw new Error(parsed.error || `SD ${op} failed (HTTP ${r.status})`);
    const sd = await this.pollCameraSd(cam).catch(() => null);
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    return { ...parsed, op, sd };
  }

  parseSdClipFilename(name, remoteDateStr = '', mtimeSec = 0, splitSec = 120) {
    const clean = path.basename(String(name || ''));
    const m = clean.match(/^(\d{2})-(\d{2})(?:-(\d{2}))?(?:-[a-z0-9_]+)?\.mp4$/i);
    if (!m) return null;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const ss = Number(m[3] || 0);
    const rawNormalized = `${m[1]}-${m[2]}-${String(ss).padStart(2, '0')}.mp4`;
    const rawStartSec = hh * 3600 + mm * 60 + ss;

    // Auto-handle Majestic UTC filenames (e.g., 21-36-01-cam0.mp4 during 13:36 PST)
    // by checking whether the filename timestamp matches local time or UTC time against mtimeSec!
    if (/^\d{4}-\d{2}-\d{2}$/.test(remoteDateStr) && Number(mtimeSec) > 1700000000) {
      const [y, mo, d] = remoteDateStr.split('-').map(Number);
      const localGuessMs = new Date(y, mo - 1, d, hh, mm, ss).getTime();
      const utcGuessMs = Date.UTC(y, mo - 1, d, hh, mm, ss);
      const expectedStartMs = (Number(mtimeSec) - Math.min(splitSec, 600)) * 1000;
      const errLocal = Math.abs(localGuessMs - expectedStartMs);
      const errUtc = Math.abs(utcGuessMs - expectedStartMs);
      // If UTC interpretation matches mtime far closer than local (>30 min difference), convert to local date & time!
      if (errUtc + 1800 * 1000 < errLocal) {
        const dt = new Date(utcGuessMs);
        const localDate = formatDateLocal(dt);
        const lh = String(dt.getHours()).padStart(2, '0');
        const lm = String(dt.getMinutes()).padStart(2, '0');
        const ls = String(dt.getSeconds()).padStart(2, '0');
        return {
          localDate,
          normalized: `${lh}-${lm}-${ls}.mp4`,
          startSec: dt.getHours() * 3600 + dt.getMinutes() * 60 + dt.getSeconds(),
        };
      }
    }
    return {
      localDate: /^\d{4}-\d{2}-\d{2}$/.test(remoteDateStr) ? remoteDateStr : formatDateLocal(),
      normalized: rawNormalized,
      startSec: rawStartSec,
    };
  }

  async getCameraSdTimeline(camId, dateStr = '') {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    const auth = buildBasicAuth(cam.username, cam.password);
    const headers = auth ? { Authorization: auth } : {};

    const daysResp = await httpRequestRaw(`http://${cam.ip}/cgi-bin/j/recordings.cgi?days=1`, { headers, timeoutMs: 5000 });
    if (daysResp.status === 401) throw new Error('HTTP 401 — set camera root password first');
    if (daysResp.status !== 200) throw new Error(`Camera returned HTTP ${daysResp.status}`);
    const daysJson = JSON.parse(daysResp.body.toString('utf8'));
    if (daysJson.error) {
      return { cameraId: cam.id, source: 'sd', date: dateStr || formatDateLocal(), availableDates: [], segments: [], events: [], sdError: daysJson.error };
    }

    const remoteDates = (daysJson.days || [])
      .map((d) => String(d.name || ''))
      .filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n))
      .sort()
      .reverse();

    const st = this.liveStatus.get(cam.id) || {};
    const splitSec = Math.max(60, Number(st.sd?.recordsSplitMin || 2) * 60);
    const nowSec = Math.floor(Date.now() / 1000);

    // Fetch up to 3 most recent UTC day folders (or adjacent to requested dateStr) so PST evening clips never hide in tomorrow's UTC folder
    const wantedRemote = new Set(remoteDates.slice(0, 3));
    if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      const baseMs = new Date(`${dateStr}T12:00:00`).getTime();
      for (const off of [-86400000, 0, 86400000]) {
        const cand = formatDateLocal(new Date(baseMs + off));
        if (remoteDates.includes(cand)) wantedRemote.add(cand);
      }
    }

    const byLocalDate = new Map();
    for (const rDate of wantedRemote) {
      const dayResp = await httpRequestRaw(`http://${cam.ip}/cgi-bin/j/recordings.cgi?day=${encodeURIComponent(rDate)}`, { headers, timeoutMs: 6000 }).catch(() => null);
      if (!dayResp || dayResp.status !== 200) continue;
      let dayJson = {};
      try { dayJson = JSON.parse(dayResp.body.toString('utf8')); } catch { continue; }
      const dirPath = String(dayJson.path || `/mnt/mmcblk0p1/${rDate}`);
      for (const c of (dayJson.clips || [])) {
        const parsed = this.parseSdClipFilename(c.name, rDate, Number(c.mtime || 0), splitSec);
        if (!parsed || Number(c.size || 0) < 4096) continue;
        const remotePath = `${dirPath}/${c.name}`;
        if (!byLocalDate.has(parsed.localDate)) byLocalDate.set(parsed.localDate, []);
        byLocalDate.get(parsed.localDate).push({
          file: parsed.normalized,
          remoteName: c.name,
          remotePath,
          source: 'sd',
          startSec: parsed.startSec,
          durationSec: splitSec,
          sizeBytes: Number(c.size || 0),
          isWriting: (nowSec - Number(c.mtime || 0)) < 20,
          url: `/api/cameras/${encodeURIComponent(cam.id)}/sd/file?path=${encodeURIComponent(remotePath)}`,
          downloadUrl: `/api/cameras/${encodeURIComponent(cam.id)}/sd/file?path=${encodeURIComponent(remotePath)}&download=1`,
        });
      }
    }

    const availableDates = [...new Set([...byLocalDate.keys(), ...remoteDates])].sort().reverse();
    const targetDate = (dateStr && byLocalDate.has(dateStr))
      ? dateStr
      : (byLocalDate.size ? [...byLocalDate.keys()].sort().reverse()[0] : (dateStr || formatDateLocal()));
    const segments = (byLocalDate.get(targetDate) || []).sort((a, b) => a.startSec - b.startSec);

    const dayEvents = this.events
      .filter((e) => e.cameraId === cam.id && e.date === targetDate)
      .map((e) => {
        const [hh, mm, ss] = String(e.time || '00:00:00').split(':').map(Number);
        return { ...e, secOfDay: (hh || 0) * 3600 + (mm || 0) * 60 + (ss || 0) };
      });

    return { cameraId: cam.id, source: 'sd', date: targetDate, availableDates, segments, events: dayEvents };
  }

  streamCameraSdFile(req, res, cam, remotePath, download = false) {
    const cleanPath = String(remotePath || '').trim();
    if (!cleanPath.startsWith('/mnt/mmcblk') || !cleanPath.endsWith('.mp4') || cleanPath.includes('..')) {
      res.writeHead(400); res.end('Invalid SD recording path'); return;
    }
    const auth = buildBasicAuth(cam.username, cam.password);
    const headers = auth ? { Authorization: auth } : {};
    const proxyReq = http.request({
      hostname: cam.ip,
      port: 80,
      path: `/cgi-bin/j/download.cgi?path=${encodeURIComponent(cleanPath)}`,
      method: 'GET',
      headers,
      timeout: 30000,
    }, (proxyRes) => {
      if ((proxyRes.statusCode || 500) >= 400) {
        res.writeHead(proxyRes.statusCode || 502);
        res.end('SD clip unavailable');
        return;
      }
      const outHeaders = {
        'Content-Type': 'video/mp4',
        'Cache-Control': 'no-store',
        ...(download ? { 'Content-Disposition': `attachment; filename="${cam.id}_${path.basename(cleanPath)}"` } : {}),
      };
      if (proxyRes.headers['content-length']) outHeaders['Content-Length'] = proxyRes.headers['content-length'];
      res.writeHead(200, outHeaders);
      proxyRes.pipe(res);
    });
    proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end('Camera SD unreachable'); } });
    req.on('close', () => proxyReq.destroy());
    proxyReq.end();
  }

  async downloadCameraSdToFile(cam, remotePath, destPath) {
    const auth = buildBasicAuth(cam.username, cam.password);
    const headers = auth ? { Authorization: auth } : {};
    const tmpPath = `${destPath}.part`;
    return await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: cam.ip,
        port: 80,
        path: `/cgi-bin/j/download.cgi?path=${encodeURIComponent(remotePath)}`,
        method: 'GET',
        headers,
        timeout: 45000,
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        const ws = fs.createWriteStream(tmpPath);
        res.pipe(ws);
        ws.on('finish', () => {
          ws.close(() => {
            try {
              const st = fs.statSync(tmpPath);
              if (st.size < 4096) { fs.unlinkSync(tmpPath); reject(new Error('Empty clip')); return; }
              fs.renameSync(tmpPath, destPath);
              resolve(st.size);
            } catch (err) { reject(err); }
          });
        });
        ws.on('error', (err) => { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } reject(err); });
      });
      req.on('timeout', () => req.destroy(new Error('Download timeout')));
      req.on('error', (err) => { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } reject(err); });
      req.end();
    });
  }

  async syncAllCamerasSd() {
    if (this.shuttingDown || this.state.settings.autoSyncSdOnReconnect === false) return;
    for (const cam of this.state.cameras) {
      const st = this.liveStatus.get(cam.id);
      if (st?.online && cam.password && st?.sd?.mounted) {
        await this.syncCameraSd(cam.id, { maxDays: 2 }).catch(() => {});
      }
    }
  }

  async syncCameraSd(camId, { maxDays = 3, maxClips = 40 } = {}) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    if (!cam.password) throw new Error('Camera root password not set');
    if (this.sdSyncing.has(cam.id)) return { ok: true, skipped: 'already syncing', synced: 0 };

    this.sdSyncing.add(cam.id);
    const st = this.liveStatus.get(cam.id) || {};
    if (st.sd) st.sd.syncing = true;
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });

    let synced = 0;
    let skipped = 0;
    let checked = 0;
    try {
      await this.syncClockToCamera(cam).catch(() => {});
      const auth = buildBasicAuth(cam.username, cam.password);
      const headers = auth ? { Authorization: auth } : {};
      const daysResp = await httpRequestRaw(`http://${cam.ip}/cgi-bin/j/recordings.cgi?days=1`, { headers, timeoutMs: 5000 });
      if (daysResp.status !== 200) throw new Error(`HTTP ${daysResp.status}`);
      const daysJson = JSON.parse(daysResp.body.toString('utf8'));
      if (daysJson.error) return { ok: true, synced: 0, note: daysJson.error };

      const targetDates = (daysJson.days || [])
        .map((d) => String(d.name || ''))
        .filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n))
        .sort()
        .reverse()
        .slice(0, maxDays);

      const nowSec = Math.floor(Date.now() / 1000);
      const splitSec = Math.max(60, Number(st.sd?.recordsSplitMin || 2) * 60);
      const localIndexCache = new Map();
      const getLocalIndex = (localDate) => {
        if (localIndexCache.has(localDate)) return localIndexCache.get(localDate);
        const localDir = path.join(this.dirs.recordings, cam.id, localDate);
        fs.mkdirSync(localDir, { recursive: true });
        const existingSecs = [];
        const existingNames = new Set();
        for (const f of fs.readdirSync(localDir)) {
          if (!/^\d{2}-\d{2}-\d{2}\.mp4$/.test(f)) continue;
          existingNames.add(f);
          const [hh, mm, ss] = f.slice(0, 8).split('-').map(Number);
          existingSecs.push(hh * 3600 + mm * 60 + ss);
        }
        const entry = { localDir, existingSecs, existingNames };
        localIndexCache.set(localDate, entry);
        return entry;
      };

      for (const dateStr of targetDates) {
        if (synced >= maxClips || this.shuttingDown) break;
        const dayResp = await httpRequestRaw(`http://${cam.ip}/cgi-bin/j/recordings.cgi?day=${encodeURIComponent(dateStr)}`, { headers, timeoutMs: 6000 });
        if (dayResp.status !== 200) continue;
        const dayJson = JSON.parse(dayResp.body.toString('utf8'));
        const remoteDir = String(dayJson.path || `/mnt/mmcblk0p1/${dateStr}`);

        const clips = (dayJson.clips || []).sort((a, b) => Number(a.mtime || 0) - Number(b.mtime || 0));
        for (const c of clips) {
          if (synced >= maxClips || this.shuttingDown) break;
          const parsed = this.parseSdClipFilename(c.name, dateStr, Number(c.mtime || 0), splitSec);
          if (!parsed) continue;
          checked++;
          // Skip actively-writing file or tiny corrupt placeholder
          if ((nowSec - Number(c.mtime || 0)) < 25 || Number(c.size || 0) < 4096) { skipped++; continue; }
          const idx = getLocalIndex(parsed.localDate);
          if (idx.existingNames.has(parsed.normalized)) { skipped++; continue; }
          // Skip if PC NVR already recorded a segment within 45s of this timestamp
          const alreadyCovered = idx.existingSecs.some((s) => Math.abs(s - parsed.startSec) <= 45);
          if (alreadyCovered) { skipped++; continue; }

          const destPath = path.join(idx.localDir, parsed.normalized);
          try {
            await this.downloadCameraSdToFile(cam, `${remoteDir}/${c.name}`, destPath);
            idx.existingNames.add(parsed.normalized);
            idx.existingSecs.push(parsed.startSec);
            synced++;
          } catch { /* retry next pass */ }
        }
      }

      const curSt = this.liveStatus.get(cam.id) || {};
      curSt.sd = {
        ...(curSt.sd || {}),
        lastSyncAt: Date.now(),
        lastSyncedCount: synced,
        totalSyncedCount: Number(curSt.sd?.totalSyncedCount || 0) + synced,
        syncing: false,
      };
      this.liveStatus.set(cam.id, curSt);
      if (synced > 0) {
        this.logEvent(`Backfilled ${synced} outage clip(s) from ${cam.name} microSD into PC Playback timeline`, 'camera');
      }
      return { ok: true, synced, skipped, checked };
    } finally {
      this.sdSyncing.delete(cam.id);
      const curSt = this.liveStatus.get(cam.id);
      if (curSt?.sd) curSt.sd.syncing = false;
      this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    }
  }

  async playPcmOnCamera(cam, pcmBuf) {
    const auth = buildBasicAuth(cam.username, cam.password);
    const r = await httpRequestRaw(`http://${cam.ip}/play_audio`, {
      method: 'POST',
      headers: { ...(auth ? { Authorization: auth } : {}), 'Content-Type': 'application/octet-stream', 'Content-Length': String(pcmBuf.length) },
      body: pcmBuf,
      timeoutMs: 10000,
    });
    if (r.status === 401) throw new Error('HTTP 401 — set camera root password first');
    if (r.status >= 400) throw new Error(`Camera speaker returned HTTP ${r.status}`);
    return { ok: true, bytes: pcmBuf.length };
  }

  async triggerSiren(camId, toneOverride) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    const tone = toneOverride || cam.sirenTone || 'police';
    const dur = tone === 'chime' ? 1.4 : 3.5;
    await this.playPcmOnCamera(cam, generateSirenPCM(tone, dur, (cam.sirenVolume ?? 85) / 100));
    const evt = await this.recordEvent(cam, 'siren', `Siren (${tone}) sounded on ${cam.name}`);
    return { ok: true, tone, event: evt };
  }

  async transcodeAndTalk(camId, rawAudioBuffer) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    if (!rawAudioBuffer || rawAudioBuffer.length < 32) throw new Error('Empty microphone clip');
    if (!this.ffmpegPath) throw new Error('ffmpeg not found for audio transcoding');
    const pcmBuf = await new Promise((resolve, reject) => {
      const proc = spawn(this.ffmpegPath, [
        '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-ar', '8000', '-ac', '1', '-f', 's16le', 'pipe:1',
      ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const out = [];
      const err = [];
      proc.stdout.on('data', (c) => out.push(c));
      proc.stderr.on('data', (c) => err.push(c));
      proc.on('error', reject);
      proc.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(Buffer.concat(err).toString('utf8') || `ffmpeg exit ${code}`))));
      proc.stdin.write(rawAudioBuffer);
      proc.stdin.end();
    });
    if (pcmBuf.length < 320) throw new Error('Transcoded audio too short');
    return await this.playPcmOnCamera(cam, pcmBuf);
  }

  async rebootCamera(camId) {
    const cam = this.getCamera(camId);
    if (!cam) throw new Error('Camera not found');
    const auth = buildBasicAuth(cam.username, cam.password);
    const r = await httpRequestRaw(`http://${cam.ip}/cgi-bin/reboot.cgi`, { method: 'POST', headers: auth ? { Authorization: auth } : {}, timeoutMs: 4000 });
    if (r.status === 401) throw new Error('HTTP 401 — set camera root password first');
    return { ok: true };
  }

  // ---- CRUD, Reorder, Settings & LAN Auto-Discovery ----
  async upsertCamera(input) {
    const existing = input.id ? this.getCamera(input.id) : null;
    const ip = String(input.ip || existing?.ip || '').trim();
    if (!ip) throw new Error('Camera IP address is required');
    const id = existing ? existing.id : sanitizeId(input.id || input.name || ip.replace(/\./g, '_'));
    const recMode = input.recordingMode
      || (input.recordingEnabled === false ? 'off' : input.recordingEnabled === true ? 'continuous' : (existing?.recordingMode || 'continuous'));

    const next = normalizeCameraDefaults({
      ...existing,
      id,
      name: String(input.name ?? existing?.name ?? `Camera ${ip}`).trim(),
      room: String(input.room ?? existing?.room ?? '').trim(),
      ip,
      mac: String(input.mac ?? existing?.mac ?? '').trim().toLowerCase(),
      username: String(input.username || existing?.username || 'root').trim(),
      password: (input.password !== undefined && input.password !== '') ? String(input.password) : (existing?.password || ''),
      rtspPort: Number(input.rtspPort || existing?.rtspPort || 554),
      rtspPath: String(input.rtspPath || existing?.rtspPath || '/stream=0').trim(),
      subRtspPath: String(input.subRtspPath || existing?.subRtspPath || '/stream=1').trim(),
      recordingMode: recMode,
      motionEnabled: input.motionEnabled !== undefined ? Boolean(input.motionEnabled) : (existing?.motionEnabled !== false),
      motionSensitivity: String(input.motionSensitivity || existing?.motionSensitivity || 'medium'),
      motionCooldownSec: Number(input.motionCooldownSec || existing?.motionCooldownSec || 25),
      detectTypes: input.detectTypes ? { ...(existing?.detectTypes || {}), ...input.detectTypes } : existing?.detectTypes,
      schedule: input.schedule ? { ...(existing?.schedule || {}), ...input.schedule } : existing?.schedule,
      notificationsEnabled: input.notificationsEnabled !== undefined ? Boolean(input.notificationsEnabled) : (existing?.notificationsEnabled !== false),
      privacyMode: input.privacyMode !== undefined ? Boolean(input.privacyMode) : Boolean(existing?.privacyMode),
      sirenVolume: Number(input.sirenVolume ?? existing?.sirenVolume ?? 85),
      sirenTone: String(input.sirenTone || existing?.sirenTone || 'police'),
      detectionZones: Array.isArray(input.detectionZones) && input.detectionZones.length === 48 ? input.detectionZones : existing?.detectionZones,
      addedAt: existing?.addedAt || Date.now(),
    });

    if (existing) Object.assign(existing, next);
    else this.state.cameras.push(next);
    this.saveConfig();
    await this.syncGo2RtcStream(next);
    this.stopRecorder(next.id);
    await this.pollAllCameras();
    this.syncAllRecorders();
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    return this.publicCamera(next);
  }

  reorderCameras(orderedIds = []) {
    if (!Array.isArray(orderedIds) || !orderedIds.length) return this.listPayload();
    const byId = new Map(this.state.cameras.map((c) => [c.id, c]));
    const next = [];
    for (const id of orderedIds) { if (byId.has(id)) { next.push(byId.get(id)); byId.delete(id); } }
    for (const rest of byId.values()) next.push(rest);
    this.state.cameras = next;
    this.saveConfig();
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    return this.listPayload();
  }

  async removeCamera(id) {
    const cam = this.getCamera(id);
    if (!cam) return { ok: true };
    this.stopSirenCycle(id);
    this.stopRecorder(id);
    this.state.cameras = this.state.cameras.filter((c) => c.id !== id);
    this.liveStatus.delete(id);
    this.saveConfig();
    this.startGo2Rtc();
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    return { ok: true };
  }

  updateGlobalSettings(patch = {}) {
    if ('armed' in patch) this.state.armed = Boolean(patch.armed);
    const s = this.state.settings;
    if ('retentionDays' in patch) s.retentionDays = Math.max(1, Math.min(90, Number(patch.retentionDays) || 7));
    if ('maxStorageGB' in patch) s.maxStorageGB = Math.max(1, Math.min(2000, Number(patch.maxStorageGB) || 50));
    if ('segmentSec' in patch) s.segmentSec = Math.max(15, Math.min(300, Number(patch.segmentSec) || 60));
    if ('ntfyUrl' in patch) s.ntfyUrl = String(patch.ntfyUrl || 'https://ntfy.sh').trim();
    if ('ntfyTopic' in patch) s.ntfyTopic = String(patch.ntfyTopic || '').trim();
    if ('pushoverUser' in patch) s.pushoverUser = String(patch.pushoverUser || '').trim();
    if (patch.clearPushoverToken) s.pushoverToken = '';
    else if (typeof patch.pushoverToken === 'string' && patch.pushoverToken.trim()) s.pushoverToken = patch.pushoverToken.trim();
    if ('webhookUrl' in patch) s.webhookUrl = String(patch.webhookUrl || '').trim();
    if ('flashLightsOnAlarm' in patch) s.flashLightsOnAlarm = Boolean(patch.flashLightsOnAlarm);
    if ('offlineAlerts' in patch) s.offlineAlerts = Boolean(patch.offlineAlerts);
    if ('autoSyncSdOnReconnect' in patch) s.autoSyncSdOnReconnect = Boolean(patch.autoSyncSdOnReconnect);
    if ('sdHealthAlerts' in patch) s.sdHealthAlerts = Boolean(patch.sdHealthAlerts);
    if ('timezone' in patch) s.timezone = String(patch.timezone || 'America/Los_Angeles').trim();
    if ('managePin' in patch) s.managePin = String(patch.managePin || '').replace(/\D/g, '').slice(0, 6);
    if ('requireTokenForExternal' in patch) s.requireTokenForExternal = Boolean(patch.requireTokenForExternal);
    if ('quickKeyRequired' in patch) s.quickKeyRequired = Boolean(patch.quickKeyRequired);
    if ('publicBaseUrl' in patch) s.publicBaseUrl = String(patch.publicBaseUrl || '').trim().replace(/\/+$/, '');
    if (patch.regenerateToken) s.integrationToken = crypto.randomBytes(16).toString('hex');
    if (patch.armSchedule && typeof patch.armSchedule === 'object') {
      s.armSchedule = {
        enabled: Boolean(patch.armSchedule.enabled),
        mode: String(patch.armSchedule.mode || 'always'),
        startTime: String(patch.armSchedule.startTime || '22:00'),
        endTime: String(patch.armSchedule.endTime || '07:00'),
        days: Array.isArray(patch.armSchedule.days) ? patch.armSchedule.days.map(Number) : [0, 1, 2, 3, 4, 5, 6],
      };
    }
    this.saveConfig();
    this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
    return this.listPayload();
  }

  async testCameraConnection({ ip, username = 'root', password = '' }) {
    const cleanIp = String(ip || '').trim();
    if (!cleanIp) throw new Error('IP address is required');
    const result = { ip: cleanIp, online: false, openipc: false, authOk: false, fps: 0, error: '' };
    try {
      const m = await httpRequestRaw(`http://${cleanIp}/metrics`, { timeoutMs: 3000 });
      if (m.status === 200) {
        const txt = m.body.toString('utf8');
        result.online = true;
        result.openipc = txt.includes('venc0_encoded_frames_total');
        const parsed = parsePromMetrics(txt);
        result.bitrateKbps = Math.round(parsed.venc0_bitrate_kbps || 0);
        result.wifiRssi = parsed.wifi_rssi_dbm ?? null;
      }
    } catch (e) { result.error = `Camera unreachable: ${e.message}`; return result; }
    try {
      const auth = buildBasicAuth(username, password);
      const img = await httpRequestRaw(`http://${cleanIp}/image.jpg`, { headers: auth ? { Authorization: auth } : {}, timeoutMs: 3500 });
      if (img.status === 200 && img.body.length > 500) { result.authOk = true; result.snapshotBytes = img.body.length; }
      else if (img.status === 401) result.error = 'HTTP 401 — wrong root password';
      else result.error = `Snapshot returned HTTP ${img.status}`;
    } catch (e) { result.error = e.message; }
    return result;
  }

  async scanLan() {
    const arpText = await new Promise((resolve) => execFile('arp', ['-a'], { timeout: 4000 }, (_e, stdout) => resolve(stdout || '')));
    const neighText = process.platform === 'linux'
      ? await new Promise((resolve) => execFile('ip', ['neigh'], { timeout: 4000 }, (_e, stdout) => resolve(stdout || '')))
      : '';
    const found = [];
    const seen = new Set();
    for (const line of `${arpText}\n${neighText}`.split(/\r?\n/)) {
      const ipM = line.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
      const macM = line.match(/([0-9a-f]{2}(?:[:-][0-9a-f]{2}){5})/i);
      if (!ipM || !macM) continue;
      const ip = ipM[1];
      const mac = macM[1].replace(/-/g, ':').toLowerCase();
      if (!mac.startsWith('68:ee:4b:') || seen.has(ip)) continue;
      seen.add(ip);
      found.push({
        ip, mac, model: 'Girafit W150', firmware: 'Stock Girafit', openipc: false,
        alreadyAdded: Boolean(this.state.cameras.find((c) => c.ip === ip || c.mac === mac)),
      });
    }
    for (const c of this.state.cameras) {
      if (c.ip && !seen.has(c.ip)) {
        seen.add(c.ip);
        found.push({ ip: c.ip, mac: c.mac || '', model: 'Configured Camera', firmware: 'Offline / Checking…', openipc: false, alreadyAdded: true });
      }
    }
    await Promise.all(found.map(async (item) => {
      try {
        const r = await httpRequestRaw(`http://${item.ip}/metrics`, { timeoutMs: 1800 });
        if (r.status === 200 && r.body.toString('utf8').includes('venc0_encoded_frames_total')) { item.openipc = true; item.firmware = 'OpenIPC (Ready)'; }
      } catch { /* stock or offline */ }
    }));
    return found.sort((a, b) => Number(b.openipc) - Number(a.openipc) || a.ip.localeCompare(b.ip));
  }

  getRemoteAccessInfo() {
    const nets = os.networkInterfaces();
    let lanIp = this.getLanIp ? this.getLanIp() : '127.0.0.1';
    let tailscaleIp = '';
    for (const [name, addrs] of Object.entries(nets)) {
      for (const a of addrs || []) {
        if (a.family !== 'IPv4' || a.internal) continue;
        if (/tailscale/i.test(name) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address)) tailscaleIp = a.address;
        else if (lanIp === '127.0.0.1' && !/^169\.254\.|^192\.168\.137\./.test(a.address) && !/vEthernet|WSL|Hyper-V|Virtual|Loopback/i.test(name)) lanIp = a.address;
      }
    }
    return { lanIp, tailscaleIp, tailscaleActive: Boolean(tailscaleIp), publicBaseUrl: this.state.settings.publicBaseUrl || '' };
  }

  checkExternalAuth(req, url) {
    if (!this.state.settings.requireTokenForExternal) return true;
    const remoteAddr = req.socket?.remoteAddress || '';
    const forwarded = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
    if (!forwarded && isPrivateIp(remoteAddr)) return true;
    const expected = this.state.settings.integrationToken;
    const provided = url.searchParams.get('token') || req.headers['x-house-token'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    return Boolean(expected && provided && provided === expected);
  }

  streamMediaFile(req, res, filePath, contentType, downloadName = null) {
    if (!fs.existsSync(filePath)) { res.writeHead(404); res.end('Not found'); return; }
    const stat = fs.statSync(filePath);
    const baseHeaders = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      ...(downloadName ? { 'Content-Disposition': `attachment; filename="${downloadName}"` } : {}),
    };
    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      const start = m ? Number(m[1]) : 0;
      const end = (m && m[2]) ? Math.min(stat.size - 1, Number(m[2])) : (stat.size - 1);
      res.writeHead(206, { ...baseHeaders, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': String(end - start + 1) });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { ...baseHeaders, 'Content-Length': String(stat.size) });
      fs.createReadStream(filePath).pipe(res);
    }
  }

  // ---- HTTP Router ----
  async handleHttp(req, res, url) {
    const isCamApi = url.pathname.startsWith('/api/cameras');
    const isIntApi = url.pathname.startsWith('/api/v1/integration');
    if (!isCamApi && !isIntApi) return false;

    const sendJson = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (!this.checkExternalAuth(req, url)) { sendJson(401, { error: 'External access requires X-House-Token or ?token=...' }); return true; }

    const readBody = (maxBytes = 10 * 1024 * 1024) => new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (c) => { total += c.length; if (total > maxBytes) { reject(new Error('Body too large')); req.destroy(); return; } chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });

    try {
      if (req.method === 'GET' && url.pathname === '/api/v1/integration/manifest') { sendJson(200, this.getIntegrationManifest(req.headers.host || '')); return true; }
      if (req.method === 'GET' && url.pathname === '/api/v1/integration/summary') { sendJson(200, this.getIntegrationSummary()); return true; }
      if (req.method === 'GET' && url.pathname === '/api/cameras') { sendJson(200, this.listPayload()); return true; }
      if (req.method === 'GET' && url.pathname === '/api/cameras/album') { sendJson(200, { items: this.listAlbum(url.searchParams.get('cameraId') || '') }); return true; }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/cameras/album/')) {
        const segs = url.pathname.slice('/api/cameras/album/'.length).split('/').filter(Boolean).map(decodeURIComponent);
        if (segs.length === 3) { sendJson(200, this.deleteAlbumItem(segs[0], segs[1], segs[2])); return true; }
      }
      if (req.method === 'GET' && url.pathname === '/api/cameras/events') {
        const camFilter = url.searchParams.get('cameraId');
        const dateFilter = url.searchParams.get('date');
        const kindFilter = url.searchParams.get('kind');
        let list = [...this.events].reverse();
        if (camFilter) list = list.filter((e) => e.cameraId === camFilter);
        if (dateFilter) list = list.filter((e) => e.date === dateFilter);
        if (kindFilter && kindFilter !== 'all') list = list.filter((e) => e.kind === kindFilter);
        sendJson(200, { events: list.slice(0, 200), unread: this.events.filter((e) => !e.seen).length });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/cameras/events/mark-read') {
        for (const e of this.events) e.seen = true;
        this.saveEvents();
        this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
        sendJson(200, { ok: true }); return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/cameras/events/clear') {
        this.events = []; this.saveEvents();
        this.broadcastSSE('incoming', { fn: 'camerasUpdate', args: [this.listPayload()] });
        sendJson(200, { ok: true }); return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/cameras/scan') { sendJson(200, { found: await this.scanLan() }); return true; }
      if (req.method === 'POST' && url.pathname === '/api/cameras/test') { sendJson(200, await this.testCameraConnection(JSON.parse((await readBody()).toString('utf8') || '{}'))); return true; }
      if (req.method === 'POST' && url.pathname === '/api/cameras/reorder') { sendJson(200, this.reorderCameras(JSON.parse((await readBody()).toString('utf8') || '{}').order || [])); return true; }
      if (req.method === 'POST' && url.pathname === '/api/cameras/settings') { sendJson(200, this.updateGlobalSettings(JSON.parse((await readBody()).toString('utf8') || '{}'))); return true; }
      if (req.method === 'POST' && url.pathname === '/api/cameras/test-push') {
        const b = JSON.parse((await readBody()).toString('utf8') || '{}');
        sendJson(200, await this.sendTestPush(b.cameraId || ''));
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/cameras/timezone') {
        const b = JSON.parse((await readBody()).toString('utf8') || '{}');
        sendJson(200, await this.syncTimezoneAll(b.timezone || this.state.settings.timezone));
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/cameras/verify-pin') {
        const b = JSON.parse((await readBody()).toString('utf8') || '{}');
        const expected = this.state.settings.managePin;
        sendJson(200, { ok: !expected || String(b.pin || '') === expected });
        return true;
      }
      if (req.method === 'POST' && url.pathname === '/api/cameras') {
        const cam = await this.upsertCamera(JSON.parse((await readBody()).toString('utf8') || '{}'));
        sendJson(200, { ok: true, camera: cam, state: this.listPayload() }); return true;
      }

      const parts = url.pathname.slice('/api/cameras/'.length).split('/').filter(Boolean).map(decodeURIComponent);
      const [camId, action, extra] = parts;
      if (!camId) return false;

      if (req.method === 'DELETE' && !action) { await this.removeCamera(camId); sendJson(200, { ok: true, state: this.listPayload() }); return true; }
      if (req.method === 'GET' && action === 'poster.jpg') {
        const file = path.join(this.dirs.posters, `${sanitizeId(camId)}.jpg`);
        if (!fs.existsSync(file)) { res.writeHead(404); res.end('No poster'); return true; }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=60' });
        fs.createReadStream(file).pipe(res); return true;
      }
      if (req.method === 'GET' && action === 'event-image' && extra) { this.streamMediaFile(req, res, path.join(this.dirs.events, sanitizeId(camId), path.basename(extra)), 'image/jpeg'); return true; }
      if (req.method === 'GET' && action === 'saved-snapshot' && extra) {
        const dl = url.searchParams.get('download') === '1' ? path.basename(extra) : null;
        this.streamMediaFile(req, res, path.join(this.dirs.snapshots, sanitizeId(camId), path.basename(extra)), 'image/jpeg', dl); return true;
      }
      if (req.method === 'GET' && action === 'saved-clip' && extra) {
        const dl = url.searchParams.get('download') === '1' ? path.basename(extra) : null;
        this.streamMediaFile(req, res, path.join(this.dirs.clips, sanitizeId(camId), path.basename(extra)), 'video/mp4', dl); return true;
      }
      if (req.method === 'GET' && action === 'timeline') { sendJson(200, this.getTimeline(camId, url.searchParams.get('date') || formatDateLocal())); return true; }
      if (req.method === 'GET' && action === 'recording') {
        const dateStr = url.searchParams.get('date') || formatDateLocal();
        const fname = path.basename(url.searchParams.get('file') || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !/^\d{2}-\d{2}-\d{2}\.mp4$/.test(fname)) { res.writeHead(400); res.end('Invalid'); return true; }
        const dl = url.searchParams.get('download') === '1' ? `${sanitizeId(camId)}_${dateStr}_${fname}` : null;
        this.streamMediaFile(req, res, path.join(this.dirs.recordings, sanitizeId(camId), dateStr, fname), 'video/mp4', dl); return true;
      }
      if (req.method === 'POST' && action === 'export') {
        const b = JSON.parse((await readBody()).toString('utf8') || '{}');
        sendJson(200, await this.exportTimeRange(camId, b.date, b.startFile, b.minutes || 3)); return true;
      }

      const cam = this.getCamera(camId);
      if (!cam) { sendJson(404, { error: 'Camera not found' }); return true; }

      const quality = url.searchParams.get('quality') === 'sd' ? '_sd' : '';
      const go2Src = `${cam.id}${quality}`;

      if (req.method === 'GET' && action === 'snapshot.jpg') {
        if (cam.privacyMode) { res.writeHead(204); res.end(); return true; }
        const buf = await this.fetchSnapshotBuffer(cam);
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' }); res.end(buf); return true;
      }
      if (req.method === 'POST' && action === 'snapshot') { sendJson(200, await this.saveManualSnapshot(camId)); return true; }
      if (req.method === 'POST' && action === 'clip-start') { sendJson(200, this.startManualClip(camId)); return true; }
      if (req.method === 'POST' && action === 'clip-stop') { sendJson(200, await this.stopManualClip(camId)); return true; }
      if (req.method === 'POST' && action === 'webrtc') {
        if (cam.privacyMode) { sendJson(403, { error: 'Privacy Mode is ON' }); return true; }
        if (!this.go2rtcPath) { sendJson(503, { error: 'go2rtc not installed' }); return true; }
        const sdpOffer = await readBody(512 * 1024);
        const r = await httpRequestRaw(`http://127.0.0.1:${GO2RTC_PORT}/api/webrtc?src=${encodeURIComponent(go2Src)}`, {
          method: 'POST', headers: { 'Content-Type': req.headers['content-type'] || 'application/sdp', 'Content-Length': String(sdpOffer.length) }, body: sdpOffer, timeoutMs: 8000,
        });
        res.writeHead(r.status || 502, { 'Content-Type': r.headers['content-type'] || 'application/sdp', 'Cache-Control': 'no-store' });
        res.end(r.body); return true;
      }
      if (req.method === 'GET' && action === 'stream.mp4') {
        if (cam.privacyMode) { res.writeHead(403); res.end('Privacy Mode'); return true; }
        const proxyReq = http.request({ hostname: '127.0.0.1', port: GO2RTC_PORT, path: `/api/stream.mp4?src=${encodeURIComponent(go2Src)}`, method: 'GET' }, (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 200, { 'Content-Type': proxyRes.headers['content-type'] || 'video/mp4', 'Cache-Control': 'no-store' });
          proxyRes.pipe(res);
        });
        proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end('Stream unavailable'); } });
        req.on('close', () => proxyReq.destroy()); proxyReq.end(); return true;
      }
      if (req.method === 'GET' && action === 'mjpeg') {
        if (cam.privacyMode) { res.writeHead(403); res.end('Privacy Mode'); return true; }
        const auth = buildBasicAuth(cam.username, cam.password);
        const targetOpts = this.go2rtcReady
          ? { hostname: '127.0.0.1', port: GO2RTC_PORT, path: `/api/stream.mjpeg?src=${encodeURIComponent(go2Src)}`, headers: {} }
          : { hostname: cam.ip, port: 80, path: '/mjpeg', headers: auth ? { Authorization: auth } : {} };
        const proxyReq = http.request({ ...targetOpts, method: 'GET' }, (proxyRes) => {
          res.writeHead(proxyRes.statusCode || 200, { 'Content-Type': proxyRes.headers['content-type'] || 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store' });
          proxyRes.pipe(res);
        });
        proxyReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end('MJPEG unavailable'); } });
        req.on('close', () => proxyReq.destroy()); proxyReq.end(); return true;
      }
      if (req.method === 'GET' && action === 'config') {
        try { sendJson(200, await this.getOpenIPCConfig(camId)); }
        catch (e) { sendJson(200, { _offline: true, error: e.message || 'Camera offline' }); }
        return true;
      }
      if (req.method === 'GET' && action === 'sd' && !extra) {
        sendJson(200, { ok: true, sd: await this.pollCameraSd(cam) });
        return true;
      }
      if (req.method === 'POST' && action === 'sd' && extra === 'failsafe') {
        const b = JSON.parse((await readBody()).toString('utf8') || '{}');
        sendJson(200, await this.enableFailSafeSd(camId, b));
        return true;
      }
      if (req.method === 'POST' && action === 'sd' && extra === 'sync') {
        const b = JSON.parse((await readBody()).toString('utf8') || '{}');
        sendJson(200, await this.syncCameraSd(camId, { maxDays: Number(b.maxDays || 3), maxClips: Number(b.maxClips || 60) }));
        return true;
      }
      if (req.method === 'POST' && action === 'sd' && extra === 'action') {
        const b = JSON.parse((await readBody()).toString('utf8') || '{}');
        sendJson(200, await this.sdAction(camId, String(b.op || ''), b));
        return true;
      }
      if (req.method === 'GET' && action === 'sd' && extra === 'timeline') {
        sendJson(200, await this.getCameraSdTimeline(camId, url.searchParams.get('date') || ''));
        return true;
      }
      if (req.method === 'GET' && action === 'sd' && extra === 'file') {
        this.streamCameraSdFile(req, res, cam, url.searchParams.get('path') || '', url.searchParams.get('download') === '1');
        return true;
      }
      if (req.method === 'POST' && action === 'config') { sendJson(200, await this.setOpenIPCConfig(camId, JSON.parse((await readBody()).toString('utf8') || '{}'))); return true; }
      if (req.method === 'POST' && action === 'talk') { sendJson(200, await this.transcodeAndTalk(camId, await readBody(4 * 1024 * 1024))); return true; }
      if (req.method === 'POST' && action === 'siren') {
        let tone = null;
        try { tone = JSON.parse((await readBody(16384)).toString('utf8') || '{}').tone || null; } catch { /* ok */ }
        sendJson(200, await this.triggerSiren(camId, tone)); return true;
      }
      if (req.method === 'POST' && action === 'siren-cycle') {
        let tone = null;
        try { tone = JSON.parse((await readBody(16384)).toString('utf8') || '{}').tone || null; } catch { /* ok */ }
        sendJson(200, await this.startSirenCycle(camId, tone)); return true;
      }
      if (req.method === 'POST' && action === 'siren-stop') { sendJson(200, this.stopSirenCycle(camId)); return true; }
      if (req.method === 'POST' && action === 'timezone') {
        const b = JSON.parse((await readBody()).toString('utf8') || '{}');
        sendJson(200, await this.syncTimezoneToCamera(cam, b.timezone || this.state.settings.timezone)); return true;
      }
      if (req.method === 'POST' && action === 'motion') { sendJson(200, { ok: true, result: await this.evaluateMotionWithAi(cam, false) }); return true; }
      if (req.method === 'POST' && action === 'test-ai') { sendJson(200, { ok: true, result: await this.evaluateMotionWithAi(cam, true) }); return true; }
      if (req.method === 'POST' && action === 'reboot') { sendJson(200, await this.rebootCamera(camId)); return true; }

      sendJson(404, { error: 'Unknown camera endpoint' });
      return true;
    } catch (e) {
      if (!res.headersSent) sendJson(500, { error: e.message || String(e) });
      return true;
    }
  }
}
