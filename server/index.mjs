// Local backend server for House Control on Windows/Web + Govee Hybrid Service:
// - Govee Local LAN API (UDP 4001/4002/4003) for instant, cloud-free control of LAN-capable lights
// - Govee Cloud OpenAPI v2 (https://openapi.api.govee.com/router/api/v1) for all Wi-Fi Govee lights
// Automatically uses Local LAN when available for a device, and falls back to Cloud API for the rest!

import http from 'node:http';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { CameraService } from './cameras.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = process.env.HOUSE_DATA_DIR
  ? path.resolve(process.env.HOUSE_DATA_DIR)
  : path.join(ROOT_DIR, '.house-data');
const DIST_DIR = path.join(ROOT_DIR, 'web', 'dist');

fs.mkdirSync(DATA_DIR, { recursive: true });

const PORT = Number(process.env.BACKEND_PORT || 5200);

// ---------------------------------------------------------------------------
// Data files
// ---------------------------------------------------------------------------
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
fs.mkdirSync(BACKUPS_DIR, { recursive: true });

const FILES = {
  plan: path.join(DATA_DIR, 'plan.json'),
  defaultHomePlan: path.join(ROOT_DIR, 'web', 'public', 'plans', 'home.json'),
  settings: path.join(DATA_DIR, 'settings.json'),
  govee: path.join(DATA_DIR, 'govee.json'),
  homeassistant: path.join(DATA_DIR, 'homeassistant.json'),
  hue: path.join(DATA_DIR, 'hue.json'),
  tuya: path.join(DATA_DIR, 'tuya.json'),
  schedules: path.join(DATA_DIR, 'schedules.json'),
  modes: path.join(DATA_DIR, 'modes.json'),
  cameraRules: path.join(DATA_DIR, 'camera-rules.json'),
  energyHistory: path.join(DATA_DIR, 'energy-history.json'),
  log: path.join(DATA_DIR, 'events.log'),
};

