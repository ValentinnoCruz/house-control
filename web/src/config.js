// Loads and normalises a floor plan ("home.json"). Everything the 3D scene and the UI
// know about the apartment comes from this one document, so swapping the file swaps the home.

const LIGHT_TYPES = ['ceiling', 'fan', 'fanBulb', 'pendant', 'spots', 'floor', 'table', 'strip'];
const WALLS = ['north', 'south', 'east', 'west'];

export const DEFAULT_LIGHT_WATTS = {
  ceiling: 14,
  fan: 12,
  fanBulb: 8,
  pendant: 11,
  spots: 15,
  floor: 10,
  table: 8,
  strip: 18,
};

export class ConfigError extends Error {}

export const LIGHT_KINDS = LIGHT_TYPES;

// A lamp or an AC is real when it is linked to a device of a connected platform:
// `link: { service, id }` (Govee LAN, Home Assistant, Philips Hue, Apple Home) or, for Smart Life,
// `tuya: { deviceId }`. An AC's `sensor: { service, id }` is a thermometer for its room.
export const LINK_FIELDS = ['tuya', 'link', 'sensor'];

export function linkOf(d) {
  if (d?.link?.service && d.link.id) return { service: d.link.service, id: d.link.id };
  if (d?.tuya?.deviceId) return { service: 'smartlife', id: d.tuya.deviceId };
  return null;
}

export const isLinked = (d) => Boolean(linkOf(d));

/** The platforms House Control can link to, in the order the editor lists them. */
export const SERVICES = {
  govee: { name: 'Govee (LAN + Cloud)', short: 'Govee' },
  smartlife: { name: 'Smart Life', short: 'Smart Life' },
  homeassistant: { name: 'Home Assistant', short: 'Home Assistant' },
  hue: { name: 'Philips Hue', short: 'Hue' },
  homekit: { name: 'Apple Home', short: 'Apple Home' },
};
export const FLOOR_KINDS = ['oak', 'walnut', 'tile', 'stone', 'rug', 'patio', 'deck', 'grass'];

/**
 * Checks whether a light with an optional MM-DD seasonal window is active on `now`.
 * Supports ranges that wrap across New Year (e.g. "11-25" to "01-06").
 */
export function isWithinSeasonalWindow(seasonalFrom, seasonalTo, now = new Date()) {
  const from = String(seasonalFrom || '').trim();
  const to = String(seasonalTo || '').trim();
  if (!/^\d{2}-\d{2}$/.test(from) || !/^\d{2}-\d{2}$/.test(to)) return true;
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const cur = `${mm}-${dd}`;
  if (from <= to) return cur >= from && cur <= to;
  return cur >= from || cur <= to;
}

/**
 * Computes the circadian ("Natural Sun") target color temperature in Kelvin for a given Date.
 * Sunrise (07:00) -> 2700K, Solar Noon (13:00) -> 5500K, Sunset (18:30) -> 3000K, Night (21:30+) -> 2200K.
 */
export function computeCircadianKelvin(now = new Date()) {
  const h = now.getHours() + now.getMinutes() / 60;
  if (h < 6) return 2200;
  if (h < 9) return Math.round(2200 + ((h - 6) / 3) * (4600 - 2200));
  if (h < 13) return Math.round(4600 + ((h - 9) / 4) * (5500 - 4600));
  if (h < 16.5) return Math.round(5500 - ((h - 13) / 3.5) * (5500 - 4200));
  if (h < 19.5) return Math.round(4200 - ((h - 16.5) / 3) * (4200 - 2900));
  if (h < 22) return Math.round(2900 - ((h - 19.5) / 2.5) * (2900 - 2200));
  return 2200;
}

// The plan exactly as written on disk (the editor works on this form).
export async function loadRawConfig() {
  const boot = window.__HOUSE_BOOT__;
  const urlPlan = new URLSearchParams(location.search).get('plan');
  if (!urlPlan && boot?.config) return boot.config;
  const plan = urlPlan || (boot?.plan !== 'custom' && boot?.plan) || 'home';
  if (plan === 'custom') {
    const res = await fetch('/api/plan/custom');
    if (res.ok) return await res.json();
  }
  const res = await fetch(`./plans/${plan === 'custom' ? 'home' : plan}.json`);
  if (!res.ok) throw new ConfigError(`Plan "${plan}" not found (HTTP ${res.status})`);
  try {
    return await res.json();
  } catch (e) {
    throw new ConfigError(`Plan "${plan}" is not valid JSON: ${e.message}`);
  }
}

export async function loadConfig() {
  return normalize(await loadRawConfig());
}

function need(cond, msg) {
  if (!cond) throw new ConfigError(msg);
}

const isPoint = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);