function readJSON(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

const recentEvents = [];

function logEvent(line, kind = 'system') {
  const stamp = new Date().toISOString();
  const entry = `${stamp}  ${line}\n`;
  recentEvents.push({ ts: Date.now(), kind, message: line });
  if (recentEvents.length > 100) recentEvents.shift();
  try {
    fs.appendFileSync(FILES.log, entry, 'utf8');
  } catch { /* ignore */ }
  console.log(`[HouseControl] ${line}`);
}

// ---------------------------------------------------------------------------
// Plan Store + Automatic Snapshot Backups
// ---------------------------------------------------------------------------
class PlanStore {
  constructor() {
    const settings = readJSON(FILES.settings, { plan: 'home' });
    this.activePlan = settings.plan || 'home';
    if (this.activePlan === 'custom' && !this.hasCustomPlan) {
      this.activePlan = 'home';
    }
  }

  get hasCustomPlan() {
    return fs.existsSync(FILES.plan);
  }

  customPlan() {
    return readJSON(FILES.plan, null);
  }

  currentPlanObject() {
    if (this.hasCustomPlan) return this.customPlan();
    return readJSON(FILES.defaultHomePlan, { name: 'Home', rooms: [], lights: [], acs: [], furniture: [], scenes: [] });
  }

  select(plan) {
    if (!['home', 'studio', 'custom'].includes(plan)) return;
    if (plan === 'custom' && !this.hasCustomPlan) return;
    this.activePlan = plan;
    writeJSON(FILES.settings, { plan });
  }

  createSnapshot(config, reason = 'Auto-save') {
    try {
      const now = new Date();
      const id = `plan-${now.toISOString().replace(/[:.]/g, '-')}.json`;
      const payload = {
        id,
        timestamp: now.toISOString(),
        reason,
        name: config.name || 'Home',
        roomsCount: (config.rooms || []).length,
        furnitureCount: (config.furniture || []).length,
        lightsCount: (config.lights || []).length,
        config,
      };
      writeJSON(path.join(BACKUPS_DIR, id), payload);
      // Prune to most recent 25 snapshots
      const files = fs.readdirSync(BACKUPS_DIR)
        .filter((f) => f.startsWith('plan-') && f.endsWith('.json'))
        .sort()
        .reverse();
      for (const old of files.slice(25)) {
        try { fs.unlinkSync(path.join(BACKUPS_DIR, old)); } catch { /* ignore */ }
      }
    } catch (e) {
      console.warn('[PlanStore] Failed to write snapshot backup:', e.message);
    }
  }

  listBackups() {
    try {
      const files = fs.readdirSync(BACKUPS_DIR)
        .filter((f) => f.startsWith('plan-') && f.endsWith('.json'))
        .sort()
        .reverse();
      return files.map((f) => {
        const fullPath = path.join(BACKUPS_DIR, f);
        const data = readJSON(fullPath, null);
        if (!data) return null;
        let stat = null;
        try { stat = fs.statSync(fullPath); } catch { /* ignore */ }
        return {
          id: data.id || f,
          filename: data.id || f,
          timestamp: data.timestamp,
          mtime: data.timestamp ? new Date(data.timestamp).getTime() : (stat?.mtimeMs || Date.now()),
          size: stat?.size || 2048,
          reason: data.reason || 'Snapshot',
          name: data.name || 'Home',
          roomsCount: data.roomsCount ?? (data.config?.rooms?.length || 0),
          furnitureCount: data.furnitureCount ?? (data.config?.furniture?.length || 0),
          lightsCount: data.lightsCount ?? (data.config?.lights?.length || 0),
        };
      }).filter(Boolean);
    } catch {
      return [];
    }
  }

  restoreBackup(id) {
    const clean = path.basename(String(id || ''));
    const targetPath = path.join(BACKUPS_DIR, clean);
    const snap = readJSON(targetPath, null);
    if (!snap?.config) throw new Error('Snapshot backup not found');
    const prev = this.currentPlanObject();
    if (prev?.rooms?.length) this.createSnapshot(prev, 'Before restore');
    writeJSON(FILES.plan, snap.config);
    try { writeJSON(FILES.defaultHomePlan, snap.config); } catch { /* ignore */ }
    this.select('custom');
    logEvent(`Restored floor plan snapshot: ${clean}`);
    return snap.config;
  }

  saveCustom(config, reason = 'Editor save') {
    if (!config || typeof config !== 'object' || !Array.isArray(config.rooms)) {
      throw new Error('This file is not a House Control floor plan (no "rooms" list).');
    }
    this.createSnapshot(config, reason);
    writeJSON(FILES.plan, config);
    try { writeJSON(FILES.defaultHomePlan, config); } catch { /* ignore */ }
    this.select('custom');
  }

  bootPayload() {
    const boot = {
      platform: 'web',
      plan: this.activePlan,
      hasCustomPlan: this.hasCustomPlan,
    };
    if (this.activePlan === 'custom') {
      const custom = this.customPlan();
      if (custom) boot.config = custom;
    }
    return boot;
  }
}

const plans = new PlanStore();

// ---------------------------------------------------------------------------
// Govee Hybrid Service (Local LAN UDP 4001-4003 + Cloud OpenAPI v2)
// ---------------------------------------------------------------------------
const GOVEE_MULTICAST = '239.255.255.250';
const GOVEE_SCAN_PORT = 4001;
const GOVEE_LISTEN_PORT = 4002;
const GOVEE_CONTROL_PORT = 4003;
const GOVEE_OPENAPI_BASE = 'https://openapi.api.govee.com/router/api/v1';

function rgbToHex(r, g, b) {
  const byte = (v) => Math.max(0, Math.min(255, Math.round(v || 0))).toString(16).padStart(2, '0');
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

function hexToRgb(hex) {
  const s = String(hex || '').trim().replace(/^#/, '');
  if (s.length !== 6) return null;
  const v = parseInt(s, 16);
  if (Number.isNaN(v)) return null;
  return { r: (v >> 16) & 0xff, g: (v >> 8) & 0xff, b: v & 0xff };
}

function rgbToInt({ r, g, b }) {
  return ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff);
}

function intToHex(val) {
  const n = Number(val) || 0;
  return rgbToHex((n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff);
}

class GoveeService {
  constructor(onStateUpdate) {
    this.onStateUpdate = onStateUpdate;
    // Saved config: { enabled: true, apiKey: '', devices: { [id]: { id, ip, sku, name, viaCloud, ... } } }
    const saved = readJSON(FILES.govee, { enabled: true, apiKey: '', devices: {} });
    this.enabled = saved.enabled !== false;
    this.apiKey = saved.apiKey || '';
    this.devices = new Map(Object.entries(saved.devices || {}));
    this.states = new Map();
    this.socket = null;
    this.socketReady = false;
    this.initSocket();
    if (this.apiKey) {
      this.fetchCloudDevices().catch((e) => console.warn('[Govee Cloud] Startup fetch error:', e.message));
    }
  }

  save() {
    const obj = {
      enabled: this.enabled,
      apiKey: this.apiKey,
      devices: Object.fromEntries(this.devices.entries()),
    };
    writeJSON(FILES.govee, obj);
  }

  get info() {
    const list = [...this.devices.values()];
    const lanCount = list.filter((d) => d.ip).length;
    const cloudCount = list.filter((d) => d.viaCloud && !d.ip).length;
    const parts = [];
    if (lanCount) parts.push(`${lanCount} LAN`);
    if (cloudCount) parts.push(`${cloudCount} Cloud`);
    return {
      connected: this.enabled,
      hasApiKey: Boolean(this.apiKey),
      apiKeyPreview: this.apiKey ? `${this.apiKey.slice(0, 6)}…${this.apiKey.slice(-4)}` : '',
      count: list.length,
      lanCount,
      cloudCount,
      name: parts.length ? parts.join(' + ') : (this.apiKey ? 'Govee Cloud + LAN' : 'Govee LAN'),
    };
  }

  initSocket() {
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', (err) => {
        console.warn(`[Govee LAN] UDP socket error on port ${GOVEE_LISTEN_PORT}: ${err.message}`);
      });
      sock.on('message', (msg, rinfo) => {
        this.handleMessage(msg, rinfo);
      });
      sock.bind(GOVEE_LISTEN_PORT, () => {
        this.socketReady = true;
        try {
          sock.setBroadcast(true);
          for (const iface of this.localInterfaces()) {
            try {
              sock.addMembership(GOVEE_MULTICAST, iface);
            } catch { /* ignore per-interface errors */ }
          }
        } catch (e) {
          console.warn('[Govee LAN] Multicast setup warning:', e.message);
        }
        logEvent(`Govee LAN listening on UDP port ${GOVEE_LISTEN_PORT}`);
        this.scan();
      });
      this.socket = sock;
    } catch (e) {
      console.warn('[Govee LAN] Failed to initialize UDP socket:', e.message);
    }
  }

  localInterfaces() {
    const out = [];
    const nets = os.networkInterfaces();
    for (const list of Object.values(nets)) {
      for (const net of list || []) {
        if (net.family === 'IPv4' && !net.internal) out.push(net.address);
      }
    }
    return out;
  }

  handleMessage(raw, rinfo) {
    let packet;
    try {
      packet = JSON.parse(raw.toString('utf8'));
    } catch {
      return;
    }
    const msg = packet?.msg;
    if (!msg) return;

    if (msg.cmd === 'scan' && msg.data) {
      const d = msg.data;
      const ip = d.ip || rinfo.address;
      const id = d.device || ip;
      const sku = d.sku || 'Govee Light';
      const existing = this.devices.get(id) || {};
      const entry = {
        ...existing,
        id,
        ip,
        sku: sku || existing.sku,
        name: existing.name || (d.deviceName ? `${d.deviceName}` : `Govee ${sku} (${ip.split('.').pop()})`),
        bleVersionHard: d.bleVersionHard,
        wifiVersionSoft: d.wifiVersionSoft,
        capabilities: existing.capabilities || ['brightness', 'temp', 'color'],
        online: true,
        lastSeen: Date.now(),
      };
      this.devices.set(id, entry);
      if (!this.enabled) this.enabled = true;
      this.save();
      logEvent(`Discovered Govee LAN device: ${entry.name} [${id}] at ${ip} (SKU: ${sku})`);
      this.requestStatus(entry);
    } else if (msg.cmd === 'devStatus' && msg.data) {
      const data = msg.data;
      const entry = [...this.devices.values()].find((d) => d.ip === rinfo.address);
      if (!entry) return;
      entry.online = true;
      entry.lastSeen = Date.now();

      const state = {};
      if (data.onOff !== undefined) state.on = Boolean(data.onOff);
      if (typeof data.brightness === 'number') {
        state.brightness = Math.max(0.05, Math.min(1, data.brightness / 100));
      }
      const kelvin = Number(data.colorTemInKelvin || 0);
      if (kelvin > 0) {
        state.temp = Math.max(2200, Math.min(6500, kelvin));
        state.color = null;
      } else if (data.color && typeof data.color === 'object') {
        const { r = 0, g = 0, b = 0 } = data.color;
        if (r > 0 || g > 0 || b > 0) {
          state.color = rgbToHex(r, g, b);
        }
      }
      this.states.set(entry.id, { ...(this.states.get(entry.id) || {}), ...state, updatedAt: Date.now() });
      this.onStateUpdate?.(entry.id, state);
    }
  }

  // -------------------------------------------------------------------------
  // Govee Cloud OpenAPI v2
  // -------------------------------------------------------------------------
  async setApiKey(rawKey) {
    const key = String(rawKey || '').trim();
    if (!key) {
      this.apiKey = '';
      this.save();
      return this.listDevices();
    }
    this.apiKey = key;
    this.enabled = true;
    const devices = await this.fetchCloudDevices();
    this.save();
    return devices;
  }

  async fetchCloudDevices() {
    if (!this.apiKey) throw new Error('Enter a Govee API Key first');
    const res = await fetch(`${GOVEE_OPENAPI_BASE}/user/devices`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Govee-API-Key': this.apiKey,
      },
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error('Govee API Key was rejected (401 Unauthorized). Check the key from your email.');
    }
    if (!res.ok) {
      throw new Error(`Govee Cloud API returned HTTP ${res.status}`);
    }
    const body = await res.json();
    if (body.code && body.code !== 200) {
      throw new Error(body.message || `Govee API error code ${body.code}`);
    }
    const list = Array.isArray(body.data) ? body.data : [];
    for (const d of list) {
      const id = d.device;
      if (!id) continue;
      // Filter to lights, switches, sockets, or devices with powerSwitch
      const rawCaps = Array.isArray(d.capabilities) ? d.capabilities : [];
      const hasPower = rawCaps.some((c) => c.instance === 'powerSwitch');
      if (!hasPower && d.type && !String(d.type).includes('light') && !String(d.type).includes('socket') && !String(d.type).includes('switch')) {
        continue;
      }
      const caps = [];
      if (rawCaps.some((c) => c.instance === 'brightness')) caps.push('brightness');
      if (rawCaps.some((c) => c.instance === 'colorTemperatureK')) caps.push('temp');
      if (rawCaps.some((c) => c.instance === 'colorRgb')) caps.push('color');

      const existing = this.devices.get(id) || {};
      const entry = {
        ...existing,
        id,
        sku: d.sku || existing.sku || 'Govee',
        name: d.deviceName || existing.name || `Govee ${d.sku || 'Light'}`,
        capabilities: caps.length ? caps : (existing.capabilities || ['brightness', 'temp', 'color']),
        viaCloud: true,
        online: existing.online ?? true,
        lastSeen: Date.now(),
      };
      this.devices.set(id, entry);
    }
    this.save();
    logEvent(`Fetched ${list.length} device(s) from Govee Cloud OpenAPI`);
    return this.listDevices();
  }

  async sendCloudControl(dev, capability) {
    if (!this.apiKey) throw new Error('No Govee Cloud API key configured for this cloud device');
    const res = await fetch(`${GOVEE_OPENAPI_BASE}/device/control`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Govee-API-Key': this.apiKey,
      },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        payload: {
          sku: dev.sku,
          device: dev.id,
          capability,
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`Govee Cloud control failed (HTTP ${res.status})`);
    }
    const data = await res.json();
    if (data.code && data.code !== 200) {
      throw new Error(data.message || `Govee Cloud error ${data.code}`);
    }
  }

  async fetchCloudState(dev) {
    if (!this.apiKey || !dev?.viaCloud || !dev?.sku) return;
    try {
      const res = await fetch(`${GOVEE_OPENAPI_BASE}/device/state`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Govee-API-Key': this.apiKey,
        },
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          payload: {
            sku: dev.sku,
            device: dev.id,
          },
        }),
      });
      if (!res.ok) return;
      const body = await res.json();
      const caps = body?.payload?.capabilities;
      if (!Array.isArray(caps)) return;

      const state = {};
      for (const c of caps) {
        const val = c?.state?.value;
        if (c.instance === 'online' && typeof val === 'boolean') {
          dev.online = val;
        } else if (c.instance === 'powerSwitch' && val !== undefined) {
          state.on = Boolean(val);
        } else if (c.instance === 'brightness' && typeof val === 'number') {
          state.brightness = Math.max(0.05, Math.min(1, val / 100));
        } else if (c.instance === 'colorTemperatureK' && typeof val === 'number' && val > 0) {
          state.temp = Math.max(2200, Math.min(6500, val));
          state.color = null;
        } else if (c.instance === 'colorRgb' && typeof val === 'number' && val > 0) {
          state.color = intToHex(val);
        }
      }
      if (Object.keys(state).length) {
        this.states.set(dev.id, { ...(this.states.get(dev.id) || {}), ...state, updatedAt: Date.now() });
        this.onStateUpdate?.(dev.id, state);
      }
    } catch { /* ignore transient cloud poll errors */ }
  }

  // -------------------------------------------------------------------------
  // Local LAN UDP methods
  // -------------------------------------------------------------------------
  sendUDP(ip, port, payload) {
    return new Promise((resolve, reject) => {
      const buf = Buffer.from(JSON.stringify(payload), 'utf8');
      const sock = this.socketReady ? this.socket : dgram.createSocket('udp4');
      sock.send(buf, 0, buf.length, port, ip, (err) => {
        if (!this.socketReady) {
          try { sock.close(); } catch { /* ignore */ }
        }
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async scan(waitMs = 1500) {
    const payload = { msg: { cmd: 'scan', data: { account_topic: 'reserve' } } };
    const buf = Buffer.from(JSON.stringify(payload), 'utf8');

    if (this.socketReady && this.socket) {
      try {
        this.socket.send(buf, 0, buf.length, GOVEE_SCAN_PORT, GOVEE_MULTICAST);
      } catch { /* ignore */ }
      for (const iface of this.localInterfaces()) {
        try {
          this.socket.setMulticastInterface(iface);
          this.socket.send(buf, 0, buf.length, GOVEE_SCAN_PORT, GOVEE_MULTICAST);
        } catch { /* ignore */ }
        const parts = iface.split('.');
        if (parts.length === 4) {
          const bcast = `${parts[0]}.${parts[1]}.${parts[2]}.255`;
          try {
            this.socket.send(buf, 0, buf.length, GOVEE_SCAN_PORT, bcast);
          } catch { /* ignore */ }
        }
      }
    }

    for (const dev of this.devices.values()) {
      if (dev.ip) {
        try {
          await this.sendUDP(dev.ip, GOVEE_SCAN_PORT, payload);
          await this.requestStatus(dev);
        } catch { /* ignore */ }
      }
    }

    if (this.apiKey) {
      try { await this.fetchCloudDevices(); } catch { /* ignore */ }
    }

    await new Promise((r) => setTimeout(r, waitMs));
    return this.listDevices();
  }

  async addManualDevice({ ip, name, sku = 'H6xxx' }) {
    const cleanIp = String(ip || '').trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(cleanIp)) {
      throw new Error('Enter a valid IPv4 address (e.g. 192.168.1.50)');
    }
    let existing = [...this.devices.values()].find((d) => d.ip === cleanIp);
    const id = existing?.id || `govee_${cleanIp.replace(/\./g, '_')}`;
    const entry = {
      ...existing,
      id,
      ip: cleanIp,
      sku: sku.trim() || existing?.sku || 'Govee LAN',
      name: (name && name.trim()) || existing?.name || `Govee (${cleanIp})`,
      capabilities: existing?.capabilities || ['brightness', 'temp', 'color'],
      online: true,
      lastSeen: Date.now(),
    };
    this.devices.set(id, entry);
    this.enabled = true;
    this.save();
    try {
      await this.sendUDP(cleanIp, GOVEE_SCAN_PORT, { msg: { cmd: 'scan', data: { account_topic: 'reserve' } } });
      await this.requestStatus(entry);
    } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 400));
    return entry;
  }

  renameDevice(id, name) {
    const dev = this.devices.get(id);
    if (!dev) throw new Error('Device not found');
    dev.name = String(name || '').trim() || dev.name;
    this.save();
    return dev;
  }

  removeDevice(id) {
    this.devices.delete(id);
    this.states.delete(id);
    this.save();
  }

  disconnect() {
    this.enabled = false;
    this.save();
  }

  async requestStatus(dev) {
    if (dev?.ip) {
      await this.sendUDP(dev.ip, GOVEE_CONTROL_PORT, { msg: { cmd: 'devStatus', data: {} } });
    } else if (dev?.viaCloud && this.apiKey) {
      await this.fetchCloudState(dev);
    }
  }

  listDevices() {
    return [...this.devices.values()].map((d) => {
      const mode = d.ip && d.viaCloud ? 'LAN + Cloud' : d.ip ? `LAN (${d.ip})` : 'Cloud API';
      return {
        service: 'govee',
        id: d.id,
        name: d.name || `Govee ${d.sku}`,
        kind: 'light',
        online: d.online !== false,
        capabilities: d.capabilities || ['brightness', 'temp', 'color'],
        detail: `${d.sku || 'Govee'} · ${mode}`,
        ip: d.ip || null,
        viaCloud: Boolean(d.viaCloud),
        sku: d.sku,
      };
    });
  }

  async sendCommand(id, patch, state) {
    const dev = this.devices.get(id) || [...this.devices.values()].find((d) => d.ip === id);
    if (!dev) throw new Error(`Govee device "${id}" not found`);

    const effective = { ...patch };
    if (effective.on === undefined && state?.on === true && ('brightness' in effective || 'temp' in effective || 'color' in effective)) {
      effective.on = true;
    }

    // Prefer fast Local LAN if the device has a known LAN IP; otherwise use Govee Cloud OpenAPI
    if (dev.ip) {
      if ('on' in effective) {
        await this.sendUDP(dev.ip, GOVEE_CONTROL_PORT, {
          msg: { cmd: 'turn', data: { value: effective.on ? 1 : 0 } },
        });
      }
      if ('brightness' in effective && effective.on !== false) {
        const value = Math.max(1, Math.min(100, Math.round(effective.brightness * 100)));
        await this.sendUDP(dev.ip, GOVEE_CONTROL_PORT, {
          msg: { cmd: 'brightness', data: { value } },
        });
      }
      if ('color' in effective && effective.color && effective.on !== false) {
        const rgb = hexToRgb(effective.color);
        if (rgb) {
          await this.sendUDP(dev.ip, GOVEE_CONTROL_PORT, {
            msg: { cmd: 'colorwc', data: { color: rgb, colorTemInKelvin: 0 } },
          });
        }
      } else if ('temp' in effective && effective.temp && effective.on !== false) {
        const kelvin = Math.max(2000, Math.min(9000, Math.round(effective.temp)));
        await this.sendUDP(dev.ip, GOVEE_CONTROL_PORT, {
          msg: { cmd: 'colorwc', data: { color: { r: 0, g: 0, b: 0 }, colorTemInKelvin: kelvin } },
        });
      }
      logEvent(`${dev.name} (${dev.ip}) [Govee LAN] ${JSON.stringify(patch)} → ok`);
    } else if (dev.viaCloud) {
      if ('on' in effective) {
        await this.sendCloudControl(dev, {
          type: 'devices.capabilities.on_off',
          instance: 'powerSwitch',
          value: effective.on ? 1 : 0,
        });
      }
      if ('brightness' in effective && effective.on !== false) {
        const value = Math.max(1, Math.min(100, Math.round(effective.brightness * 100)));
        await this.sendCloudControl(dev, {
          type: 'devices.capabilities.range',
          instance: 'brightness',
          value,
        });
      }
      if ('color' in effective && effective.color && effective.on !== false) {
        const rgb = hexToRgb(effective.color);
        if (rgb) {
          await this.sendCloudControl(dev, {
            type: 'devices.capabilities.color_setting',
            instance: 'colorRgb',
            value: rgbToInt(rgb),
          });
        }
      } else if ('temp' in effective && effective.temp && effective.on !== false) {
        const kelvin = Math.max(2000, Math.min(9000, Math.round(effective.temp)));
        await this.sendCloudControl(dev, {
          type: 'devices.capabilities.color_setting',
          instance: 'colorTemperatureK',
          value: kelvin,
        });
      }
      logEvent(`${dev.name} (${dev.sku}) [Govee Cloud] ${JSON.stringify(patch)} → ok`);
    } else {
      throw new Error(`Device "${dev.name}" has neither a LAN IP nor a Cloud API key`);
    }

    const prev = this.states.get(dev.id) || {};
    this.states.set(dev.id, { ...prev, ...patch, updatedAt: Date.now() });
  }

  async fetchDynamicScenes(deviceOrId) {
    const dev = typeof deviceOrId === 'string'
      ? (this.devices.get(deviceOrId) || [...this.devices.values()].find((d) => d.ip === deviceOrId))
      : deviceOrId;

    const curated = [
      { id: 'preset:sunset', name: 'Sunset Glow', color: '#ff7a33', brightness: 0.78, kind: 'preset' },
      { id: 'preset:aurora', name: 'Aurora', color: '#38e8b0', brightness: 0.72, kind: 'preset' },
      { id: 'preset:fireplace', name: 'Fireplace', color: '#ff521b', brightness: 0.65, kind: 'preset' },
      { id: 'preset:candle', name: 'Candlelight', temp: 2200, brightness: 0.45, kind: 'preset' },
      { id: 'preset:cyberpunk', name: 'Cyberpunk', color: '#b44cff', brightness: 0.85, kind: 'preset' },
      { id: 'preset:ocean', name: 'Ocean Wave', color: '#2b95ff', brightness: 0.70, kind: 'preset' },
      { id: 'preset:movie', name: 'Cinema Dim', color: '#4c5fd7', brightness: 0.28, kind: 'preset' },
      { id: 'preset:festive', name: 'Holiday Red/Gold', color: '#ff3b30', brightness: 0.90, kind: 'preset' },
    ];

    if (!dev || !this.apiKey || !dev.viaCloud || !dev.sku) {
      return curated;
    }

    this.sceneCache ||= new Map();
    const cacheKey = `${dev.sku}:${dev.id}`;
    if (this.sceneCache.has(cacheKey)) {
      return [...this.sceneCache.get(cacheKey), ...curated];
    }

    try {
      const res = await fetch(`${GOVEE_OPENAPI_BASE}/device/scenes`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Govee-API-Key': this.apiKey,
        },
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          payload: { sku: dev.sku, device: dev.id },
        }),
        signal: AbortSignal.timeout(4500),
      });
      if (!res.ok) return curated;
      const body = await res.json();
      const caps = body?.payload?.capabilities || [];
      const cloudScenes = [];
      for (const c of caps) {
        if (c.instance === 'lightScene' && Array.isArray(c?.parameters?.options)) {
          for (const opt of c.parameters.options.slice(0, 16)) {
            if (opt?.name && opt?.value !== undefined) {
              cloudScenes.push({
                id: `cloud:${ JSON.stringify(opt.value) }`,
                name: opt.name,
                cloudValue: opt.value,
                kind: 'cloud',
              });
            }
          }
        }
      }
      if (cloudScenes.length) this.sceneCache.set(cacheKey, cloudScenes);
      return [...cloudScenes, ...curated];
    } catch {
      return curated;
    }
  }

  async applyDynamicScene(deviceId, effect) {
    const dev = this.devices.get(deviceId) || [...this.devices.values()].find((d) => d.ip === deviceId);
    if (!dev) throw new Error('Govee device not found');
    if (effect.kind === 'cloud' && effect.cloudValue !== undefined && dev.viaCloud && this.apiKey) {
      await this.sendCloudControl(dev, {
        type: 'devices.capabilities.on_off',
        instance: 'powerSwitch',
        value: 1,
      });
      await this.sendCloudControl(dev, {
        type: 'devices.capabilities.dynamic_scene',
        instance: 'lightScene',
        value: effect.cloudValue,
      });
      logEvent(`${dev.name} [Govee Cloud Scene] "${effect.name}" → ok`);
      return { on: true, brightness: 0.85, color: effect.color || '#ff9a3c' };
    }
    const patch = { on: true };
    if (effect.brightness) patch.brightness = effect.brightness;
    if (effect.color) patch.color = effect.color;
    else if (effect.temp) { patch.temp = effect.temp; patch.color = null; }
    await this.sendCommand(dev.id, patch, patch);
    return patch;
  }

  async pollAll(linkedIds) {
    const unique = [...new Set(linkedIds)];
    const batchSize = 4;
    for (let i = 0; i < unique.length; i += batchSize) {
      const slice = unique.slice(i, i + batchSize);
      await Promise.all(slice.map(async (id) => {
        const dev = this.devices.get(id);
        if (dev) {
          try { await this.requestStatus(dev); } catch { /* ignore */ }
        }
      }));
    }
  }
}

// ---------------------------------------------------------------------------
// SSE Clients & Hub Coordination
// ---------------------------------------------------------------------------
const sseClients = new Set();

function broadcastSSE(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

function activeLinks() {
  const plan = plans.activePlan === 'custom' ? plans.customPlan() : null;
  const map = new Map();
  if (!plan) return map;
  for (const [kind, key] of [['light', 'lights'], ['ac', 'acs']]) {
    for (const d of plan[key] || []) {
      if (d?.link?.service && d?.link?.id) {
        map.set(d.id, { kind, service: d.link.service, id: d.link.id });
      }
    }
  }
  return map;
}

const govee = new GoveeService((goveeDeviceId, lightState) => {
  const links = activeLinks();
  const lightsUpdate = {};
  for (const [appId, link] of links.entries()) {
    if (link.service === 'govee' && link.id === goveeDeviceId) {
      lightsUpdate[appId] = lightState;
    }
  }
  if (Object.keys(lightsUpdate).length) {
    broadcastSSE('incoming', { fn: 'applyRemote', args: [{ lights: lightsUpdate }] });
  }
});

// Local NVR, WebRTC/MSE/MJPEG Streaming Proxy & OpenIPC Camera Controller
const cameras = new CameraService({
  dataDir: DATA_DIR,
  port: PORT,
  logEvent,
  broadcastSSE,
  getLanIp: () => primaryLanIp(),
  getLightsSummary: () => {
    const plan = plans.currentPlanObject();
    const list = (plan.lights || []).filter((l) => !l.disabled);
    const links = activeLinks();
    let on = 0;
    for (const l of list) {
      const link = links.get(l.id);
      if (link?.service === 'govee' && govee.states.get(link.id)?.on) on++;
    }
    return { total: list.length, on };
  },
  onAlarmLightFlash: async (cam) => {
    try {
      const plan = plans.currentPlanObject();
      const targets = (plan.lights || []).filter((l) => !l.disabled && l.capabilities?.includes('color'));
      for (let i = 0; i < 3; i++) {
        const patch = { on: true, brightness: 1, color: i % 2 === 0 ? '#ff2020' : '#ffffff' };
        for (const l of targets) {
          await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch, state: patch }).catch(() => {});
        }
        await new Promise((r) => setTimeout(r, 450));
      }
      logEvent(`Alarm light flash triggered by ${cam.name}`, 'camera');
    } catch { /* ignore */ }
  },
  onMotionEvent: (cam, evt) => cameraRules.handleEvent(cam, evt),
});

// ---------------------------------------------------------------------------
// Camera Motion -> Govee Light Automation Rules + 7-Day Energy History Logger
// ---------------------------------------------------------------------------
class CameraRuleEngine {
  constructor() {
    this.rules = readJSON(FILES.cameraRules, []);
    if (!Array.isArray(this.rules)) this.rules = [];
    this.lastTriggeredAt = new Map();
  }

  save() {
    writeJSON(FILES.cameraRules, this.rules);
  }

  listPayload() {
    return { rules: this.rules };
  }

  upsert(entry = {}) {
    const clean = {
      id: entry.id || `camrule-${Date.now()}`,
      name: String(entry.name || 'Camera Motion Light').trim(),
      enabled: entry.enabled !== false,
      cameraId: String(entry.cameraId || '*'),
      detectKind: ['any', 'person', 'vehicle', 'pet', 'motion'].includes(entry.detectKind) ? entry.detectKind : 'any',
      onlyAfterSunset: entry.onlyAfterSunset !== false,
      action: ['scene', 'room_on', 'all_on', 'flash_cue'].includes(entry.action) ? entry.action : 'room_on',
      targetId: String(entry.targetId || ''),
      autoOffMinutes: Math.max(0, Math.min(120, Number(entry.autoOffMinutes) || 0)),
      cooldownSec: Math.max(10, Math.min(3600, Number(entry.cooldownSec) || 60)),
    };
    const idx = this.rules.findIndex((r) => r.id === clean.id);
    if (idx >= 0) this.rules[idx] = clean;
    else this.rules.push(clean);
    this.save();
    return this.listPayload();
  }

  toggle(id) {
    const r = this.rules.find((x) => x.id === id);
    if (r) {
      r.enabled = !r.enabled;
      this.save();
    }
    return this.listPayload();
  }

  remove(id) {
    this.rules = this.rules.filter((x) => x.id !== id);
    this.save();
    return this.listPayload();
  }

  async runRule(rule, camName = 'Camera') {
    if (!rule) return { ok: false };
    if (rule.action === 'flash_cue') {
      const plan = plans.currentPlanObject();
      const firstRgb = (plan.lights || []).find((l) => !l.disabled && l.capabilities?.includes('color'));
      if (firstRgb) {
        const prev = { on: false, brightness: 0.7 };
        await handleBridgeMessage({ type: 'command', kind: 'light', id: firstRgb.id, patch: { on: true, brightness: 1, color: '#38bdf8' }, state: { on: true, brightness: 1, color: '#38bdf8' } }).catch(() => {});
        broadcastSSE('incoming', { fn: 'applyRemote', args: [{ lights: { [firstRgb.id]: { on: true, brightness: 1, color: '#38bdf8' } } }] });
        setTimeout(() => {
          handleBridgeMessage({ type: 'command', kind: 'light', id: firstRgb.id, patch: prev, state: prev }).catch(() => {});
          broadcastSSE('incoming', { fn: 'applyRemote', args: [{ lights: { [firstRgb.id]: prev } }] });
        }, 1800);
      }
    } else {
      await scheduler.executeSchedule({
        name: `Camera Rule: ${rule.name} (${camName})`,
        action: rule.action,
        targetId: rule.targetId,
      });
      if (rule.autoOffMinutes > 0 && (rule.action === 'room_on' || rule.action === 'all_on')) {
        const target = rule.action === 'room_on' && rule.targetId ? `room:${rule.targetId}` : 'all';
        scheduler.startSleepTimer({ target, minutes: rule.autoOffMinutes, label: rule.name });
      }
    }
    logEvent(`Camera automation "${rule.name}" ran on ${camName} alert`, 'camera');
    return { ok: true };
  }

  async handleEvent(cam, evt) {
    const now = Date.now();
    const d = new Date(now);
    const curMins = d.getHours() * 60 + d.getMinutes();
    const sun = computeSunTimes(d);
    const isDark = curMins >= sun.sunsetMins - 20 || curMins <= sun.sunriseMins + 15;

    for (const rule of this.rules) {
      if (!rule.enabled) continue;
      if (rule.cameraId !== '*' && rule.cameraId !== cam.id) continue;
      if (rule.detectKind !== 'any' && rule.detectKind !== evt.kind) continue;
      if (rule.onlyAfterSunset && !isDark) continue;
      const prevAt = this.lastTriggeredAt.get(rule.id) || 0;
      if (now - prevAt < (rule.cooldownSec || 60) * 1000) continue;
      this.lastTriggeredAt.set(rule.id, now);
      await this.runRule(rule, cam.name);
    }
  }
}

const cameraRules = new CameraRuleEngine();

function sampleEnergyHistory(elapsedMs = 300_000) {
  try {
    const plan = plans.currentPlanObject();
    const lights = (plan.lights || []).filter((l) => !l.disabled);
    const links = activeLinks();
    const hours = elapsedMs / 3_600_000;
    const byRoom = {};
    let totalWh = 0;

    for (const l of lights) {
      const link = links.get(l.id);
      const st = link?.service === 'govee' ? govee.states.get(link.id) : null;
      if (st?.on) {
        const maxW = Number(l.watts) || 10;
        const bri = l.capabilities?.includes('brightness') ? Math.max(0.05, Math.min(1, Number(st.brightness ?? 1))) : 1;
        const w = maxW * (0.15 + 0.85 * bri);
        const wh = w * hours;
        totalWh += wh;
        const rm = l.room || 'other';
        byRoom[rm] = Math.round(((byRoom[rm] || 0) + wh) * 100) / 100;
      }
    }

    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const hist = readJSON(FILES.energyHistory, {});
    const dayEntry = hist[today] || { wh: 0, byRoom: {} };
    dayEntry.wh = Math.round((dayEntry.wh + totalWh) * 100) / 100;
    for (const [rm, wh] of Object.entries(byRoom)) {
      dayEntry.byRoom[rm] = Math.round(((dayEntry.byRoom[rm] || 0) + wh) * 100) / 100;
    }
    hist[today] = dayEntry;

    // Keep last 14 days
    const keys = Object.keys(hist).sort();
    for (const oldKey of keys.slice(0, Math.max(0, keys.length - 14))) {
      delete hist[oldKey];
    }
    writeJSON(FILES.energyHistory, hist);
  } catch { /* ignore */ }
}