export function normalize(raw) {
  need(raw && typeof raw === 'object', 'Plan must be a JSON object');
  need(Array.isArray(raw.rooms) && raw.rooms.length > 0, 'Plan needs at least one room in "rooms"');

  const ids = new Set();
  const unique = (id, what) => {
    need(typeof id === 'string' && id, `${what} is missing an "id"`);
    need(!ids.has(id), `Duplicate id "${id}"`);
    ids.add(id);
  };

  const rooms = raw.rooms.map((r) => {
    unique(r.id, 'A room');
    need(Array.isArray(r.rect) && r.rect.length === 4 && r.rect.every(Number.isFinite),
      `Room "${r.id}" needs "rect": [x, z, width, depth]`);
    const [x, z, w, d] = r.rect;
    need(w > 0 && d > 0, `Room "${r.id}" has an empty rect`);
    return {
      id: r.id,
      name: r.name || r.id,
      x, z, w, d,
      floor: r.floor || 'oak',
      wallColor: r.wallColor || null,
      fullWalls: Boolean(r.fullWalls),
      outdoor: Boolean(r.outdoor),
      locked: Boolean(r.locked),
    };
  });
  const roomIds = new Set(rooms.map((r) => r.id));

  const openings = (raw.openings || []).map((o, i) => {
    need(isPoint(o.from) && isPoint(o.to), `Opening #${i + 1} needs "from" and "to" points`);
    need(o.from[0] === o.to[0] || o.from[1] === o.to[1], `Opening #${i + 1} must be axis-aligned`);
    return { type: o.type || 'door', from: o.from, to: o.to, sill: o.sill ?? 0.85, head: o.head ?? 2.1, locked: Boolean(o.locked) };
  });

  const allLights = (raw.lights || []).map((l) => {
    unique(l.id, 'A light');
    need(roomIds.has(l.room), `Light "${l.id}" refers to unknown room "${l.room}"`);
    need(LIGHT_TYPES.includes(l.type), `Light "${l.id}" has unknown type "${l.type}" (use ${LIGHT_TYPES.join(', ')})`);
    need(isPoint(l.pos), `Light "${l.id}" needs "pos": [x, z]`);
    const seasonalActive = isWithinSeasonalWindow(l.seasonalFrom, l.seasonalTo);
    const seasonalAutoDisabled = Boolean(l.seasonalFrom && l.seasonalTo && !seasonalActive);
    const defaultW = DEFAULT_LIGHT_WATTS[l.type] || 10;
    const watts = Number.isFinite(Number(l.watts)) && Number(l.watts) > 0 ? Number(l.watts) : defaultW;
    return {
      ...l,
      name: l.name || l.id,
      rot: l.rot || 0,
      watts,
      disabled: Boolean(l.disabled),
      seasonalAutoDisabled,
      locked: Boolean(l.locked),
      capabilities: l.capabilities || [], // plain smart plugs: on/off only
    };
  });
  const lights = allLights.filter((l) => !l.disabled && !l.seasonalAutoDisabled);

  const acs = (raw.acs || []).map((a) => {
    unique(a.id, 'An AC');
    need(roomIds.has(a.room), `AC "${a.id}" refers to unknown room "${a.room}"`);
    need(isPoint(a.pos), `AC "${a.id}" needs "pos": [x, z]`);
    need(WALLS.includes(a.wall), `AC "${a.id}" needs "wall": one of ${WALLS.join(', ')}`);
    return { ...a, name: a.name || a.id, y: a.y ?? 2.2, min: a.min ?? 16, max: a.max ?? 30 };
  });

  const scenes = (raw.scenes || []).map((s) => {
    need(typeof s.id === 'string' && s.id, 'A scene is missing an "id"');
    return { id: s.id, name: s.name || s.id, icon: s.icon || 'sun', custom: Boolean(s.custom), lights: s.lights || {}, acs: s.acs || {} };
  });

  const cameras = (raw.cameras || []).map((c, i) => ({
    id: c.id || `cam.${i + 1}`,
    name: c.name || c.id || `Camera ${i + 1}`,
    cameraId: c.cameraId || '',
    room: c.room || rooms[0].id,
    pos: isPoint(c.pos) ? c.pos : [rooms[0].x + 0.5, rooms[0].z + 0.5],
    y: c.y ?? (raw.wallHeight ?? 2.6) - 0.35,
    rot: c.rot || 0,
    locked: Boolean(c.locked),
  }));

  const minX = Math.min(...rooms.map((r) => r.x));
  const minZ = Math.min(...rooms.map((r) => r.z));
  const maxX = Math.max(...rooms.map((r) => r.x + r.w));
  const maxZ = Math.max(...rooms.map((r) => r.z + r.d));

  return {
    name: raw.name || 'Home',
    wallHeight: raw.wallHeight ?? 2.6,
    interiorWallHeight: raw.interiorWallHeight ?? 1.25,
    camera: { azimuth: raw.camera?.azimuth ?? 34, elevation: raw.camera?.elevation ?? 47 },
    outdoorTemp: raw.outdoorTemp ?? 27,
    underlay: raw.underlay || null,
    rooms,
    openings,
    furniture: raw.furniture || [],
    lights,
    allLights,
    acs,
    cameras,
    scenes,
    bounds: { minX, minZ, maxX, maxZ },
  };
}