function getEnergyHistoryPayload() {
  const hist = readJSON(FILES.energyHistory, {});
  const days = [];
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  let weekWh = 0;
  const roomTotals = {};

  for (let offset = 6; offset >= 0; offset--) {
    const d = new Date(Date.now() - offset * 86_400_000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const entry = hist[key] || { wh: 0, byRoom: {} };
    const wh = Number(entry.wh) || 0;
    weekWh += wh;
    for (const [rm, rWh] of Object.entries(entry.byRoom || {})) {
      roomTotals[rm] = (roomTotals[rm] || 0) + Number(rWh || 0);
    }
    days.push({
      date: key,
      label: offset === 0 ? 'Today' : weekday[d.getDay()],
      wh: Math.round(wh * 10) / 10,
      kwh: Math.round((wh / 1000) * 1000) / 1000,
    });
  }

  return {
    days,
    todayKwh: days[days.length - 1]?.kwh || 0,
    weekKwh: Math.round((weekWh / 1000) * 1000) / 1000,
    roomTotals,
  };
}

setInterval(() => sampleEnergyHistory(300_000), 300_000);

for (const sig of ['SIGINT', 'SIGTERM', 'exit']) {
  process.on(sig, () => {
    cameras.shutdown();
    if (sig !== 'exit') process.exit(0);
  });
}

// Periodically poll linked Govee devices (every 15s)
setInterval(() => {
  const links = activeLinks();
  const goveeIds = [...links.values()].filter((l) => l.service === 'govee').map((l) => l.id);
  if (goveeIds.length) govee.pollAll(goveeIds);
}, 15000);

// ---------------------------------------------------------------------------
// Home Assistant & Philips Hue Services
// ---------------------------------------------------------------------------
class HomeAssistantService {
  constructor() {
    const saved = readJSON(FILES.homeassistant, { connected: false, url: '', token: '', name: '' });
    this.connected = Boolean(saved.connected && saved.url && saved.token);
    this.url = (saved.url || '').replace(/\/+$/, '');
    this.token = saved.token || '';
    this.name = saved.name || 'Home Assistant';
    this.version = saved.version || '';
  }

  save() {
    writeJSON(FILES.homeassistant, {
      connected: this.connected,
      url: this.url,
      token: this.token,
      name: this.name,
      version: this.version,
    });
  }

  get info() {
    return {
      connected: this.connected,
      url: this.url,
      name: this.name,
      version: this.version,
    };
  }

  async discover() {
    const candidates = ['http://homeassistant.local:8123', 'http://127.0.0.1:8123'];
    const found = [];
    for (const base of candidates) {
      try {
        const res = await fetch(`${base}/manifest.json`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) found.push({ name: 'Home Assistant', url: base });
      } catch { /* ignore */ }
    }
    return found;
  }

  async connect(rawUrl, rawToken) {
    const cleanUrl = String(rawUrl || '').trim().replace(/\/+$/, '');
    const cleanToken = String(rawToken || '').trim();
    if (!cleanUrl || !cleanToken) throw new Error('Enter both the Home Assistant URL and Long-Lived Access Token');
    const res = await fetch(`${cleanUrl}/api/config`, {
      headers: { Authorization: `Bearer ${cleanToken}` },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401 || res.status === 403) throw new Error('Access token was rejected by Home Assistant');
    if (!res.ok) throw new Error(`Home Assistant returned HTTP ${res.status}`);
    const cfg = await res.json();
    this.url = cleanUrl;
    this.token = cleanToken;
    this.name = cfg.location_name || 'Home Assistant';
    this.version = cfg.version || '';
    this.connected = true;
    this.save();
    logEvent(`Connected to Home Assistant "${this.name}" at ${this.url}`);
  }

  disconnect() {
    this.connected = false;
    this.token = '';
    this.save();
  }

  async listDevices() {
    if (!this.connected) return [];
    const res = await fetch(`${this.url}/api/states`, {
      headers: { Authorization: `Bearer ${this.token}` },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) throw new Error(`Home Assistant HTTP ${res.status}`);
    const states = await res.json();
    const out = [];
    for (const s of states) {
      const [domain] = String(s.entity_id || '').split('.');
      const a = s.attributes || {};
      const name = a.friendly_name || s.entity_id;
      const online = s.state !== 'unavailable' && s.state !== 'unknown';
      if (domain === 'light' || domain === 'switch') {
        const modes = a.supported_color_modes || [];
        const caps = [];
        if (domain === 'light') {
          if (modes.some((m) => m !== 'onoff')) caps.push('brightness');
          if (modes.some((m) => m === 'color_temp' || m === 'hs' || m === 'rgb' || m === 'xy')) caps.push('temp');
          if (modes.some((m) => ['hs', 'rgb', 'rgbw', 'rgbww', 'xy'].includes(m))) caps.push('color');
        }
        out.push({
          service: 'homeassistant',
          id: s.entity_id,
          name,
          kind: 'light',
          online,
          capabilities: caps,
          detail: s.entity_id,
        });
      } else if (domain === 'climate') {
        out.push({
          service: 'homeassistant',
          id: s.entity_id,
          name,
          kind: 'ac',
          online,
          min: a.min_temp ?? 16,
          max: a.max_temp ?? 30,
          detail: s.entity_id,
        });
      } else if (domain === 'sensor' && a.device_class === 'temperature') {
        out.push({
          service: 'homeassistant',
          id: s.entity_id,
          name,
          kind: 'sensor',
          online,
          detail: `${s.state} ${a.unit_of_measurement || '°C'}`,
        });
      }
    }
    return out;
  }

  async sendCommand(id, patch) {
    if (!this.connected) throw new Error('Home Assistant is not connected');
    const [domain] = String(id).split('.');
    const callSvc = async (svcDomain, service, body) => {
      const res = await fetch(`${this.url}/api/services/${svcDomain}/${service}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ entity_id: id, ...body }),
      });
      if (!res.ok) throw new Error(`Home Assistant service ${svcDomain}.${service} failed (HTTP ${res.status})`);
    };
    if (domain === 'switch') {
      if ('on' in patch) await callSvc('switch', patch.on ? 'turn_on' : 'turn_off', {});
    } else if (domain === 'light') {
      if (patch.on === false) {
        await callSvc('light', 'turn_off', {});
      } else {
        const extra = {};
        if ('brightness' in patch) extra.brightness_pct = Math.round(patch.brightness * 100);
        if ('color' in patch && patch.color) {
          const rgb = hexToRgb(patch.color);
          if (rgb) extra.rgb_color = [rgb.r, rgb.g, rgb.b];
        } else if ('temp' in patch && patch.temp) {
          extra.kelvin = Math.round(patch.temp);
        }
        await callSvc('light', 'turn_on', extra);
      }
    } else if (domain === 'climate') {
      if (patch.on === false) await callSvc('climate', 'turn_off', {});
      else {
        if ('mode' in patch) await callSvc('climate', 'set_hvac_mode', { hvac_mode: patch.mode });
        if ('target' in patch) await callSvc('climate', 'set_temperature', { temperature: patch.target });
        if ('fan' in patch) await callSvc('climate', 'set_fan_mode', { fan_mode: patch.fan });
        if (patch.on === true && !('mode' in patch)) await callSvc('climate', 'turn_on', {});
      }
    }
  }
}

class HueService {
  constructor() {
    const saved = readJSON(FILES.hue, { connected: false, host: '', key: '', name: '', bridgeId: '' });
    this.connected = Boolean(saved.connected && saved.host && saved.key);
    this.host = saved.host || '';
    this.key = saved.key || '';
    this.name = saved.name || 'Hue Bridge';
    this.bridgeId = saved.bridgeId || '';
  }

  save() {
    writeJSON(FILES.hue, {
      connected: this.connected,
      host: this.host,
      key: this.key,
      name: this.name,
      bridgeId: this.bridgeId,
    });
  }

  get info() {
    return {
      connected: this.connected,
      host: this.host,
      name: this.name,
      bridgeId: this.bridgeId,
    };
  }

  async discover() {
    try {
      const res = await fetch('https://discovery.meethue.com', { signal: AbortSignal.timeout(3000) });
      if (!res.ok) return [];
      const list = await res.json();
      return (Array.isArray(list) ? list : []).map((b) => ({
        host: b.internalipaddress,
        bridgeId: b.id,
        name: b.name || 'Philips Hue Bridge',
      })).filter((b) => b.host);
    } catch {
      return [];
    }
  }

  async pair({ host, bridgeId, name }) {
    const cleanHost = String(host || '').trim();
    if (!cleanHost) throw new Error('Bridge IP address is required');
    const res = await fetch(`http://${cleanHost}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ devicetype: 'house_control#windows' }),
      signal: AbortSignal.timeout(4000),
    });
    const data = await res.json();
    const first = Array.isArray(data) ? data[0] : null;
    if (first?.error?.type === 101) {
      return { waiting: true };
    }
    if (first?.error) {
      throw new Error(first.error.description || 'Hue pairing error');
    }
    if (first?.success?.username) {
      this.host = cleanHost;
      this.key = first.success.username;
      this.bridgeId = bridgeId || '';
      this.name = name || 'Hue Bridge';
      this.connected = true;
      this.save();
      logEvent(`Paired with Philips Hue Bridge at ${this.host}`);
      return true;
    }
    throw new Error('Unexpected response from Hue Bridge');
  }

  disconnect() {
    this.connected = false;
    this.key = '';
    this.save();
  }

  async listDevices() {
    if (!this.connected) return [];
    const res = await fetch(`http://${this.host}/api/${this.key}/lights`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(`Hue Bridge HTTP ${res.status}`);
    const body = await res.json();
    return Object.entries(body || {}).map(([id, d]) => {
      const t = String(d.type || '').toLowerCase();
      const caps = [];
      if (!t.includes('on/off')) caps.push('brightness');
      if (t.includes('color') || t.includes('ambiance')) caps.push('temp');
      if (t.includes('color')) caps.push('color');
      return {
        service: 'hue',
        id,
        name: d.name || `Hue Light ${id}`,
        kind: 'light',
        online: d.state?.reachable !== false,
        capabilities: caps,
        detail: d.productname || d.modelid || 'Hue',
      };
    });
  }

  async sendCommand(id, patch) {
    if (!this.connected) throw new Error('Hue Bridge is not connected');
    const body = {};
    if ('on' in patch) body.on = Boolean(patch.on);
    if ('brightness' in patch && patch.on !== false) body.bri = Math.max(1, Math.min(254, Math.round(patch.brightness * 254)));
    if ('temp' in patch && patch.temp && patch.on !== false) {
      body.ct = Math.max(153, Math.min(500, Math.round(1_000_000 / patch.temp)));
    }
    await fetch(`http://${this.host}/api/${this.key}/lights/${id}/state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
}

const homeAssistant = new HomeAssistantService();
const hue = new HueService();

// ---------------------------------------------------------------------------
// AI Access Gateway State
// ---------------------------------------------------------------------------
function primaryLanIp() {
  const ifaces = govee.localInterfaces().filter((ip) => !ip.endsWith('.137.1') && !ip.endsWith('.56.1'));
  return ifaces.find((ip) => ip.startsWith('192.168.') || ip.startsWith('10.')) || ifaces[0] || '127.0.0.1';
}

const aiGateway = {
  state: 'off', // 'off' | 'live'
  reach: 'local',
  autoStop: '8h',
  control: true,
  edit: true,
  token: null,
  startedAt: null,
  stopsAt: null,
  activity: [],
  previousPlan: null,
  stopTimer: null,

  statusPayload() {
    const host = this.reach === 'local' ? `http://127.0.0.1:${PORT}` : `http://${primaryLanIp()}:${PORT}`;
    const link = this.state === 'live' && this.token ? `${host}/agent/${this.token}` : null;
    return {
      state: this.state,
      reach: this.reach,
      autoStop: this.autoStop,
      control: this.control,
      edit: this.edit,
      link,
      mcp: link ? `${link}/mcp` : null,
      startedAt: this.startedAt,
      stopsAt: this.stopsAt,
      activity: this.activity,
      canUndo: Boolean(this.previousPlan),
      tunnel: { installed: true },
    };
  },

  log(client, title, ok = true, quiet = false) {
    this.activity.push({ time: Date.now(), client: client || 'AI', title, ok, quiet });
    if (this.activity.length > 80) this.activity.shift();
    this.broadcast();
  },

  broadcast() {
    broadcastSSE('incoming', { fn: 'agentStatus', args: [this.statusPayload()] });
    broadcastSSE('incoming', { fn: 'agentLive', args: [this.state === 'live'] });
  },

  start(reach = this.reach) {
    this.reach = reach || this.reach;
    this.token = crypto.randomBytes(16).toString('base64url');
    this.state = 'live';
    this.startedAt = Date.now();
    clearTimeout(this.stopTimer);
    const hours = this.autoStop === '1h' ? 1 : this.autoStop === '8h' ? 8 : 0;
    this.stopsAt = hours ? Date.now() + hours * 3600_000 : null;
    if (hours) {
      this.stopTimer = setTimeout(() => this.stop(), hours * 3600_000);
    }
    this.log('House Control', 'Link is live');
  },

  stop() {
    clearTimeout(this.stopTimer);
    if (this.state === 'live') {
      this.state = 'off';
      this.token = null;
      this.stopsAt = null;
      this.log('House Control', 'Stopped — the link no longer works');
    } else {
      this.broadcast();
    }
  },

  updateSettings(patch) {
    if ('reach' in patch && patch.reach) this.reach = patch.reach;
    if ('control' in patch && patch.control != null) this.control = Boolean(patch.control);
    if ('edit' in patch && patch.edit != null) this.edit = Boolean(patch.edit);
    if ('autoStop' in patch && patch.autoStop) {
      this.autoStop = patch.autoStop;
      if (this.state === 'live') {
        clearTimeout(this.stopTimer);
        const hours = this.autoStop === '1h' ? 1 : this.autoStop === '8h' ? 8 : 0;
        this.stopsAt = hours ? Date.now() + hours * 3600_000 : null;
        if (hours) this.stopTimer = setTimeout(() => this.stop(), hours * 3600_000);
      }
    }
    this.broadcast();
  },

  undoPlan() {
    if (!this.previousPlan) return;
    plans.saveCustom(this.previousPlan);
    this.previousPlan = null;
    this.log('House Control', 'Undid the last floor plan change');
    broadcastSSE('reload', {});
  },
};

function getServicesInfo() {
  const tuyaSaved = readJSON(FILES.tuya, { configured: false, accessId: '', region: 'us' });
  return {
    govee: govee.info,
    smartlife: { connected: Boolean(tuyaSaved.configured), userCode: '', account: tuyaSaved.configured ? 'Tuya Cloud' : '' },
    homeassistant: homeAssistant.info,
    hue: hue.info,
    homekit: { connected: false, remote: true },
  };
}

// ---------------------------------------------------------------------------
// Smart Schedules & Sunrise / Sunset Automation Engine
// ---------------------------------------------------------------------------
function computeSunTimes(now = new Date()) {
  const start = new Date(now.getFullYear(), 0, 0);
  const dayOfYear = Math.floor((now - start) / 86400_000);
  // Seasonal curve for ~37°N latitude: sunrise ~05:45 (summer) to ~07:15 (winter), sunset ~17:00 (winter) to ~20:25 (summer)
  const season = Math.cos(((dayOfYear - 172) / 365) * 2 * Math.PI);
  const sunriseMins = Math.round(6 * 60 + 30 - season * 45);
  const sunsetMins = Math.round(18 * 60 + 40 + season * 100);
  const fmt = (mins) => `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
  return { sunrise: fmt(sunriseMins), sunset: fmt(sunsetMins), sunriseMins, sunsetMins };
}

function computeCircadianKelvin(now = new Date()) {
  const h = now.getHours() + now.getMinutes() / 60;
  if (h < 6) return 2200;
  if (h < 9) return Math.round(2200 + ((h - 6) / 3) * (4600 - 2200));
  if (h < 13) return Math.round(4600 + ((h - 9) / 4) * (5500 - 4600));
  if (h < 16.5) return Math.round(5500 - ((h - 13) / 3.5) * (5500 - 4200));
  if (h < 19.5) return Math.round(4200 - ((h - 16.5) / 3) * (4200 - 2900));
  if (h < 22) return Math.round(2900 - ((h - 19.5) / 2.5) * (2900 - 2200));
  return 2200;
}

const STARTUP_LNK = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup',
  'House Control Server.lnk'
);

function getWindowsAutostartStatus() {
  if (process.platform !== 'win32') {
    return {
      enabled: true,
      systemd: true,
      platform: process.platform,
    };
  }
  return {
    enabled: fs.existsSync(STARTUP_LNK),
    shortcutPath: STARTUP_LNK,
    vbsPath: path.join(ROOT_DIR, 'start-background.vbs'),
  };
}

async function setWindowsAutostart(enable) {
  if (process.platform !== 'win32') {
    return getWindowsAutostartStatus();
  }
  const vbsPath = path.join(ROOT_DIR, 'start-background.vbs');
  if (!enable) {
    try {
      if (fs.existsSync(STARTUP_LNK)) fs.unlinkSync(STARTUP_LNK);
      logEvent('Disabled Windows Startup auto-launch');
    } catch { /* ignore */ }
    return getWindowsAutostartStatus();
  }
  await new Promise((resolve, reject) => {
    const psScript = `$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('${STARTUP_LNK.replace(/'/g, "''")}'); $s.TargetPath = 'wscript.exe'; $s.Arguments = '"${vbsPath.replace(/'/g, "''")}"'; $s.WorkingDirectory = '${ROOT_DIR.replace(/'/g, "''")}'; $s.Description = 'House Control Govee LAN + 3D Smart Home Server'; $s.Save()`;
    execFile('powershell.exe', ['-NoProfile', '-Command', psScript], (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  logEvent('Enabled Windows Startup auto-launch');
  return getWindowsAutostartStatus();
}

const DESKTOP_KIOSK_LNK = path.join(os.homedir(), 'Desktop', 'House Control Surface Kiosk.lnk');

async function createSurfaceKioskShortcut() {
  const batPath = path.join(ROOT_DIR, 'start-surface-kiosk.bat');
  const vbsPath = path.join(ROOT_DIR, 'start-background.vbs');
  const batContent = [
    '@echo off',
    'title House Control Surface Kiosk Launcher',
    `wscript.exe "${vbsPath}"`,
    'timeout /t 2 /nobreak >nul',
    `start "" msedge.exe --app="http://localhost:${PORT}/?surface=1" --start-fullscreen`,
  ].join('\r\n');
  fs.writeFileSync(batPath, batContent, 'utf8');

  await new Promise((resolve, reject) => {
    const psScript = `$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut('${DESKTOP_KIOSK_LNK.replace(/'/g, "''")}'); $s.TargetPath = 'cmd.exe'; $s.Arguments = '/c "${batPath.replace(/'/g, "''")}"'; $s.WorkingDirectory = '${ROOT_DIR.replace(/'/g, "''")}'; $s.WindowStyle = 7; $s.Description = 'Launch House Control in Surface 7 Fullscreen Kiosk Mode'; $s.Save()`;
    execFile('powershell.exe', ['-NoProfile', '-Command', psScript], (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  logEvent('Created Surface 7 Fullscreen Kiosk shortcut on Desktop', 'system');
  return { ok: true, shortcutPath: DESKTOP_KIOSK_LNK, batPath };
}

function getWatchdogStatus() {
  const scriptPath = path.join(ROOT_DIR, 'scripts', 'watchdog.ps1');
  if (process.platform !== 'win32') {
    return new Promise((resolve) => {
      execFile('systemctl', ['is-active', 'house-control'], { timeout: 2500 }, (err, stdout) => {
        const active = !err && String(stdout || '').trim() === 'active';
        resolve({ supported: true, platform: process.platform, installed: active, taskName: 'house-control.service', scriptPath: path.join(ROOT_DIR, 'scripts', 'house-control.service') });
      });
    });
  }
  return new Promise((resolve) => {
    execFile('schtasks', ['/Query', '/TN', 'HouseControlWatchdog'], { timeout: 3000, windowsHide: true }, (err) => {
      resolve({ supported: true, platform: 'win32', installed: !err, taskName: 'HouseControlWatchdog', scriptPath });
    });
  });
}

async function installWatchdogTask() {
  if (process.platform !== 'win32') {
    return await getWatchdogStatus();
  }
  const installer = path.join(ROOT_DIR, 'scripts', 'install-watchdog-task.ps1');
  if (!fs.existsSync(installer)) throw new Error('Missing scripts/install-watchdog-task.ps1');
  await new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installer], { timeout: 10000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || stdout || err.message).trim()));
      else resolve();
    });
  });
  logEvent('Enabled Windows Always-On Watchdog scheduled task (HouseControlWatchdog)', 'system');
  return await getWatchdogStatus();
}

function resolveCameraRoom(rawRoom, rooms = []) {
  if (!rooms.length) return null;
  const raw = String(rawRoom || '').trim().toLowerCase();
  if (!raw) return rooms[0];
  const exact = rooms.find((r) => String(r.id || '').toLowerCase() === raw || String(r.name || '').toLowerCase() === raw);
  if (exact) return exact;
  if (/^(in|inside|indoor|home|main|couch|tv)$/i.test(raw)) {
    return rooms.find((r) => /living|lounge|family/i.test(`${r.id} ${r.name}`)) || rooms[0];
  }
  if (/^(out|outside|outdoor|front|porch|driveway|yard|door|exterior)$/i.test(raw)) {
    return rooms.find((r) => /entry|porch|front|garage/i.test(`${r.id} ${r.name}`)) || rooms[0];
  }
  if (raw.length >= 3) {
    const sub = rooms.find((r) => `${r.id} ${r.name}`.toLowerCase().includes(raw));
    if (sub) return sub;
  }
  return rooms[0];
}

function syncCameraPinsToPlan() {
  const prev = plans.currentPlanObject();
  const rooms = prev.rooms || [];
  if (!rooms.length) return { ok: true, added: 0, total: (prev.cameras || []).length, cameras: prev.cameras || [] };
  const nextPlan = JSON.parse(JSON.stringify(prev));
  if (!Array.isArray(nextPlan.cameras)) nextPlan.cameras = [];
  const existingKeys = new Set();
  for (const pc of nextPlan.cameras) {
    if (pc.cameraId) existingKeys.add(pc.cameraId);
    if (pc.id) existingKeys.add(pc.id);
  }
  const perRoomCount = new Map();
  for (const pc of nextPlan.cameras) {
    perRoomCount.set(pc.room, (perRoomCount.get(pc.room) || 0) + 1);
  }
  let added = 0;
  for (const cam of cameras.listPayload().cameras) {
    if (existingKeys.has(cam.id)) continue;
    const rm = resolveCameraRoom(cam.room, rooms) || rooms[0];
    const [rx, rz, rw, rd] = rm.rect || [0, 0, 3, 3];
    const idx = perRoomCount.get(rm.id) || 0;
    perRoomCount.set(rm.id, idx + 1);
    const isOuter = /^(out|outside|outdoor|front|porch|driveway|yard|exterior)$/i.test(String(cam.room || '').trim());
    const px = isOuter
      ? Math.round((rx + rw * 0.5 + (idx % 2) * 0.4) * 100) / 100
      : Math.round((rx + 0.35 + (idx % 2) * Math.max(0.4, rw - 0.7)) * 100) / 100;
    const pz = isOuter
      ? Math.round((rz + Math.max(0.25, rd - 0.25)) * 100) / 100
      : Math.round((rz + 0.35 + Math.floor(idx / 2) * 0.5) * 100) / 100;
    nextPlan.cameras.push({
      id: cam.id,
      cameraId: cam.id,
      name: cam.name || cam.id,
      room: rm.id,
      pos: [px, pz],
      y: Math.max(1.8, (nextPlan.wallHeight ?? 2.6) - 0.35),
      rot: isOuter ? 0 : 45,
      locked: false,
    });
    existingKeys.add(cam.id);
    added++;
  }
  if (added > 0) {
    plans.createSnapshot(prev, 'Before auto-pinning cameras');
    writeJSON(FILES.plan, nextPlan);
    plans.select('custom');
    logEvent(`Auto-pinned ${added} security camera(s) into 3D floor plan`, 'camera');
  }
  return { ok: true, added, total: nextPlan.cameras.length, cameras: nextPlan.cameras };
}

async function getSystemHealthPayload() {
  const camPayload = cameras.listPayload();
  return {
    ok: true,
    pid: process.pid,
    uptimeSec: Math.round(process.uptime()),
    memoryMB: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    camerasTotal: camPayload.cameras.length,
    camerasOnline: camPayload.cameras.filter((c) => c.status?.online).length,
    goveeCount: govee.devices.size,
    go2rtcReady: Boolean(cameras.go2rtcReady),
    aiReady: Boolean(cameras.aiReady),
    watchdog: await getWatchdogStatus(),
  };
}

function quickKeySuffix() {
  const s = cameras.state.settings || {};
  return s.quickKeyRequired && s.integrationToken ? `?key=${encodeURIComponent(s.integrationToken)}` : '';
}

// Optional shared key for /api/quick/* hooks. Loopback (this PC) is always allowed.
function quickKeyOk(req, url) {
  const s = cameras.state.settings || {};
  if (!s.quickKeyRequired) return true;
  const addr = String(req.socket?.remoteAddress || '');
  if (!req.headers['x-forwarded-for'] && /^(127\.|::1$|::ffff:127\.)/.test(addr)) return true;
  const provided = url.searchParams.get('key') || url.searchParams.get('token') || req.headers['x-house-token'] || '';
  return Boolean(s.integrationToken && provided && provided === s.integrationToken);
}

/* ---------- Routines: lights + camera arming in one tap (also used by iPhone presence) ---------- */
const ROUTINES = [
  { id: 'leave', name: 'Leaving Home', icon: 'away', desc: 'All lights off, cameras armed' },
  { id: 'home', name: "I'm Back", icon: 'home', desc: 'Warm welcome light after dark, cameras disarmed' },
  { id: 'bedtime', name: 'Bedtime', icon: 'moon', desc: 'Everything off but a dim bedroom glow, cameras armed' },
];

function findRoomByPattern(plan, re) {
  return (plan.rooms || []).find((r) => re.test(`${r.id} ${r.name}`)) || null;
}

async function runRoutine(id, source = 'Routine') {
  const routine = ROUTINES.find((r) => r.id === id);
  if (!routine) throw new Error(`Unknown routine "${id}"`);
  const plan = plans.currentPlanObject();
  const lights = (plan.lights || []).filter((x) => !x.disabled);
  const lightsUpdate = {};
  const setLight = async (l, patch) => {
    lightsUpdate[l.id] = patch;
    await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch, state: patch }).catch(() => {});
  };
  let armed = null;
  const hour = new Date().getHours();
  const isDark = hour >= 17 || hour < 7;

  if (id === 'leave') {
    for (const l of lights) await setLight(l, { on: false });
    armed = true;
  } else if (id === 'home') {
    const living = findRoomByPattern(plan, /living|lounge|family|main|great/i) || plan.rooms?.[0];
    if (isDark && living) {
      for (const l of lights.filter((x) => x.room === living.id)) {
        await setLight(l, { on: true, brightness: 0.5, temp: 2600, color: null });
      }
    }
    armed = false;
  } else if (id === 'bedtime') {
    const bedroom = findRoomByPattern(plan, /bed|master|sleep/i);
    for (const l of lights) {
      if (bedroom && l.room === bedroom.id) await setLight(l, { on: true, brightness: 0.12, temp: 2200, color: null });
      else await setLight(l, { on: false });
    }
    armed = true;
  }

  if (armed !== null) cameras.updateGlobalSettings({ armed });
  if (Object.keys(lightsUpdate).length) {
    broadcastSSE('incoming', { fn: 'adopt', args: [{ lights: lightsUpdate, source }] });
  }
  logEvent(`${source}: ${routine.name} (${Object.keys(lightsUpdate).length} lights, cameras ${armed ? 'armed' : 'disarmed'})`);
  return { ok: true, routine: routine.id, name: routine.name, updated: Object.keys(lightsUpdate).length, armed };
}

function getQuickShortcutsManifest() {
  const lanIp = primaryLanIp();
  const rem = cameras.getRemoteAccessInfo();
  const plan = plans.currentPlanObject();
  const lanBase = `http://${lanIp}:${PORT}`;
  const tailscaleBase = rem.tailscaleIp ? `http://${rem.tailscaleIp}:${PORT}` : '';
  const preferredBase = tailscaleBase || lanBase;
  const k = quickKeySuffix();
  const withKey = (list) => list.map((x) => ({ ...x, path: `${x.path}${k}` }));
  return {
    lanBase,
    tailscaleBase,
    preferredBase,
    keyRequired: Boolean(k),
    shortcuts: {
      routines: withKey(ROUTINES.map((r) => ({ id: r.id, label: `Routine: ${r.name}`, path: `/api/quick/routine/${r.id}` }))),
      presence: withKey([
        { label: 'Presence: Arrived Home', path: '/api/quick/presence/home' },
        { label: 'Presence: Left Home', path: '/api/quick/presence/away' },
      ]),
      all: withKey([
        { label: 'All Lights Toggle', path: '/api/quick/all/toggle' },
        { label: 'All Lights ON', path: '/api/quick/all/on' },
        { label: 'All Lights OFF', path: '/api/quick/all/off' },
      ]),
      presets: withKey([
        { label: 'Living Room: Movie Glow', path: '/api/quick/preset/movie' },
        { label: 'Living Room: Cozy 2400K', path: '/api/quick/preset/cozy' },
        { label: 'Living Room: Bright 100%', path: '/api/quick/preset/bright' },
      ]),
      cameras: withKey([
        { label: 'Arm Cameras', path: '/api/quick/cameras/arm' },
        { label: 'Disarm Cameras', path: '/api/quick/cameras/disarm' },
        { label: 'Toggle Camera Arming', path: '/api/quick/cameras/toggle' },
      ]),
      scenes: withKey((plan.scenes || []).slice(0, 8).map((s) => ({
        id: s.id,
        label: `Scene: ${s.name}`,
        path: `/api/quick/scene/${encodeURIComponent(s.id)}`,
      }))),
      rooms: withKey((plan.rooms || []).filter((r) => (plan.lights || []).some((l) => !l.disabled && l.room === r.id)).slice(0, 8).map((r) => ({
        id: r.id,
        label: `Toggle ${r.name}`,
        path: `/api/quick/room/${encodeURIComponent(r.id)}/toggle`,
      }))),
    },
  };
}

class ScheduleManager {
  constructor() {
    const defaultSchedules = [
      {
        id: 'sched-sunset-evening',
        name: 'Evening Warmth at Sunset',
        enabled: false,
        trigger: 'sunset',
        time: '18:30',
        offsetMins: 0,
        days: [0, 1, 2, 3, 4, 5, 6],
        action: 'scene',
        targetId: 'evening',
      },
      {
        id: 'sched-night-off',
        name: 'Late Night All Lights Off',
        enabled: false,
        trigger: 'time',
        time: '23:30',
        offsetMins: 0,
        days: [0, 1, 2, 3, 4, 5, 6],
        action: 'all_off',
        targetId: '',
      },
    ];
    this.schedules = readJSON(FILES.schedules, defaultSchedules);
    if (!Array.isArray(this.schedules)) this.schedules = defaultSchedules;
    this.modes = readJSON(FILES.modes, {
      circadian: false,
      awayPresence: false,
      electricityRate: 0.16,
      sunriseAlarm: { enabled: false, time: '07:00', durationMins: 20, room: 'all' },
    });
    this.modes.sunriseAlarm ||= { enabled: false, time: '07:00', durationMins: 20, room: 'all' };
    this.sleepTimers = new Map();
    this.lastCircadianKelvin = null;
    this.lastAwayCycleAt = 0;
    this.lastSunriseMin = -1;
    this.save();
  }

  save() {
    writeJSON(FILES.schedules, this.schedules);
    writeJSON(FILES.modes, this.modes);
  }

  listPayload() {
    const now = Date.now();
    const activeTimers = [];
    for (const [id, t] of this.sleepTimers.entries()) {
      const remSec = Math.max(0, Math.round((t.endsAt - now) / 1000));
      if (remSec <= 0) this.sleepTimers.delete(id);
      else activeTimers.push({
        ...t,
        target: id,
        remainingSec: remSec,
        remainingMin: Math.max(1, Math.ceil(remSec / 60)),
      });
    }
    return {
      schedules: this.schedules,
      sun: computeSunTimes(),
      circadianKelvin: computeCircadianKelvin(),
      modes: { ...this.modes, awayMode: Boolean(this.modes.awayPresence) },
      sleepTimers: activeTimers,
      autostart: getWindowsAutostartStatus(),
      weather: cachedWeather,
    };
  }

  setModes(patch = {}) {
    if ('circadian' in patch) this.modes.circadian = Boolean(patch.circadian);
    if ('awayPresence' in patch) this.modes.awayPresence = Boolean(patch.awayPresence);
    if ('awayMode' in patch) this.modes.awayPresence = Boolean(patch.awayMode);
    if ('electricityRate' in patch && Number.isFinite(Number(patch.electricityRate))) {
      this.modes.electricityRate = Math.max(0.01, Number(patch.electricityRate));
    }
    if (patch.sunriseAlarm && typeof patch.sunriseAlarm === 'object') {
      this.modes.sunriseAlarm = {
        ...this.modes.sunriseAlarm,
        ...patch.sunriseAlarm,
      };
    }
    this.save();
    if (this.modes.circadian) {
      this.applyCircadianStep(true).catch(() => {});
    }
    return this.listPayload();
  }

  async triggerSunriseStep(progress = 0.7) {
    const p = Math.max(0.05, Math.min(1, Number(progress) || 0.7));
    const kelvin = Math.round((2200 + p * (5000 - 2200)) / 50) * 50;
    const brightness = Math.round((0.08 + p * 0.92) * 100) / 100;
    const plan = plans.currentPlanObject();
    const roomTarget = this.modes.sunriseAlarm?.room || 'all';
    const lights = (plan.lights || []).filter((l) => !l.disabled && (roomTarget === 'all' || l.room === roomTarget));
    const lightsUpdate = {};
    for (const l of lights) {
      const patch = { on: true, brightness };
      if ((l.capabilities || []).includes('temp')) {
        patch.temp = kelvin;
        patch.color = null;
      } else if ((l.capabilities || []).includes('color')) {
        patch.color = p < 0.4 ? '#ff8c42' : p < 0.75 ? '#ffd166' : '#fff8e7';
      }
      lightsUpdate[l.id] = patch;
      await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch, state: patch }).catch(() => {});
    }
    if (Object.keys(lightsUpdate).length) {
      broadcastSSE('incoming', { fn: 'adopt', args: [{ lights: lightsUpdate, source: 'Sunrise Alarm' }] });
    }
    logEvent(`Sunrise Wake-Up ramp (${Math.round(p * 100)}% · ${kelvin}K)`);
    return { ok: true, progress: p, kelvin, brightness, updated: Object.keys(lightsUpdate).length };
  }

  startSleepTimer({ target = '', targetKind = 'all', targetId = '', label = 'Sleep Timer', minutes = 30 }) {
    if (target) {
      if (target === 'all') {
        targetKind = 'all';
        targetId = '';
      } else if (target.includes(':')) {
        const [k, v] = target.split(':');
        targetKind = k;
        targetId = v || '';
      }
    }
    const mins = Math.max(1, Math.min(240, Number(minutes) || 30));
    const id = `${targetKind}:${targetId || 'all'}`;
    const entry = {
      id,
      label: label || `Sleep (${mins}m)`,
      targetKind,
      targetId: String(targetId || ''),
      durationMins: mins,
      startedAt: Date.now(),
      endsAt: Date.now() + mins * 60_000,
    };
    this.sleepTimers.set(id, entry);
    logEvent(`Started ${mins}m sleep timer for ${entry.label}`);
    return this.listPayload();
  }

  cancelSleepTimer(id) {
    this.sleepTimers.delete(id);
    return this.listPayload();
  }

  async applyCircadianStep(force = false) {
    const kelvin = computeCircadianKelvin();
    if (!force && this.lastCircadianKelvin && Math.abs(kelvin - this.lastCircadianKelvin) < 40) return;
    this.lastCircadianKelvin = kelvin;
    const plan = plans.currentPlanObject();
    const lights = (plan.lights || []).filter((l) => !l.disabled && (l.capabilities || []).includes('temp'));
    const lightsUpdate = {};
    const links = activeLinks();
    for (const l of lights) {
      const link = links.get(l.id);
      const st = link?.service === 'govee' ? govee.states.get(link.id) : null;
      if (st?.on || force) {
        const patch = { temp: kelvin, color: null };
        lightsUpdate[l.id] = patch;
        if (st?.on) {
          await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch, state: { on: true, ...patch } }).catch(() => {});
        }
      }
    }
    if (Object.keys(lightsUpdate).length) {
      broadcastSSE('incoming', { fn: 'applyRemote', args: [{ lights: lightsUpdate }] });
    }
    return { kelvin, updated: Object.keys(lightsUpdate).length };
  }

  async triggerAwayStep() {
    const plan = plans.currentPlanObject();
    const lights = (plan.lights || []).filter((l) => !l.disabled);
    const rooms = [...new Set(lights.map((l) => l.room))];
    if (!rooms.length) return { ok: false };
    const chosenRoom = rooms[Math.floor(Math.random() * rooms.length)];
    const lightsUpdate = {};
    for (const l of lights) {
      const on = l.room === chosenRoom;
      const patch = on ? { on: true, brightness: 0.65, temp: 2800, color: null } : { on: false };
      lightsUpdate[l.id] = patch;
      await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch, state: patch }).catch(() => {});
    }
    broadcastSSE('incoming', { fn: 'adopt', args: [{ lights: lightsUpdate, source: 'Away Presence' }] });
    logEvent(`Away Presence simulator cycled active lights to room "${chosenRoom}"`);
    return { ok: true, room: chosenRoom };
  }

  upsert(entry) {
    const clean = {
      id: entry.id || `sched-${Date.now()}`,
      name: String(entry.name || 'Schedule').trim(),
      enabled: entry.enabled !== false,
      trigger: ['time', 'sunset', 'sunrise'].includes(entry.trigger) ? entry.trigger : 'time',
      time: /^\d{2}:\d{2}$/.test(entry.time || '') ? entry.time : '20:00',
      offsetMins: Number(entry.offsetMins) || 0,
      days: Array.isArray(entry.days) && entry.days.length ? entry.days.map(Number) : [0, 1, 2, 3, 4, 5, 6],
      action: ['scene', 'all_off', 'all_on', 'room_on', 'room_off'].includes(entry.action) ? entry.action : 'scene',
      targetId: String(entry.targetId || ''),
      lastRunDate: entry.lastRunDate || '',
    };
    const idx = this.schedules.findIndex((s) => s.id === clean.id);
    if (idx >= 0) this.schedules[idx] = clean;
    else this.schedules.push(clean);
    this.save();
    return this.listPayload();
  }

  toggle(id) {
    const s = this.schedules.find((x) => x.id === id);
    if (s) {
      s.enabled = !s.enabled;
      this.save();
    }
    return this.listPayload();
  }

  remove(id) {
    this.schedules = this.schedules.filter((x) => x.id !== id);
    this.save();
    return this.listPayload();
  }

  async executeSchedule(s) {
    const plan = plans.currentPlanObject();
    const lights = (plan.lights || []).filter((l) => !l.disabled);
    const lightsUpdate = {};

    if (s.action === 'all_off' || s.action === 'all_on') {
      const on = s.action === 'all_on';
      for (const l of lights) {
        lightsUpdate[l.id] = { on };
        await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch: { on }, state: { on } }).catch(() => {});
      }
    } else if (s.action === 'room_on' || s.action === 'room_off') {
      const on = s.action === 'room_on';
      for (const l of lights.filter((x) => x.room === s.targetId)) {
        lightsUpdate[l.id] = { on };
        await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch: { on }, state: { on } }).catch(() => {});
      }
    } else if (s.action === 'scene') {
      const sc = (plan.scenes || []).find((x) => x.id === s.targetId) || (plan.scenes || [])[0];
      if (sc) {
        for (const l of lights) {
          const patch = { ...(sc.lights?.['*'] || {}), ...(sc.lights?.[l.id] || {}) };
          if (!('color' in patch) && 'temp' in patch) patch.color = null;
          if (Object.keys(patch).length) {
            lightsUpdate[l.id] = patch;
            await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch, state: patch }).catch(() => {});
          }
        }
      }
    }

    if (Object.keys(lightsUpdate).length) {
      broadcastSSE('incoming', { fn: 'adopt', args: [{ lights: lightsUpdate, scene: s.action === 'scene' ? s.targetId : null, source: `Schedule: ${s.name}` }] });
    }
    logEvent(`Executed schedule "${s.name}" (${s.action}${s.targetId ? ` → ${s.targetId}` : ''})`);
  }

  async tick() {
    const now = new Date();
    const nowMs = Date.now();
    const day = now.getDay();
    const curMins = now.getHours() * 60 + now.getMinutes();
    const todayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    const sun = computeSunTimes(now);

    // 1. Check active countdown sleep timers
    for (const [id, t] of this.sleepTimers.entries()) {
      const remMs = t.endsAt - nowMs;
      if (remMs <= 0) {
        this.sleepTimers.delete(id);
        const plan = plans.currentPlanObject();
        const lights = (plan.lights || []).filter((l) => !l.disabled);
        const targets = t.targetKind === 'light'
          ? lights.filter((l) => l.id === t.targetId)
          : t.targetKind === 'room'
            ? lights.filter((l) => l.room === t.targetId)
            : lights;
        const lightsUpdate = {};
        for (const l of targets) {
          lightsUpdate[l.id] = { on: false };
          await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch: { on: false }, state: { on: false } }).catch(() => {});
        }
        if (Object.keys(lightsUpdate).length) {
          broadcastSSE('incoming', { fn: 'adopt', args: [{ lights: lightsUpdate, source: `Sleep Timer: ${t.label}` }] });
        }
        logEvent(`Sleep timer completed: turned off ${t.label}`);
      } else if (remMs <= 60_000) {
        // Gentle dim down in the final 60 seconds
        const plan = plans.currentPlanObject();
        const lights = (plan.lights || []).filter((l) => !l.disabled);
        const targets = t.targetKind === 'light'
          ? lights.filter((l) => l.id === t.targetId)
          : t.targetKind === 'room'
            ? lights.filter((l) => l.room === t.targetId)
            : lights;
        const lightsUpdate = {};
        for (const l of targets) {
          lightsUpdate[l.id] = { brightness: 0.15 };
          await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch: { brightness: 0.15 }, state: { on: true, brightness: 0.15 } }).catch(() => {});
        }
        if (Object.keys(lightsUpdate).length) {
          broadcastSSE('incoming', { fn: 'applyRemote', args: [{ lights: lightsUpdate }] });
        }
      }
    }

    // 2. Circadian Rhythm ("Natural Sun") Auto-Shifting
    if (this.modes.circadian) {
      await this.applyCircadianStep(false);
    }

    // 2b. Gentle Sunrise Wake-Up Alarm Ramp
    if (this.modes.sunriseAlarm?.enabled) {
      const [ah, am] = String(this.modes.sunriseAlarm.time || '07:00').split(':').map(Number);
      const alarmMins = (ah || 7) * 60 + (am || 0);
      const dur = Math.max(5, Math.min(60, Number(this.modes.sunriseAlarm.durationMins) || 20));
      const startMins = alarmMins - dur;
      if (curMins >= startMins && curMins <= alarmMins && this.lastSunriseMin !== curMins) {
        this.lastSunriseMin = curMins;
        const progress = Math.max(0.05, Math.min(1, (curMins - startMins) / dur));
        await this.triggerSunriseStep(progress);
      }
    }

    // 3. Vacation / Away Presence Simulator (cycles lived-in rooms every 20 mins between 18:00 and 23:15)
    if (this.modes.awayPresence && curMins >= 18 * 60 && curMins <= 23 * 60 + 15) {
      if (nowMs - this.lastAwayCycleAt > 20 * 60_000) {
        this.lastAwayCycleAt = nowMs;
        await this.triggerAwayStep();
      }
    }

    // 4. Time & Sunrise/Sunset Schedules
    for (const s of this.schedules) {
      if (!s.enabled) continue;
      if (Array.isArray(s.days) && !s.days.includes(day)) continue;
      if (s.lastRunDate === todayKey) continue;

      let targetMins = 0;
      if (s.trigger === 'sunrise') {
        targetMins = sun.sunriseMins + (Number(s.offsetMins) || 0);
      } else if (s.trigger === 'sunset') {
        targetMins = sun.sunsetMins + (Number(s.offsetMins) || 0);
      } else {
        const [hh, mm] = String(s.time || '20:00').split(':').map(Number);
        targetMins = (hh || 0) * 60 + (mm || 0);
      }

      if (curMins === targetMins) {
        s.lastRunDate = todayKey;
        this.save();
        await this.executeSchedule(s);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Live Local Weather Sync (Open-Meteo + IP Geolocation Fallback)
// ---------------------------------------------------------------------------
let cachedWeather = {
  tempC: 22,
  tempF: 72,
  mode: 'clear',
  condition: 'Clear Sky',
  isDay: true,
  city: 'Local',
  fetchedAt: 0,
};

async function fetchLocalWeather(force = false) {
  if (!force && Date.now() - cachedWeather.fetchedAt < 15 * 60_000) {
    return cachedWeather;
  }
  try {
    let lat = 34.0522;
    let lon = -118.2437;
    let city = 'Local Area';
    try {
      const geoRes = await fetch('http://ip-api.com/json/?fields=lat,lon,city', { signal: AbortSignal.timeout(2500) });
      if (geoRes.ok) {
        const geo = await geoRes.json();
        if (Number.isFinite(geo.lat) && Number.isFinite(geo.lon)) {
          lat = geo.lat;
          lon = geo.lon;
          if (geo.city) city = geo.city;
        }
      }
    } catch { /* fallback to default coords */ }

    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code,is_day`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3500) });
    if (res.ok) {
      const data = await res.json();
      const cur = data?.current || {};
      const tempC = Math.round((Number(cur.temperature_2m) || 22) * 10) / 10;
      const tempF = Math.round(tempC * 1.8 + 32);
      const code = Number(cur.weather_code) || 0;
      const isDay = cur.is_day !== 0;

      let mode = isDay ? 'clear' : 'stars';
      let condition = isDay ? 'Clear Sky' : 'Starry Night';
      if ([71, 73, 75, 77, 85, 86].includes(code)) {
        mode = 'snow';
        condition = 'Snowing';
      } else if ([51, 53, 55, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99].includes(code)) {
        mode = 'rain';
        condition = code >= 95 ? 'Thunderstorm' : 'Rain';
      } else if ([1, 2, 3, 45, 48].includes(code)) {
        condition = isDay ? 'Partly Cloudy' : 'Cloudy Night';
      }

      cachedWeather = { tempC, tempF, mode, weatherMode: mode, condition, label: condition, isDay, city, fetchedAt: Date.now() };
      logEvent(`Synced live weather (${city}: ${tempC}°C / ${tempF}°F · ${condition})`, 'weather');
    }
  } catch (e) {
    console.warn('[Weather] Sync fallback:', e.message);
  }
  return cachedWeather;
}

const scheduler = new ScheduleManager();
setInterval(() => {
  scheduler.tick().catch((e) => console.warn('[Scheduler] Tick error:', e.message));
}, 20000);
fetchLocalWeather(true).catch(() => {});

// ---------------------------------------------------------------------------
// Bridge Message Handler
// ---------------------------------------------------------------------------
async function handleBridgeMessage(msg) {
  const { type } = msg;

  switch (type) {
    case 'ready':
    case 'summary':
      return { ok: true };

    case 'state': {
      const state = { ...msg };
      delete state.type;
      broadcastSSE('incoming', { fn: 'adopt', args: [state] });
      return { ok: true };
    }

    case 'selectPlan': {
      if (msg.plan) {
        plans.select(msg.plan);
        broadcastSSE('reload', {});
      }
      return { ok: true };
    }

    case 'savePlan': {
      plans.saveCustom(msg.config, msg.reason || 'Editor save');
      broadcastSSE('reload', {});
      return { ok: true, path: FILES.plan };
    }

    case 'plan.backups': {
      return { backups: plans.listBackups() };
    }

    case 'plan.restore': {
      const restored = plans.restoreBackup(msg.id || msg.filename);
      broadcastSSE('reload', {});
      return { ok: true, config: restored, backups: plans.listBackups() };
    }

    case 'scene.save': {
      const plan = plans.currentPlanObject();
      plan.scenes ||= [];
      const sceneObj = {
        id: msg.scene.id || `scene-${Date.now()}`,
        name: String(msg.scene.name || 'Custom Scene').trim(),
        icon: msg.scene.icon || 'sparkles',
        custom: true,
        lights: msg.scene.lights || {},
        acs: msg.scene.acs || {},
      };
      const idx = plan.scenes.findIndex((s) => s.id === sceneObj.id);
      if (idx >= 0) plan.scenes[idx] = sceneObj;
      else plan.scenes.push(sceneObj);
      plans.saveCustom(plan, `Saved scene "${sceneObj.name}"`);
      return { ok: true, scene: sceneObj, scenes: plan.scenes };
    }

    case 'scene.delete': {
      const plan = plans.currentPlanObject();
      plan.scenes = (plan.scenes || []).filter((s) => s.id !== msg.id);
      plans.saveCustom(plan, `Deleted scene "${msg.id}"`);
      return { ok: true, scenes: plan.scenes };
    }

    case 'schedules.list':
      return scheduler.listPayload();

    case 'schedules.save':
      return scheduler.upsert(msg.schedule || {});

    case 'schedules.toggle':
      return scheduler.toggle(msg.id);

    case 'schedules.delete':
      return scheduler.remove(msg.id);

    case 'schedules.runNow': {
      const target = scheduler.schedules.find((s) => s.id === msg.id) || msg.schedule;
      if (target) await scheduler.executeSchedule(target);
      return { ok: true };
    }

    case 'schedules.setModes':
      return scheduler.setModes(msg.modes || msg);

    case 'schedules.sleepStart':
      return scheduler.startSleepTimer(msg);

    case 'schedules.sleepCancel':
      return scheduler.cancelSleepTimer(msg.id || msg.target);

    case 'schedules.awayStep':
      return await scheduler.triggerAwayStep();

    case 'schedules.circadianStep':
      return await scheduler.applyCircadianStep(true);

    case 'schedules.sunriseTest':
      return await scheduler.triggerSunriseStep(msg.progress ?? 0.7);

    case 'cameraRules.list':
      return cameraRules.listPayload();

    case 'cameraRules.save':
      return cameraRules.upsert(msg.rule || {});

    case 'cameraRules.toggle':
      return cameraRules.toggle(msg.id);

    case 'cameraRules.delete':
      return cameraRules.remove(msg.id);

    case 'cameraRules.test': {
      const r = cameraRules.rules.find((x) => x.id === msg.id) || msg.rule;
      if (r) await cameraRules.runRule(r, 'Manual Test');
      return { ok: true };
    }

    case 'energy.history': {
      sampleEnergyHistory(0); // ensure today entry exists
      return getEnergyHistoryPayload();
    }

    case 'weather.sync': {
      const w = await fetchLocalWeather(Boolean(msg.force));
      return { weather: w, ...w };
    }

    case 'cameras.syncPins': {
      return syncCameraPinsToPlan();
    }

    case 'routines.list':
      return { routines: ROUTINES };

    case 'routines.run':
      return await runRoutine(String(msg.id || ''), 'Routine');

    case 'quick.key': {
      const patch = {};
      if ('required' in msg) patch.quickKeyRequired = Boolean(msg.required);
      if (msg.regenerate) patch.regenerateToken = true;
      if (Object.keys(patch).length) cameras.updateGlobalSettings(patch);
      const s = cameras.state.settings;
      return { required: Boolean(s.quickKeyRequired), key: s.integrationToken || '', suffix: quickKeySuffix() };
    }

    case 'push.info': {
      const payload = cameras.listPayload();
      const s = payload.settings || {};
      const rem = payload.remote || {};
      return {
        ntfyUrl: s.ntfyUrl || 'https://ntfy.sh',
        ntfyTopic: s.ntfyTopic || '',
        pushoverUser: s.pushoverUser || '',
        hasPushoverToken: Boolean(s.hasPushoverToken),
        webhookUrl: s.webhookUrl || '',
        publicBaseUrl: s.publicBaseUrl || '',
        tailscaleIp: rem.tailscaleIp || '',
        clickUrl: cameras.buildAlertClickUrl(cameras.state.cameras[0]?.id || ''),
      };
    }

    case 'push.save': {
      cameras.updateGlobalSettings(msg.patch || msg);
      const payload = cameras.listPayload();
      const s = payload.settings || {};
      return {
        ok: true,
        ntfyUrl: s.ntfyUrl || 'https://ntfy.sh',
        ntfyTopic: s.ntfyTopic || '',
        pushoverUser: s.pushoverUser || '',
        hasPushoverToken: Boolean(s.hasPushoverToken),
        webhookUrl: s.webhookUrl || '',
        publicBaseUrl: s.publicBaseUrl || '',
        clickUrl: cameras.buildAlertClickUrl(cameras.state.cameras[0]?.id || ''),
      };
    }

    case 'push.test': {
      return await cameras.sendTestPush(msg.cameraId || '');
    }

    case 'system.health': {
      return await getSystemHealthPayload();
    }

    case 'system.watchdogStatus': {
      return await getWatchdogStatus();
    }

    case 'system.installWatchdog': {
      return await installWatchdogTask();
    }

    case 'system.activity': {
      const ip = primaryLanIp();
      const log = recentEvents.slice(-50).reverse();
      return {
        log,
        events: log,
        hardware: {
          goveeCount: govee.devices.size,
          hueCount: hue.devices?.size || 0,
          wsClients: sseClients.size || 1,
        },
        services: getServicesInfo(),
        weather: cachedWeather,
        lanUrl: `http://${ip}:${PORT}`,
        autostart: getWindowsAutostartStatus(),
      };
    }

    case 'system.autostart': {
      if ('enable' in msg || 'enabled' in msg) return await setWindowsAutostart(Boolean(msg.enable ?? msg.enabled));
      return getWindowsAutostartStatus();
    }

    case 'system.kioskShortcut': {
      return await createSurfaceKioskShortcut();
    }

    case 'devices.syncNow': {
      const links = activeLinks();
      const goveeIds = [...links.values()].filter((l) => l.service === 'govee').map((l) => l.id);
      if (goveeIds.length) await govee.pollAll(goveeIds);
      const lightsUpdate = {};
      for (const [appId, link] of links.entries()) {
        if (link.service === 'govee' && govee.states.has(link.id)) {
          lightsUpdate[appId] = govee.states.get(link.id);
        }
      }
      if (Object.keys(lightsUpdate).length) {
        broadcastSSE('incoming', { fn: 'applyRemote', args: [{ lights: lightsUpdate }] });
      }
      return { ok: true, synced: Object.keys(lightsUpdate).length, lights: lightsUpdate };
    }

    case 'govee.scenes': {
      const links = activeLinks();
      const link = links.get(msg.id);
      const devId = link?.service === 'govee' ? link.id : msg.id;
      const scenes = await govee.fetchDynamicScenes(devId);
      return { scenes };
    }

    case 'govee.applyScene': {
      const links = activeLinks();
      const link = links.get(msg.id);
      const devId = link?.service === 'govee' ? link.id : msg.id;
      const patch = await govee.applyDynamicScene(devId, msg.effect || {});
      return { ok: true, patch };
    }

    case 'exportPlan':
      return { ok: true };

    case 'revealPlan': {
      execFile('explorer.exe', ['/select,', FILES.plan]);
      return { ok: true };
    }

    case 'revealLog': {
      if (!fs.existsSync(FILES.log)) fs.writeFileSync(FILES.log, '', 'utf8');
      execFile('explorer.exe', ['/select,', FILES.log]);
      return { ok: true };
    }

    case 'services.info':
      return getServicesInfo();

    case 'lan.info': {
      const ip = primaryLanIp();
      const rem = cameras.getRemoteAccessInfo();
      return {
        ip,
        panelUrl: `http://${ip}:${PORT}/`,
        mobileUrl: `http://${ip}:${PORT}/?platform=ios`,
        camerasUrl: `http://${ip}:${PORT}/?mode=cameras`,
        editorUrl: `http://${ip}:${PORT}/?mode=editor`,
        tailscaleIp: rem.tailscaleIp || '',
        tailscaleUrl: rem.tailscaleIp ? `http://${rem.tailscaleIp}:${PORT}/?mode=cameras` : '',
      };
    }

    case 'devices.all': {
      const devices = [];
      const errors = {};
      if (govee.enabled) {
        devices.push(...govee.listDevices());
      }
      if (homeAssistant.connected) {
        try { devices.push(...await homeAssistant.listDevices()); } catch (e) { errors.homeassistant = e.message; }
      }
      if (hue.connected) {
        try { devices.push(...await hue.listDevices()); } catch (e) { errors.hue = e.message; }
      }
      return { devices, errors };
    }

    case 'services.discover': {
      if (msg.service === 'govee') {
        const found = await govee.scan(1600);
        return { found, info: getServicesInfo() };
      }
      if (msg.service === 'homeassistant') {
        return { found: await homeAssistant.discover() };
      }
      if (msg.service === 'hue') {
        return { found: await hue.discover() };
      }
      return { found: [] };
    }

    case 'homeassistant.connect': {
      await homeAssistant.connect(msg.url, msg.token);
      return getServicesInfo();
    }

    case 'hue.pair': {
      const r = await hue.pair(msg);
      if (r?.waiting) return { waiting: true };
      return getServicesInfo();
    }

    case 'tuya.save': {
      const prev = readJSON(FILES.tuya, {});
      const accessId = String(msg.accessId || '').trim();
      const accessSecret = String(msg.accessSecret || '').trim() || prev.accessSecret || '';
      const region = msg.region || prev.region || 'us';
      const configured = Boolean(accessId && accessSecret);
      writeJSON(FILES.tuya, { configured, accessId, accessSecret, hasSecret: Boolean(accessSecret), region });
      return { configured, accessId, hasSecret: Boolean(accessSecret), region };
    }

    case 'tuya.devices':
      return { devices: [] };

    case 'agent.start': {
      aiGateway.start(msg.reach);
      return aiGateway.statusPayload();
    }

    case 'agent.stop': {
      aiGateway.stop();
      return aiGateway.statusPayload();
    }

    case 'agent.settings': {
      aiGateway.updateSettings(msg);
      return aiGateway.statusPayload();
    }

    case 'agent.undo': {
      aiGateway.undoPlan();
      return aiGateway.statusPayload();
    }

    case 'agent.open': {
      if (msg.url) execFile('cmd.exe', ['/c', 'start', '', msg.url]);
      return { ok: true };
    }

    case 'agent.copy':
      return { ok: true };

    case 'govee.scan': {
      const found = await govee.scan(1600);
      return { devices: found, info: getServicesInfo() };
    }

    case 'govee.saveKey': {
      const devices = await govee.setApiKey(msg.apiKey);
      return { devices, info: getServicesInfo() };
    }

    case 'govee.addManual': {
      const entry = await govee.addManualDevice({ ip: msg.ip, name: msg.name, sku: msg.sku });
      return { device: entry, devices: govee.listDevices(), info: getServicesInfo() };
    }

    case 'govee.rename': {
      govee.renameDevice(msg.id, msg.name);
      return { devices: govee.listDevices(), info: getServicesInfo() };
    }

    case 'govee.remove': {
      govee.removeDevice(msg.id);
      return { devices: govee.listDevices(), info: getServicesInfo() };
    }

    case 'govee.test': {
      const dev = govee.devices.get(msg.id);
      if (!dev) throw new Error('Device not found');
      const cur = govee.states.get(msg.id)?.on ?? false;
      await govee.sendCommand(msg.id, { on: !cur }, { on: !cur });
      return { ok: true };
    }

    case 'service.disconnect': {
      if (msg.service === 'govee') govee.disconnect();
      if (msg.service === 'homeassistant') homeAssistant.disconnect();
      if (msg.service === 'hue') hue.disconnect();
      return getServicesInfo();
    }

    case 'command': {
      const { id, patch = {}, state = {} } = msg;
      const links = activeLinks();
      const link = links.get(id);
      if (!link) return { ok: true };
      if (link.service === 'govee') {
        await govee.sendCommand(link.id, patch, state);
        return { ok: true };
      }
      if (link.service === 'homeassistant') {
        await homeAssistant.sendCommand(link.id, patch);
        return { ok: true };
      }
      if (link.service === 'hue') {
        await hue.sendCommand(link.id, patch);
        return { ok: true };
      }
      return { ok: true };
    }

    default:
      return { ok: true };
  }
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-House-Token');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // Real Lights Integration Endpoint for Kin & Home-Hub Dashboard
  if (url.pathname === '/api/v1/integration/lights') {
    const plan = plans.currentPlanObject();
    const links = activeLinks();
    if (req.method === 'GET') {
      const rooms = (plan.rooms || []).map((r) => ({ id: r.id, name: r.name }));
      const lights = (plan.lights || []).filter((l) => !l.disabled).map((l) => {
        const link = links.get(l.id);
        const st = link?.service === 'govee' ? govee.states.get(link.id) : null;
        return { id: l.id, name: l.name, room: l.room, on: Boolean(st?.on), brightness: st?.brightness ?? 1 };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ rooms, scenes: (plan.scenes || []).map((s) => ({ id: s.id, name: s.name })), lights }));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', async () => {
        try {
          const cmd = JSON.parse(body || '{}');
          if (cmd.scene) {
            await scheduler.executeSchedule({ name: `Kin/Hub Scene (${cmd.scene})`, action: 'scene', targetId: cmd.scene });
          } else if (cmd.room) {
            const on = Boolean(cmd.on);
            for (const l of (plan.lights || []).filter((x) => !x.disabled && x.room === cmd.room)) {
              await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch: { on }, state: { on } }).catch(() => {});
            }
          } else if (typeof cmd.allOn === 'boolean') {
            for (const l of (plan.lights || []).filter((x) => !x.disabled)) {
              await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch: { on: cmd.allOn }, state: { on: cmd.allOn } }).catch(() => {});
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
  }

  // OpenIPC / Girafit W150 Security Cameras & Local NVR API
  if (await cameras.handleHttp(req, res, url)) {
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    const health = await getSystemHealthPayload();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(health));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/boot') {
    const ip = primaryLanIp();
    const rem = cameras.getRemoteAccessInfo();
    const tuyaSaved = readJSON(FILES.tuya, { configured: false, accessId: '', hasSecret: false, region: 'us' });
    const boot = {
      ...plans.bootPayload(),
      services: getServicesInfo(),
      cameras: cameras.listPayload(),
      tuya: { configured: Boolean(tuyaSaved.configured), accessId: tuyaSaved.accessId || '', hasSecret: Boolean(tuyaSaved.hasSecret), region: tuyaSaved.region || 'us' },
      smartLife: { connected: false, userCode: '', account: '' },
      agent: aiGateway.statusPayload(),
      agentLive: aiGateway.state === 'live',
      lan: {
        ip,
        port: PORT,
        panelUrl: `http://${ip}:${PORT}/`,
        mobileUrl: `http://${ip}:${PORT}/?platform=ios`,
        camerasUrl: `http://${ip}:${PORT}/?mode=cameras`,
        tailscaleIp: rem.tailscaleIp || '',
        tailscaleCamerasUrl: rem.tailscaleIp ? `http://${rem.tailscaleIp}:${PORT}/?mode=cameras` : '',
      },
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(boot));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/plan/custom') {
    const custom = plans.customPlan();
    if (!custom) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'No custom plan saved yet' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(custom));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));

    const links = activeLinks();
    const lightsUpdate = {};
    for (const [appId, link] of links.entries()) {
      if (link.service === 'govee' && govee.states.has(link.id)) {
        lightsUpdate[appId] = govee.states.get(link.id);
      }
    }
    if (Object.keys(lightsUpdate).length) {
      res.write(`event: incoming\ndata: ${JSON.stringify({ fn: 'applyRemote', args: [{ lights: lightsUpdate }] })}\n\n`);
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/bridge') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      try {
        const msg = JSON.parse(body || '{}');
        const result = await handleBridgeMessage(msg);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result ?? { ok: true }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message || String(e) }));
      }
    });
    return;
  }

  // LAN / Tailscale Quick Webhooks for Stream Deck, iOS Shortcuts, NFC tags & Windows Hotkeys.
  // Open by default; when "quickKeyRequired" is on, callers must pass ?key=<integration token>.
  if (url.pathname.startsWith('/api/quick/') && !quickKeyOk(req, url)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Quick hook key required (add ?key=...)' }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/quick/manifest') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(getQuickShortcutsManifest(), null, 2));
    return;
  }

  if ((req.method === 'GET' || req.method === 'POST') && url.pathname.startsWith('/api/quick/')) {
    const parts = url.pathname.slice('/api/quick/'.length).split('/').filter(Boolean).map(decodeURIComponent);
    const [kind, targetId, action = 'on', val] = parts;
    const plan = plans.currentPlanObject();
    const lights = (plan.lights || []).filter((x) => !x.disabled);
    const links = activeLinks();
    const isLightOn = (lightId) => {
      const link = links.get(lightId);
      if (link?.service === 'govee') return Boolean(govee.states.get(link.id)?.on);
      return false;
    };
    const lightsUpdate = {};

    try {
      if (kind === 'routine' && targetId) {
        const result = await runRoutine(targetId, 'Quick Webhook');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      if (kind === 'presence' && targetId) {
        const arrived = /^(home|arrive|arrived|in)$/i.test(targetId);
        const result = await runRoutine(arrived ? 'home' : 'leave', `iPhone Presence (${arrived ? 'arrived' : 'left'})`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...result, presence: arrived ? 'home' : 'away' }));
        return;
      }
      if (kind === 'scene' && targetId) {
        await scheduler.executeSchedule({ name: `Webhook Scene (${targetId})`, action: 'scene', targetId });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, kind: 'scene', scene: targetId }));
        return;
      }
      if (kind === 'cameras') {
        const mode = (targetId || 'toggle').toLowerCase();
        const nextArmed = mode === 'toggle' ? !cameras.state.armed : (mode !== 'disarm' && mode !== 'off');
        cameras.updateGlobalSettings({ armed: nextArmed });
        logEvent(`Quick Webhook: Cameras ${nextArmed ? 'ARMED' : 'DISARMED'}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, kind: 'cameras', armed: nextArmed }));
        return;
      }
      if (kind === 'preset' && targetId) {
        const livingRoom = (plan.rooms || []).find((r) => /living|lounge|family|main|great/i.test(`${r.id} ${r.name}`)) || plan.rooms?.[0];
        const targets = livingRoom ? lights.filter((l) => l.room === livingRoom.id) : lights;
        const colors = ['#7c3aed', '#f59e0b', '#ec4899', '#3b82f6'];
        for (let idx = 0; idx < targets.length; idx++) {
          const l = targets[idx];
          const caps = l.capabilities || [];
          let patch;
          if (targetId === 'movie') {
            patch = caps.includes('color')
              ? { on: true, brightness: 0.22, color: colors[idx % colors.length] }
              : { on: true, brightness: 0.16, temp: 2200, color: null };
          } else if (targetId === 'cozy') {
            patch = { on: true, brightness: 0.48, temp: 2400, color: null };
          } else {
            patch = { on: true, brightness: 1.0, temp: 4800, color: null };
          }
          lightsUpdate[l.id] = patch;
          await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch, state: patch }).catch(() => {});
        }
        logEvent(`Quick Webhook: Preset "${targetId}"`);
      } else if (kind === 'all') {
        const mode = (targetId || action || 'toggle').toLowerCase();
        const anyOn = lights.some((l) => isLightOn(l.id));
        const on = mode === 'toggle' ? !anyOn : mode !== 'off';
        for (const l of lights) {
          lightsUpdate[l.id] = { on };
          await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch: { on }, state: { on } }).catch(() => {});
        }
        logEvent(`Quick Webhook: All lights ${on ? 'ON' : 'OFF'}`);
      } else if (kind === 'room' && targetId) {
        const roomLights = lights.filter((l) => l.room === targetId);
        const anyOn = roomLights.some((l) => isLightOn(l.id));
        const on = action === 'toggle' ? !anyOn : action !== 'off';
        for (const l of roomLights) {
          const patch = { on };
          if (action === 'dim' && val) patch.brightness = Math.max(0.05, Math.min(1, Number(val) / 100));
          lightsUpdate[l.id] = patch;
          await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch, state: patch }).catch(() => {});
        }
        logEvent(`Quick Webhook: Room "${targetId}" → ${action === 'toggle' ? (on ? 'ON' : 'OFF') : action}`);
      } else if (kind === 'light' && targetId) {
        const on = action === 'toggle' ? !isLightOn(targetId) : action !== 'off';
        const patch = { on };
        if (action === 'dim' && val) patch.brightness = Math.max(0.05, Math.min(1, Number(val) / 100));
        lightsUpdate[targetId] = patch;
        await handleBridgeMessage({ type: 'command', kind: 'light', id: targetId, patch, state: patch }).catch(() => {});
        logEvent(`Quick Webhook: Light "${targetId}" → ${action}`);
      }

      if (Object.keys(lightsUpdate).length) {
        broadcastSSE('incoming', { fn: 'adopt', args: [{ lights: lightsUpdate, source: 'Webhook' }] });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, updated: Object.keys(lightsUpdate).length, lights: lightsUpdate }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // AI Access Gateway HTTP endpoints (/agent/<token>...)
  if (url.pathname.startsWith('/agent/')) {
    const parts = url.pathname.slice('/agent/'.length).split('/').filter(Boolean);
    const token = parts.shift();
    if (aiGateway.state !== 'live' || !aiGateway.token || token !== aiGateway.token) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const base = `${url.protocol}//${url.host}/agent/${token}`;
    const sub = parts.join('/');
    const plan = plans.activePlan === 'custom' && plans.customPlan()
      ? plans.customPlan()
      : readJSON(path.join(ROOT_DIR, 'web', 'public', 'plans', 'home.json'), { name: 'Home', rooms: [], lights: [], acs: [], scenes: [] });

    if (req.method === 'GET' && (!sub || sub === 'guide')) {
      aiGateway.log('AI Assistant', 'Opened the AI Access guide', true, true);
      const roomLines = (plan.rooms || []).map((r) => {
        const ls = (plan.lights || []).filter((l) => l.room === r.id && !l.disabled);
        return `### ${r.name} [${r.id}]\n` + (ls.length
          ? ls.map((l) => `- ${l.name} [${l.id}]: on ${base}/do/light/${encodeURIComponent(l.id)}/on · off ${base}/do/light/${encodeURIComponent(l.id)}/off · 50% ${base}/do/light/${encodeURIComponent(l.id)}/brightness/50`).join('\n')
          : '- No lights');
      }).join('\n\n');
      const text = `# House Control — ${plan.name || 'Home'}\n\n`
        + `You are connected to the owner's live 3D home.\n\n`
        + `## Action Links\n`
        + `- All lights on: ${base}/do/all/lights/on\n`
        + `- All lights off: ${base}/do/all/lights/off\n\n`
        + `${roomLines}\n`;
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(text);
      return;
    }

    if (req.method === 'GET' && sub.startsWith('do/')) {
      if (!aiGateway.control) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Device control is disabled for this link.');
        return;
      }
      const [, kind, id, action, val] = parts;
      const decodedId = decodeURIComponent(id || '');
      const patch = {};
      if (action === 'on' || action === 'off') patch.on = action === 'on';
      else if (action === 'brightness') { patch.on = true; patch.brightness = Math.max(0.05, Math.min(1, Number(val) / 100)); }
      else if (action === 'kelvin') { patch.on = true; patch.temp = Number(val); patch.color = null; }
      else if (action === 'color') { patch.on = true; patch.color = val.startsWith('#') ? val : `#${val}`; }

      const lightsUpdate = {};
      if (kind === 'all' && id === 'lights') {
        const on = action === 'on';
        for (const l of (plan.lights || []).filter((x) => !x.disabled)) {
          lightsUpdate[l.id] = { on };
          await handleBridgeMessage({ type: 'command', kind: 'light', id: l.id, patch: { on }, state: { on } }).catch(() => {});
        }
        aiGateway.log('AI Assistant', `Turned all lights ${on ? 'on' : 'off'}`);
      } else if (kind === 'light' && decodedId) {
        lightsUpdate[decodedId] = patch;
        await handleBridgeMessage({ type: 'command', kind: 'light', id: decodedId, patch, state: patch }).catch(() => {});
        aiGateway.log('AI Assistant', `Set ${decodedId}: ${JSON.stringify(patch)}`);
      }
      if (Object.keys(lightsUpdate).length) {
        broadcastSSE('incoming', { fn: 'adopt', args: [{ lights: lightsUpdate, source: 'AI' }] });
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Done: ${ JSON.stringify(lightsUpdate) }\n`);
      return;
    }

    if (req.method === 'GET' && sub === 'plan.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(plan, null, 2));
      return;
    }
  }

  if (fs.existsSync(DIST_DIR)) {
    const isCamerasRoute = url.pathname === '/cameras'
      || url.pathname === '/cameras/'
      || (url.pathname === '/' && url.searchParams.get('mode') === 'cameras');
    if (isCamerasRoute) {
      const idxPath = path.join(DIST_DIR, 'index.html');
      if (fs.existsSync(idxPath)) {
        const html = fs.readFileSync(idxPath, 'utf8')
          .replace(/href="\.\/manifest\.webmanifest"/g, 'href="/cameras.webmanifest"')
          .replace(/content="House Control"/g, 'content="Cameras"')
          .replace(/<title>House Control<\/title>/g, '<title>House Cameras</title>')
          .replace(/rel="apple-touch-icon" href="\.\/icon\.svg"/g, 'rel="apple-touch-icon" href="/cameras-icon.png"')
          .replace(/rel="icon" type="image\/svg\+xml" href="\.\/icon\.svg"/g, 'rel="icon" type="image/svg+xml" href="/cameras-icon.svg"')
          .replace(/((?:href|src)=")\.\//g, '$1/')
          .replace(/register\('\.\/sw\.js'\)/g, "register('/sw.js')");
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html);
        return;
      }
    }
    let relPath = url.pathname === '/' ? '/index.html' : url.pathname;
    const filePath = path.join(DIST_DIR, path.normalize(relPath));
    if (filePath.startsWith(DIST_DIR) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
      return;
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

process.on('unhandledRejection', (err) => {
  console.warn('[HouseControl] Unhandled rejection (kept alive):', err?.message || err);
});
process.on('uncaughtException', (err) => {
  console.warn('[HouseControl] Uncaught exception (kept alive):', err?.message || err);
});

server.listen(PORT, '0.0.0.0', () => {
  logEvent(`House Control backend running at http://localhost:${PORT} (LAN: http://${primaryLanIp()}:${PORT})`);
});
