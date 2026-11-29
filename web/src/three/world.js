// The 3D stage: renderer, camera rig (orbit + first-person walkthrough), picking,
// weather particles, interactive doors, and the per-frame animation loop.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { buildHouse } from './house.js';
import { buildFurniture } from './furniture.js';
import { LightUnit } from './lights.js';
import { ACUnit } from './ac.js';

export const STAGE_BG = '#0a0e1a';
export const STAGE_BG_DAY = '#17233a';

const rad = THREE.MathUtils.degToRad;
const clamp = THREE.MathUtils.clamp;
const ORBIT_AZ = 180;      // full orbit freedom with Sims-style dynamic wall cutaway
const EL_MIN = 20;
const EL_MAX = 82;
const ZOOM_MIN = 0.4;      // closest
const ZOOM_MAX = 1.4;

export function createWorld(canvas, config, store, { onHover, onPick, onMove, editable = false, selectable = false, background = STAGE_BG }) {
  let isEditable = Boolean(editable);
  const isSelectable = Boolean(selectable);
  let cutawayMode = localStorage.getItem('house-control:cutaway') || 'auto'; // 'auto' | 'low' | 'full'
  let lightingMode = localStorage.getItem('house-control:lighting') || 'night'; // 'night' | 'day' | 'auto'
  let weatherMode = localStorage.getItem('house-control:weather') || 'clear'; // 'clear' | 'rain' | 'snow' | 'stars'
  let walkthrough = false;

  let ecoMode = localStorage.getItem('house.ecoFps') !== '0';
  let dprCap = Number(localStorage.getItem('house.dprCap') || 1.35) || 1.35;

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, dprCap));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // the model is static: shadow maps are rendered once

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(background);

  const camera = new THREE.PerspectiveCamera(24, 1, 0.25, 250);

  const { minX, minZ, maxX, maxZ } = config.bounds;
  const H = config.wallHeight;
  const center = new THREE.Vector3((minX + maxX) / 2, 0, (minZ + maxZ) / 2);
  const span = Math.max(maxX - minX, maxZ - minZ);

  const baseAz = config.camera.azimuth;
  const camDir = new THREE.Vector3(Math.sin(rad(baseAz)), 0, Math.cos(rad(baseAz)));
  const liveCamDir = camDir.clone();

  /* ---------- content ---------- */

  const house = buildHouse(config, camDir);
  scene.add(house.group);
  const furnitureGroup = buildFurniture(config.furniture);
  scene.add(furnitureGroup);

  const furnitureMeshes = [];
  const interactiveFurnMeshes = [];
  const furnitureByIndex = new Map();
  furnitureGroup.children.forEach((g) => {
    if (g.userData?.kind === 'furniture') furnitureByIndex.set(g.userData.index, g);
    g.traverse((o) => {
      if (o.isMesh) {
        furnitureMeshes.push(o);
        if (o.userData?.interactiveProp) interactiveFurnMeshes.push(o);
      }
    });
  });

  const lights = new Map();
  for (const cfg of config.lights) {
    const unit = new LightUnit(cfg, H);
    lights.set(cfg.id, unit);
    scene.add(unit.group);
  }
  // Cap shadow-casting fixture lights so 15+ lights never exceed WebGL's 16-texture unit limit.
  let shadowBudget = 6;
  for (const unit of lights.values()) {
    for (const l of unit.lights) {
      if (l.castShadow) {
        if (shadowBudget > 0) shadowBudget--;
        else l.castShadow = false;
      }
    }
  }
  const acs = new Map();
  for (const cfg of config.acs) {
    const unit = new ACUnit(cfg);
    acs.set(cfg.id, unit);
    scene.add(unit.group);
  }

  /* ---------- 3D Security Camera Pins + Live Motion Alert Pulse ---------- */

  const cameraPins = new Map();
  const cameraHits = [];
  const findCameraRoom = (rawRoom) => {
    const raw = String(rawRoom || '').trim().toLowerCase();
    if (!raw) return config.rooms[0];
    const exact = config.rooms.find((r) => (r.id || '').toLowerCase() === raw || (r.name || '').toLowerCase() === raw);
    if (exact) return exact;
    if (/^(in|inside|indoor|home|main|couch|tv)$/i.test(raw)) {
      return config.rooms.find((r) => /living|lounge|family/i.test(`${r.id} ${r.name}`)) || config.rooms[0];
    }
    if (/^(out|outside|outdoor|front|porch|driveway|yard|door|exterior)$/i.test(raw)) {
      return config.rooms.find((r) => /entry|porch|front|garage/i.test(`${r.id} ${r.name}`)) || config.rooms[0];
    }
    if (raw.length >= 3) {
      const sub = config.rooms.find((r) => `${r.id} ${r.name}`.toLowerCase().includes(raw));
      if (sub) return sub;
    }
    return config.rooms[0];
  };
  const mergedCameras = [...(config.cameras || [])];
  const seenCamIds = new Set(mergedCameras.flatMap((c) => [c.cameraId, c.id].filter(Boolean)));
  const bootCameras = (typeof window !== 'undefined' && window.__HOUSE_BOOT__?.cameras?.cameras) || [];
  bootCameras.forEach((bc, i) => {
    if (seenCamIds.has(bc.id)) return;
    const rm = findCameraRoom(bc.room);
    const isOuter = /^(out|outside|outdoor|front|porch|driveway|yard|exterior)$/i.test(String(bc.room || '').trim());
    mergedCameras.push({
      id: bc.id || `cam.${i + 1}`,
      cameraId: bc.id,
      name: bc.name || bc.id,
      room: rm?.id || config.rooms[0]?.id,
      pos: rm
        ? (isOuter ? [rm.x + rm.w * 0.5, rm.z + Math.max(0.25, rm.d - 0.25)] : [rm.x + 0.35 + (i % 3) * 0.45, rm.z + 0.35])
        : [center.x, center.z],
      y: Math.max(1.8, H - 0.35),
      rot: isOuter ? 0 : 45,
      locked: false,
    });
  });
  const planCameras = mergedCameras;

  const camBodyMat = new THREE.MeshStandardMaterial({ color: '#f1f5f9', roughness: 0.35, metalness: 0.25 });
  const camLensMat = new THREE.MeshStandardMaterial({ color: '#0f172a', roughness: 0.15, metalness: 0.8 });
  for (const camCfg of planCameras) {
    const g = new THREE.Group();
    g.position.set(camCfg.pos[0], camCfg.y ?? (H - 0.35), camCfg.pos[1]);
    g.rotation.y = rad(camCfg.rot || 0);

    const body = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.08, 0.15), camBodyMat);
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.036, 0.05, 14), camLensMat);
    lens.rotation.x = Math.PI / 2;
    lens.position.set(0, 0, 0.085);

    const ledMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    const led = new THREE.Mesh(new THREE.SphereGeometry(0.014, 8, 8), ledMat);
    led.position.set(0, 0.048, 0.04);

    const coneMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const cone = new THREE.Mesh(new THREE.ConeGeometry(0.65, 1.35, 16, 1, true), coneMat);
    cone.rotation.x = -Math.PI / 2;
    cone.position.set(0, -0.08, 0.72);

    const hit = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.45, 0.55), new THREE.MeshBasicMaterial());
    hit.position.set(0, 0, 0.12);
    hit.visible = false;
    hit.userData = {
      kind: 'camera',
      id: camCfg.id,
      cameraId: camCfg.cameraId || camCfg.id,
      name: camCfg.name || camCfg.id,
    };

    g.add(body, lens, led, cone, hit);
    scene.add(g);
    cameraHits.push(hit);
    cameraPins.set(camCfg.cameraId || camCfg.id, {
      cfg: camCfg,
      group: g,
      hit,
      coneMat,
      ledMat,
      alertUntil: 0,
    });
  }

  const baseHitTargets = [
    ...[...lights.values()].map((u) => u.hit),
    ...[...acs.values()].map((u) => u.hit),
    ...cameraHits,
    ...(house.doorHits || []),
    ...interactiveFurnMeshes,
    ...house.floors,
  ];

  /* ---------- 3D Selection Highlight Overlay ---------- */

  const selectionOverlay = new THREE.Group();
  selectionOverlay.renderOrder = 900;
  scene.add(selectionOverlay);

  const hlFillMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.22,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  const hlEdgeMat = new THREE.LineBasicMaterial({ color: 0x7dd3fc, transparent: true, opacity: 0.96 });
  const hlXrayEdgeMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.35, depthTest: false });
  const hlWallFillMat = new THREE.MeshBasicMaterial({
    color: 0xfbbf24,
    transparent: true,
    opacity: 0.26,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  const hlWallEdgeMat = new THREE.LineBasicMaterial({ color: 0xfde68a, transparent: true, opacity: 0.98 });
  // Hover preview (editor): faint white outline so you can see what a click will select.
  const hoverOverlay = new THREE.Group();
  hoverOverlay.renderOrder = 890;
  scene.add(hoverOverlay);
  const hoverFillMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.08,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  const hoverEdgeMat = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.7 });
  let overlayTarget = selectionOverlay;
  let overlayHover = false;
  // Opening (door/window) being slid along its wall: shifts its highlight before the walls are rebuilt.
  let openingDragOffset = null;
  const hlRingGeoBox = new THREE.Box3();
  const hlRingSize = new THREE.Vector3();
  const hlRingCenter = new THREE.Vector3();
  let currentSelection = { primary: null, extras: [] };

  function clearOverlayGroup(group) {
    while (group.children.length) {
      const child = group.children[group.children.length - 1];
      group.remove(child);
      child.geometry?.dispose?.();
    }
  }

  function clearSelectionOverlay() {
    while (selectionOverlay.children.length) {
      const child = selectionOverlay.children[selectionOverlay.children.length - 1];
      selectionOverlay.remove(child);
      child.geometry?.dispose?.();
    }
  }

  function addBoxHighlight(cx, cy, cz, sx, sy, sz, { warm = false, floorRing = false } = {}) {
    const px = Math.max(0.14, sx + 0.05);
    const py = Math.max(0.08, sy + 0.05);
    const pz = Math.max(0.14, sz + 0.05);
    const geo = new THREE.BoxGeometry(px, py, pz);
    const fillMat = overlayHover ? hoverFillMat : (warm ? hlWallFillMat : hlFillMat);
    const edgeMat = overlayHover ? hoverEdgeMat : (warm ? hlWallEdgeMat : hlEdgeMat);
    const mesh = new THREE.Mesh(geo, fillMat);
    mesh.position.set(cx, cy, cz);
    mesh.renderOrder = 900;

    const edgesGeo = new THREE.EdgesGeometry(geo);
    const edges = new THREE.LineSegments(edgesGeo, edgeMat);
    edges.position.set(cx, cy, cz);
    edges.renderOrder = 901;

    if (overlayHover) {
      overlayTarget.add(mesh, edges);
      return;
    }

    const xrayEdges = new THREE.LineSegments(edgesGeo.clone(), hlXrayEdgeMat);
    xrayEdges.position.set(cx, cy, cz);
    xrayEdges.renderOrder = 902;

    overlayTarget.add(mesh, edges, xrayEdges);

    if (floorRing) {
      const ringGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(px + 0.14, 0.02, pz + 0.14));
      const ring = new THREE.LineSegments(ringGeo, warm ? hlWallEdgeMat : hlEdgeMat);
      ring.position.set(cx, 0.015, cz);
      ring.renderOrder = 903;
      overlayTarget.add(ring);
    }
  }

  function addHighlightForTarget(t) {
    if (!t) return;
    if (t.kind === 'furniture') {
      const grp = furnitureByIndex.get(t.index);
      if (!grp) return;
      grp.updateWorldMatrix(true, true);
      hlRingGeoBox.setFromObject(grp);
      if (hlRingGeoBox.isEmpty()) return;
      hlRingGeoBox.getSize(hlRingSize);
      hlRingGeoBox.getCenter(hlRingCenter);
      addBoxHighlight(hlRingCenter.x, hlRingCenter.y, hlRingCenter.z, hlRingSize.x, hlRingSize.y, hlRingSize.z, { floorRing: true });
    } else if (t.kind === 'light') {
      const unit = lights.get(t.id);
      if (!unit) return;
      unit.group.updateWorldMatrix(true, true);
      hlRingGeoBox.setFromObject(unit.group);
      hlRingGeoBox.getSize(hlRingSize);
      hlRingGeoBox.getCenter(hlRingCenter);
      addBoxHighlight(
        hlRingCenter.x,
        hlRingCenter.y,
        hlRingCenter.z,
        Math.max(0.36, hlRingSize.x),
        Math.max(0.32, hlRingSize.y),
        Math.max(0.36, hlRingSize.z),
        { floorRing: true }
      );
    } else if (t.kind === 'ac') {
      const unit = acs.get(t.id);
      if (!unit) return;
      unit.group.updateWorldMatrix(true, true);
      hlRingGeoBox.setFromObject(unit.group);
      hlRingGeoBox.getSize(hlRingSize);
      hlRingGeoBox.getCenter(hlRingCenter);
      addBoxHighlight(hlRingCenter.x, hlRingCenter.y, hlRingCenter.z, Math.max(0.4, hlRingSize.x), Math.max(0.3, hlRingSize.y), Math.max(0.4, hlRingSize.z));
    } else if (t.kind === 'camera') {
      const pin = cameraPins.get(t.cameraId || t.id);
      if (!pin) return;
      pin.group.updateWorldMatrix(true, true);
      const p = pin.group.position;
      addBoxHighlight(p.x, p.y, p.z, 0.34, 0.28, 0.34, { floorRing: true });
    } else if (t.kind === 'opening') {
      const entry = house.openingEntries?.get(t.index);
      if (entry) {
        const len = Math.max(0.3, entry.b - entry.a);
        const shift = openingDragOffset?.index === t.index ? openingDragOffset.d : 0;
        const mid = (entry.a + entry.b) / 2 + shift;
        const standing = entry.fullGroup ? entry.fullGroup.visible : true;
        const y0 = standing ? entry.y0 : 0;
        const y1 = standing ? entry.y1 : 0.16;
        const cx = entry.axis === 'x' ? mid : entry.c;
        const cz = entry.axis === 'x' ? entry.c : mid;
        const sx = entry.axis === 'x' ? len : Math.max(0.24, entry.t + 0.08);
        const sz = entry.axis === 'x' ? Math.max(0.24, entry.t + 0.08) : len;
        addBoxHighlight(cx, (y0 + y1) / 2, cz, sx, Math.max(0.14, y1 - y0), sz, { warm: true, floorRing: true });
      } else {
        const o = config.openings?.[t.index];
        if (!o) return;
        const cx = (o.from[0] + o.to[0]) / 2;
        const cz = (o.from[1] + o.to[1]) / 2;
        const alongX = Math.abs(o.to[0] - o.from[0]) >= Math.abs(o.to[1] - o.from[1]);
        const len = Math.max(0.3, Math.hypot(o.to[0] - o.from[0], o.to[1] - o.from[1]));
        addBoxHighlight(cx, 1.0, cz, alongX ? len : 0.26, 2.0, alongX ? 0.26 : len, { warm: true, floorRing: true });
      }
    } else if (t.kind === 'wall') {
      const seg = house.wallSegmentMap?.get(t.wallIndex);
      if (!seg) return;
      const len = Math.max(0.2, seg.b - seg.a);
      const mid = (seg.a + seg.b) / 2;
      const h = seg.curbGroup?.visible ? 0.16 : seg.y1;
      const cx = seg.axis === 'x' ? mid : seg.c;
      const cz = seg.axis === 'x' ? seg.c : mid;
      const sx = seg.axis === 'x' ? len : seg.t + 0.05;
      const sz = seg.axis === 'x' ? seg.t + 0.05 : len;
      addBoxHighlight(cx, h / 2, cz, sx, h, sz, { warm: true });
    } else if (t.kind === 'room') {
      const r = config.rooms.find((x) => x.id === t.id);
      if (!r) return;
      const fillGeo = new THREE.BoxGeometry(r.w, 0.016, r.d);
      const fillMesh = new THREE.Mesh(fillGeo, overlayHover ? hoverFillMat : hlFillMat);
      fillMesh.position.set(r.x + r.w / 2, 0.012, r.z + r.d / 2);
      fillMesh.renderOrder = 900;
      const edgeGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(r.w, 0.04, r.d));
      const edgeMesh = new THREE.LineSegments(edgeGeo, overlayHover ? hoverEdgeMat : hlEdgeMat);
      edgeMesh.position.set(r.x + r.w / 2, 0.025, r.z + r.d / 2);
      edgeMesh.renderOrder = 901;
      overlayTarget.add(fillMesh, edgeMesh);
    }
  }

  function sameTarget(a, b) {
    if (!a || !b || a.kind !== b.kind) return false;
    if (a.kind === 'furniture' || a.kind === 'opening') return a.index === b.index;
    if (a.kind === 'wall') return a.wallIndex === b.wallIndex;
    if (a.kind === 'camera') return (a.cameraId || a.id) === (b.cameraId || b.id);
    return a.id === b.id;
  }

  // Doors report kind 'door' when hovered; the editor works with their opening.
  const asSelectable = (t) => (t?.kind === 'door' ? { kind: 'opening', index: t.openIdx } : t);

  function rebuildHoverOverlay() {
    clearOverlayGroup(hoverOverlay);
    const t = asSelectable(hovered);
    if (!isSelectable || !t || t.kind === 'room' || dragItem?.moved) return;
    const sel = [currentSelection.primary, ...currentSelection.extras];
    if (sel.some((s) => sameTarget(s, t))) return;
    overlayTarget = hoverOverlay;
    overlayHover = true;
    try { addHighlightForTarget(t); } finally {
      overlayTarget = selectionOverlay;
      overlayHover = false;
    }
  }

  function rebuildSelectionOverlay() {
    clearSelectionOverlay();
    if (currentSelection.primary) addHighlightForTarget(currentSelection.primary);
    for (const extra of currentSelection.extras) addHighlightForTarget(extra);
    rebuildHoverOverlay();
  }

  /* ---------- 3D Room Temperature & Wattage Heatmap Overlay ---------- */

  let heatmapMode = 'off'; // 'off' | 'temp' | 'watts'
  let autoOrbit = false;
  const heatmapGroup = new THREE.Group();
  heatmapGroup.visible = false;
  scene.add(heatmapGroup);

  const heatmapPads = new Map();
  for (const rm of config.rooms) {
    const padMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    });
    const pad = new THREE.Mesh(new THREE.PlaneGeometry(Math.max(0.2, rm.w - 0.14), Math.max(0.2, rm.d - 0.14)), padMat);
    pad.rotation.x = -Math.PI / 2;
    pad.position.set(rm.x + rm.w / 2, 0.035, rm.z + rm.d / 2);

    const badgeCanvas = document.createElement('canvas');
    badgeCanvas.width = 256;
    badgeCanvas.height = 80;
    const badgeTex = new THREE.CanvasTexture(badgeCanvas);
    const spriteMat = new THREE.SpriteMaterial({ map: badgeTex, transparent: true, depthTest: false });
    const sprite = new THREE.Sprite(spriteMat);
    sprite.scale.set(1.65, 0.52, 1);
    sprite.position.set(rm.x + rm.w / 2, 1.35, rm.z + rm.d / 2);

    heatmapGroup.add(pad, sprite);
    heatmapPads.set(rm.id, { rm, pad, padMat, badgeCanvas, badgeTex, sprite });
  }

  function updateHeatmapVisuals() {
    if (heatmapMode === 'off') {
      heatmapGroup.visible = false;
      return;
    }
    heatmapGroup.visible = true;
    for (const [roomId, entry] of heatmapPads.entries()) {
      const { rm, padMat, badgeCanvas, badgeTex } = entry;
      // Compute room watts
      let watts = 0;
      for (const l of config.lights) {
        if (l.room !== roomId) continue;
        const st = store.state.lights?.[l.id];
        if (st?.on) {
          const maxW = Number(l.watts) || 9;
          const b = l.capabilities.includes('brightness') ? clamp(st.brightness ?? 1, 0.05, 1) : 1;
          watts += maxW * (0.15 + 0.85 * b);
        }
      }
      watts = Math.round(watts * 10) / 10;

      // Compute room temperature (from room AC or outdoor baseline)
      const roomAc = config.acs.find((a) => a.room === roomId);
      const acSt = roomAc ? store.state.acs?.[roomAc.id] : null;
      const tempC = acSt?.roomTemp ?? (acSt?.on ? acSt.target : (22.0 + (watts > 20 ? 0.8 : 0)));

      if (heatmapMode === 'temp') {
        const tNorm = clamp((tempC - 17) / 11, 0, 1);
        padMat.color.setHSL(0.58 - tNorm * 0.54, 0.85, 0.52);
      } else {
        const wNorm = clamp(watts / 45, 0, 1);
        padMat.color.setHSL(0.38 - wNorm * 0.36, 0.88, 0.5);
      }

      const ctx = badgeCanvas.getContext('2d');
      ctx.clearRect(0, 0, 256, 80);
      ctx.fillStyle = 'rgba(10, 14, 24, 0.84)';
      ctx.beginPath();
      ctx.roundRect(8, 8, 240, 64, 16);
      ctx.fill();
      ctx.strokeStyle = `#${padMat.color.getHexString()}`;
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 21px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(rm.name || rm.id, 128, 35);
      ctx.fillStyle = '#93c5fd';
      ctx.font = '600 18px system-ui, sans-serif';
      ctx.fillText(`${tempC.toFixed(1)}°C  ·  ${watts}W`, 128, 60);
      badgeTex.needsUpdate = true;
    }
  }

  // Ambience + Sun/Moon directional light
  const hemi = new THREE.HemisphereLight(0x8ea6ff, 0x0b0e17, 0.42);
  scene.add(hemi);
  const moon = new THREE.DirectionalLight(0xa9c0ff, 0.6);
  moon.position.copy(center).add(new THREE.Vector3(camDir.x * 3.2 + 1.5, 10, camDir.z * 3.2 - 1.5));
  moon.target.position.copy(center);
  moon.castShadow = true;
  moon.shadow.mapSize.set(2048, 2048);
  const sc = moon.shadow.camera;
  sc.left = sc.bottom = -span * 0.85;
  sc.right = sc.top = span * 0.85;
  sc.near = 1;
  sc.far = 30;
  moon.shadow.bias = -0.0008;
  moon.shadow.normalBias = 0.04;
  moon.shadow.radius = 4;
  scene.add(moon, moon.target);

  function applyLightingEnvironment() {
    const hour = new Date().getHours();
    const isDay = lightingMode === 'day' || (lightingMode === 'auto' && hour >= 7 && hour < 19);
    if (isDay) {
      hemi.color.setHex(0xdbeafe);
      hemi.groundColor.setHex(0x2e3646);
      hemi.intensity = 0.88;
      moon.color.setHex(0xfff3db);
      moon.intensity = 1.25;
      scene.background.set(STAGE_BG_DAY);
    } else {
      hemi.color.setHex(0x8ea6ff);
      hemi.groundColor.setHex(0x0b0e17);
      hemi.intensity = 0.42;
      moon.color.setHex(0xa9c0ff);
      moon.intensity = 0.6;
      scene.background.set(background || STAGE_BG);
    }
  }
  applyLightingEnvironment();

  /* ---------- Weather Particle System ---------- */

  const PARTICLE_COUNT = 420;
  const weatherGeo = new THREE.BufferGeometry();
  const weatherPositions = new Float32Array(PARTICLE_COUNT * 3);
  const weatherSpeeds = new Float32Array(PARTICLE_COUNT);
  for (let i = 0; i < PARTICLE_COUNT; i++) {
    weatherPositions[i * 3] = minX - 4 + Math.random() * (maxX - minX + 8);
    weatherPositions[i * 3 + 1] = Math.random() * 8;
    weatherPositions[i * 3 + 2] = minZ - 4 + Math.random() * (maxZ - minZ + 8);
    weatherSpeeds[i] = 0.65 + Math.random() * 0.7;
  }
  weatherGeo.setAttribute('position', new THREE.BufferAttribute(weatherPositions, 3));
  const weatherMat = new THREE.PointsMaterial({
    color: 0x9ec5ff,
    size: 0.09,
    transparent: true,
    opacity: 0.75,
    depthWrite: false,
  });
  const weatherPoints = new THREE.Points(weatherGeo, weatherMat);
  weatherPoints.visible = weatherMode !== 'clear';
  scene.add(weatherPoints);

  function configureWeatherMaterial() {
    weatherPoints.visible = weatherMode !== 'clear';
    if (weatherMode === 'rain') {
      weatherMat.color.setHex(0x7dd3fc);
      weatherMat.size = 0.075;
      weatherMat.opacity = 0.72;
    } else if (weatherMode === 'snow') {
      weatherMat.color.setHex(0xf8fafc);
      weatherMat.size = 0.12;
      weatherMat.opacity = 0.88;
    } else if (weatherMode === 'stars') {
      weatherMat.color.setHex(0xfef08a);
      weatherMat.size = 0.11;
      weatherMat.opacity = 0.82;
    }
  }
  configureWeatherMaterial();

  function updateWeather(dt, nowSec) {
    if (weatherMode === 'clear') return false;
    const pos = weatherGeo.attributes.position.array;
    if (weatherMode === 'stars') {
      weatherMat.opacity = 0.58 + 0.28 * Math.sin(nowSec * 2.1);
      return true;
    }
    const fallRate = weatherMode === 'rain' ? 6.8 : 1.35;
    const driftX = weatherMode === 'rain' ? 0.6 : Math.sin(nowSec * 0.9) * 0.45;
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const idx = i * 3;
      pos[idx] += driftX * dt * weatherSpeeds[i];
      pos[idx + 1] -= fallRate * dt * weatherSpeeds[i];
      if (pos[idx + 1] < -0.2) {
        pos[idx] = minX - 4 + Math.random() * (maxX - minX + 8);
        pos[idx + 1] = 6.5 + Math.random() * 2;
        pos[idx + 2] = minZ - 4 + Math.random() * (maxZ - minZ + 8);
      }
    }
    weatherGeo.attributes.position.needsUpdate = true;
    return true;
  }

  /* ---------- post-processing ---------- */

  const target = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(4, 4), 0.34, 0.5, 1.0);
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  /* ---------- camera rig (orbit + first-person walkthrough) ---------- */

  const rig = {
    az: baseAz, el: config.camera.elevation, dist: 30, target: center.clone(),
    goal: { az: baseAz, el: config.camera.elevation, dist: 30, target: center.clone() },
    zoom: 1, focus: null,
    panOffset: new THREE.Vector3(0, 0, 0),
  };

  // First-person walkthrough state
  const walk = {
    pos: new THREE.Vector3(center.x, 1.62, center.z),
    goalPos: new THREE.Vector3(center.x, 1.62, center.z),
    yaw: 0,
    pitch: -0.06,
    goalYaw: 0,
    goalPitch: -0.06,
    keys: new Set(),
    padF: 0,
    padR: 0,
  };

  let lastUserTouchAt = performance.now();
  let lastWheelAt = 0;
  const markTouch = () => { lastUserTouchAt = performance.now(); };

  let width = 1;
  let height = 1;
  let topInset = 0;    // pixels at the top covered by the header
  let bottomInset = 0; // pixels at the bottom covered by the panel

  const v = new THREE.Vector3();
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const fwd = new THREE.Vector3();
  const tmpBox = new THREE.Box3();
  const tmpBoxMin = new THREE.Vector3();
  const tmpBoxMax = new THREE.Vector3();
  const tmpCenter = new THREE.Vector3();
  const tmpCenterSize = new THREE.Vector3();

  function basis(az, el) {
    const a = rad(az);
    const e = rad(el);
    fwd.set(-Math.sin(a) * Math.cos(e), -Math.sin(e), -Math.cos(a) * Math.cos(e));
    right.set(Math.cos(a), 0, -Math.sin(a));
    up.crossVectors(right, fwd);
  }

  // Smallest distance at which `box` fits the usable part of the viewport.
  function fitDistance(box, az, el, fill) {
    basis(az, el);
    const c = box.getCenter(tmpCenter);
    const usableH = Math.max(0.3, (height - topInset - bottomInset) / height);
    const tanV = Math.tan(rad(camera.fov / 2)) * fill * usableH;
    const tanH = Math.tan(rad(camera.fov / 2)) * camera.aspect * fill;
    let dist = 0;
    for (let i = 0; i < 8; i++) {
      v.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).sub(c);
      const depth = v.dot(fwd);
      dist = Math.max(dist, Math.abs(v.dot(right)) / tanH - depth, Math.abs(v.dot(up)) / tanV - depth);
    }
    return { dist, center: c };
  }

  function frameGoal() {
    if (walkthrough) return;
    const f = rig.focus;
    let box = null;
    let fill = 0.96;
    if (f?.kind === 'room') {
      const r = config.rooms.find((x) => x.id === f.id);
      if (r) {
        box = tmpBox.set(tmpBoxMin.set(r.x, 0, r.z), tmpBoxMax.set(r.x + r.w, H * 0.75, r.z + r.d));
        fill = 0.84;
      }
    } else if (f?.kind === 'ac') {
      const unit = acs.get(f.id);
      if (unit) {
        const p = unit.group.position;
        const out = tmpBoxMin.set(0, 0, 1).applyQuaternion(unit.group.quaternion);
        box = tmpBox.setFromCenterAndSize(
          tmpBoxMax.set(p.x + out.x * 1.3, 1.25, p.z + out.z * 1.3), tmpCenterSize.set(3.6, 2.6, 3.6));
        fill = 0.92;
      }
    }
    if (!box) {
      box = tmpBox.set(tmpBoxMin.set(minX, 0, minZ), tmpBoxMax.set(maxX, H * 0.8, maxZ));
    }
    const { dist, center: c } = fitDistance(box, rig.goal.az, rig.goal.el, fill);
    rig.goal.dist = dist * rig.zoom;
    rig.goal.target.copy(c).add(rig.panOffset);
  }

  function updateRig(dt, instant = false) {
    if (walkthrough) {
      const speed = 3.2;
      let moveF = walk.padF || 0;
      let moveR = walk.padR || 0;
      if (walk.keys.has('KeyW') || walk.keys.has('ArrowUp')) moveF += 1;
      if (walk.keys.has('KeyS') || walk.keys.has('ArrowDown')) moveF -= 1;
      if (walk.keys.has('KeyD') || walk.keys.has('ArrowRight')) moveR += 1;
      if (walk.keys.has('KeyA') || walk.keys.has('ArrowLeft')) moveR -= 1;

      if (moveF || moveR) {
        const sinY = Math.sin(walk.yaw);
        const cosY = Math.cos(walk.yaw);
        walk.goalPos.x = clamp(walk.goalPos.x + (-sinY * moveF + cosY * moveR) * speed * dt, minX + 0.3, maxX - 0.3);
        walk.goalPos.z = clamp(walk.goalPos.z + (-cosY * moveF - sinY * moveR) * speed * dt, minZ + 0.3, maxZ - 0.3);
      }

      const k = instant ? 1 : 1 - Math.exp(-dt * 8);
      const delta = walk.pos.distanceTo(walk.goalPos) * 4
        + Math.abs(walk.goalYaw - walk.yaw)
        + Math.abs(walk.goalPitch - walk.pitch);
      walk.pos.lerp(walk.goalPos, k);
      walk.yaw += (walk.goalYaw - walk.yaw) * k;
      walk.pitch += (walk.goalPitch - walk.pitch) * k;

      camera.position.copy(walk.pos);
      const lookDir = new THREE.Vector3(
        -Math.sin(walk.yaw) * Math.cos(walk.pitch),
        Math.sin(walk.pitch),
        -Math.cos(walk.yaw) * Math.cos(walk.pitch)
      );
      camera.up.set(0, 1, 0);
      camera.lookAt(v.copy(walk.pos).add(lookDir));
      if (house.updateCutaway?.(liveCamDir, 'full')) {
        shadowFrames = Math.max(shadowFrames, 2);
      }
      return delta > 0.002 || moveF !== 0 || moveR !== 0;
    }

    if (autoOrbit && !drag && !dragItem) {
      rig.goal.az += dt * 11;
    }

    const k = instant ? 1 : 1 - Math.exp(-dt * 5.5);
    const kDist = instant ? 1 : 1 - Math.exp(-dt * 11);
    const g = rig.goal;
    const delta = Math.abs(g.az - rig.az) + Math.abs(g.el - rig.el) + Math.abs(g.dist - rig.dist) * 2
      + rig.target.distanceTo(g.target) * 4;
    rig.az += (g.az - rig.az) * k;
    rig.el += (g.el - rig.el) * k;
    rig.dist += (g.dist - rig.dist) * kDist;
    rig.target.lerp(g.target, k);
    basis(rig.az, rig.el);
    camera.position.copy(rig.target).addScaledVector(fwd, -rig.dist);
    camera.up.set(0, 1, 0);
    camera.lookAt(rig.target);
    liveCamDir.set(Math.sin(rad(rig.az)), 0, Math.cos(rad(rig.az)));
    if (house.updateCutaway?.(liveCamDir, cutawayMode)) {
      shadowFrames = Math.max(shadowFrames, 2);
      if (currentSelection.primary?.kind === 'wall' || currentSelection.primary?.kind === 'opening') {
        rebuildSelectionOverlay();
      }
    }
    return delta > 0.002 || autoOrbit;
  }

  // Walkthrough keyboard listeners
  const onKeyDown = (ev) => {
    if (!walkthrough) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) return;
    if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(ev.code)) {
      walk.keys.add(ev.code);
      wake(4);
    }
  };
  const onKeyUp = (ev) => {
    walk.keys.delete(ev.code);
  };
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  /* ---------- state sync ---------- */

  function syncAll(opts = {}) {
    let i = 0;
    for (const [id, unit] of lights) {
      unit.apply(store.state.lights[id], { ...opts, delay: opts.stagger ? 0.25 + i++ * 0.06 : 0 });
    }
    for (const [id, unit] of acs) unit.apply(store.state.acs[id], opts);
    updateHeatmapVisuals();
    wake();
  }

  const unsubscribe = store.on((change) => {
    if (change.type === 'tick') return;
    if (change.type === 'light') lights.get(change.id)?.apply(store.state.lights[change.id]);
    else if (change.type === 'ac') acs.get(change.id)?.apply(store.state.acs[change.id]);
    else syncAll();
    updateHeatmapVisuals();
    wake();
  });

  /* ---------- picking & 3D floor-plane dragging ---------- */

  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const floorPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const planePt = new THREE.Vector3();
  let hovered = null;
  let drag = null;
  let dragItem = null;

  function setRay(ev) {
    const r = canvas.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
  }

  function isChainVisible(obj) {
    for (let p = obj; p; p = p.parent) {
      if (!p.visible) return false;
    }
    return true;
  }

  function pick(ev) {
    setRay(ev);
    const targets = (isEditable || isSelectable)
      ? [...baseHitTargets, ...furnitureMeshes, ...(house.openingHits || []), ...(house.wallHits || [])]
      : baseHitTargets;
    const hits = raycaster.intersectObjects(targets, false).filter((h) => {
      // Invisible raycast hitboxes (e.g. door/light click volumes) have object.visible === false on themselves,
      // while their parent groups control cutaway visibility. Check ancestor visibility for parents.
      let p = h.object.parent;
      while (p) {
        if (!p.visible) return false;
        p = p.parent;
      }
      return h.object.userData?.kind ? true : isChainVisible(h.object);
    });
    if (!hits.length) return null;
    // Devices, doors, and furniture win over the room floor they stand on.
    const nonFloor = hits.find((h) => h.object.userData.kind && h.object.userData.kind !== 'room');
    const chosen = nonFloor || hits[0];
    return { ...chosen.object.userData, hitPoint: chosen.point };
  }

  function pickFloorPoint(ev, yPlane = 0) {
    setRay(ev);
    floorPlane.constant = -yPlane;
    return raycaster.ray.intersectPlane(floorPlane, planePt) ? [planePt.x, planePt.z] : null;
  }

  function unitOf(t) {
    return t?.kind === 'light' ? lights.get(t.id) : t?.kind === 'ac' ? acs.get(t.id) : null;
  }

  function object3DOf(t) {
    if (t?.kind === 'furniture') return furnitureByIndex.get(t.index) || null;
    if (t?.kind === 'light') return lights.get(t.id)?.group || null;
    if (t?.kind === 'camera') return cameraPins.get(t.cameraId || t.id)?.group || null;
    return null;
  }

  function isTargetLocked(t) {
    if (t?.kind === 'furniture') return Boolean(config.furniture[t.index]?.locked);
    if (t?.kind === 'light') return Boolean(config.lights.find((l) => l.id === t.id)?.locked);
    if (t?.kind === 'ac') return Boolean(config.acs.find((a) => a.id === t.id)?.locked);
    if (t?.kind === 'camera') return Boolean(config.cameras?.find((c) => c.id === t.id)?.locked);
    if (t?.kind === 'room') return Boolean(config.rooms.find((r) => r.id === t.id)?.locked);
    return false;
  }

  function screenAnchor(t) {
    const unit = unitOf(t);
    if (unit) {
      unit.anchor(v).project(camera);
      return { x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height };
    }
    if (t?.kind === 'camera') {
      const pin = cameraPins.get(t.cameraId || t.id);
      if (!pin) return null;
      v.copy(pin.group.position).project(camera);
      return { x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height };
    }
    // Editor-only anchors so hover labels can name furniture, doors, windows and walls.
    if (!isSelectable || !t) return null;
    if (t.kind === 'furniture') {
      const grp = furnitureByIndex.get(t.index);
      if (!grp) return null;
      hlRingGeoBox.setFromObject(grp);
      if (hlRingGeoBox.isEmpty()) return null;
      hlRingGeoBox.getCenter(hlRingCenter);
      v.set(hlRingCenter.x, hlRingGeoBox.max.y, hlRingCenter.z);
    } else if (t.kind === 'opening' || t.kind === 'door') {
      const entry = house.openingEntries?.get(t.kind === 'door' ? t.openIdx : t.index);
      if (!entry) return null;
      const mid = (entry.a + entry.b) / 2;
      const standing = entry.fullGroup ? entry.fullGroup.visible : true;
      const y = standing ? entry.y1 : 0.2;
      v.set(entry.axis === 'x' ? mid : entry.c, y, entry.axis === 'x' ? entry.c : mid);
    } else if (t.kind === 'wall') {
      const seg = house.wallSegmentMap?.get(t.wallIndex);
      if (!seg) return null;
      const mid = (seg.a + seg.b) / 2;
      const y = seg.curbGroup?.visible ? 0.2 : seg.y1;
      v.set(seg.axis === 'x' ? mid : seg.c, y, seg.axis === 'x' ? seg.c : mid);
    } else {
      return null;
    }
    v.project(camera);
    return { x: (v.x * 0.5 + 0.5) * width, y: (-v.y * 0.5 + 0.5) * height };
  }

  function setHover(t) {
    const same = hovered?.kind === t?.kind && hovered?.id === t?.id && hovered?.index === t?.index
      && hovered?.wallIndex === t?.wallIndex && hovered?.openIdx === t?.openIdx;
    if (same) return;
    const prev = unitOf(hovered);
    if (prev) prev.hoverGoal = 0;
    hovered = t && (t.kind !== 'room' || isEditable) ? t : null;
    const next = unitOf(hovered);
    if (next) next.hoverGoal = 1;
    rebuildHoverOverlay();
    if (dragItem?.moved || drag?.moved) {
      canvas.style.cursor = 'grabbing';
    } else if (hovered && hovered.kind !== 'room') {
      canvas.style.cursor = isEditable && !isTargetLocked(hovered) ? 'move' : 'pointer';
    } else {
      canvas.style.cursor = 'grab';
    }
    const anchor = screenAnchor(hovered);
    onHover(hovered && anchor ? { ...hovered, ...anchor } : null);
    wake();
  }

  // Two fingers pinch to zoom AND pan across the house on touchscreens (e.g. Surface Pro 7).
  const fingers = new Map();
  let pinch = null;
  const spread = () => {
    const [a, b] = [...fingers.values()];
    return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  };
  const midpoint = () => {
    const [a, b] = [...fingers.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  };

  canvas.addEventListener('pointerdown', (ev) => {
    markTouch();
    canvas.setPointerCapture(ev.pointerId);
    fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (fingers.size === 2) {
      const mid = midpoint();
      pinch = {
        spread: spread(),
        zoom: rig.zoom,
        midX: mid.x,
        midY: mid.y,
        panStart: rig.panOffset.clone(),
      };
      drag = null;
      dragItem = null;
      setHover(null);
      return;
    }
    if (fingers.size > 2) return;

    if (isEditable && onMove && ev.button === 0 && !ev.shiftKey) {
      const hit = pick(ev);
      // Doors / windows / archways slide along their wall; the walls rebuild when you let go.
      if (hit && (hit.kind === 'opening' || hit.kind === 'door')) {
        const index = hit.kind === 'door' ? hit.openIdx : hit.index;
        const entry = house.openingEntries?.get(index);
        const pt = pickFloorPoint(ev, 0);
        if (entry && pt && !config.openings?.[index]?.locked) {
          dragItem = {
            kind: 'opening',
            target: { kind: 'opening', index },
            axis: entry.axis,
            startAlong: entry.axis === 'x' ? pt[0] : pt[1],
            startClient: [ev.clientX, ev.clientY],
            d: 0,
            moved: false,
          };
          return;
        }
      }
      if (hit && (hit.kind === 'furniture' || hit.kind === 'light' || hit.kind === 'camera') && !isTargetLocked(hit)) {
        const obj = object3DOf(hit);
        const yPlane = obj ? obj.position.y : 0;
        const pt = pickFloorPoint(ev, yPlane);
        if (obj && pt) {
          dragItem = {
            target: hit,
            obj,
            yPlane,
            startClient: [ev.clientX, ev.clientY],
            offset: [pt[0] - obj.position.x, pt[1] - obj.position.z],
            lastPos: [obj.position.x, obj.position.z],
            moved: false,
          };
          return;
        }
      }
    }

    drag = {
      x: ev.clientX,
      y: ev.clientY,
      az: rig.goal.az,
      el: rig.goal.el,
      yaw: walk.goalYaw,
      pitch: walk.goalPitch,
      moved: false,
    };
  });

  canvas.addEventListener('pointermove', (ev) => {
    if (fingers.has(ev.pointerId)) {
      markTouch();
      fingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    }
    if (pinch) {
      if (fingers.size >= 2) {
        rig.zoom = clamp(pinch.zoom * pinch.spread / spread(), ZOOM_MIN, ZOOM_MAX);
        const mid = midpoint();
        const dx = mid.x - pinch.midX;
        const dy = mid.y - pinch.midY;
        const a = rad(rig.az);
        const scale = (rig.dist / Math.max(300, height)) * 0.85;
        const rx = Math.cos(a);
        const rz = -Math.sin(a);
        const fx = -Math.sin(a);
        const fz = -Math.cos(a);
        rig.panOffset.x = clamp(pinch.panStart.x - (dx * rx - dy * fx) * scale, -6, 6);
        rig.panOffset.z = clamp(pinch.panStart.z - (dx * rz - dy * fz) * scale, -6, 6);
        frameGoal();
        wake();
      }
      return;
    }
    if (dragItem) {
      const dx = ev.clientX - dragItem.startClient[0];
      const dy = ev.clientY - dragItem.startClient[1];
      if (!dragItem.moved && Math.hypot(dx, dy) > 4) {
        dragItem.moved = true;
        canvas.style.cursor = 'grabbing';
        clearOverlayGroup(hoverOverlay);
      }
      if (dragItem.moved && dragItem.kind === 'opening') {
        const pt = pickFloorPoint(ev, 0);
        if (pt) {
          const along = dragItem.axis === 'x' ? pt[0] : pt[1];
          const d = Math.round((along - dragItem.startAlong) / 0.05) * 0.05;
          if (d !== dragItem.d) {
            // The editor may clamp the slide to the wall's length and returns the delta it applied.
            const applied = onMove?.({ ...dragItem.target, delta: Math.round(d * 100) / 100, axis: dragItem.axis }, [0, 0], false);
            dragItem.d = typeof applied === 'number' ? applied : Math.round(d * 100) / 100;
            openingDragOffset = { index: dragItem.target.index, d: dragItem.d };
            if (!sameTarget(currentSelection.primary, dragItem.target)) {
              currentSelection = { primary: dragItem.target, extras: [] };
            }
            rebuildSelectionOverlay();
            wake(2);
          }
        }
        return;
      }
      if (dragItem.moved) {
        const pt = pickFloorPoint(ev, dragItem.yPlane);
        if (pt) {
          const nx = Math.round((pt[0] - dragItem.offset[0]) / 0.05) * 0.05;
          const nz = Math.round((pt[1] - dragItem.offset[1]) / 0.05) * 0.05;
          const rx = Math.round(nx * 100) / 100;
          const rz = Math.round(nz * 100) / 100;
          dragItem.obj.position.x = rx;
          dragItem.obj.position.z = rz;
          dragItem.lastPos = [rx, rz];
          shadowFrames = Math.max(shadowFrames, 2);
          rebuildSelectionOverlay();
          onMove?.(dragItem.target, [rx, rz], false);
          wake(2);
        }
      }
      return;
    }
    if (drag) {
      const dx = ev.clientX - drag.x;
      const dy = ev.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) > 5) { drag.moved = true; setHover(null); canvas.style.cursor = 'grabbing'; }
      if (drag.moved) {
        if (walkthrough) {
          walk.goalYaw = drag.yaw + dx * 0.0045;
          walk.goalPitch = clamp(drag.pitch + dy * 0.0035, -0.75, 0.65);
          wake();
        } else {
          rig.goal.az = isEditable
            ? drag.az - dx * 0.4
            : clamp(drag.az - dx * 0.35, baseAz - ORBIT_AZ, baseAz + ORBIT_AZ);
          rig.goal.el = clamp(drag.el + dy * 0.3, EL_MIN, EL_MAX);
          frameGoal();
          wake();
        }
      }
      return;
    }
    if (ev.pointerType !== 'touch' && performance.now() - lastWheelAt > 180) setHover(pick(ev));
  });

  const release = (ev) => {
    fingers.delete(ev.pointerId);
    if (ev.pointerType === 'touch') setHover(null);
    if (pinch) { if (!fingers.size) pinch = null; return; }
    if (dragItem) {
      const item = dragItem;
      dragItem = null;
      canvas.style.cursor = 'grab';
      if (item.kind === 'opening') {
        openingDragOffset = null;
        if (item.moved && item.d !== 0) {
          onMove?.({ ...item.target, delta: item.d, axis: item.axis }, [0, 0], true);
        } else {
          rebuildSelectionOverlay();
          onPick(item.target);
        }
        wake(3);
        return;
      }
      if (item.moved) {
        onMove?.(item.target, item.lastPos, true);
      } else {
        onPick(item.target);
      }
      wake(3);
      return;
    }
    if (!drag) return;
    const wasDrag = drag.moved;
    drag = null;
    canvas.style.cursor = 'grab';
    if (wasDrag) return;
    const t = pick(ev);
    if (!t) { onPick(null); return; }
    if (t.kind === 'door') {
      if (isSelectable || isEditable) {
        onPick({ kind: 'opening', index: t.openIdx, doorIndex: t.index });
        wake(2);
        return;
      }
      house.doors?.[t.index]?.toggle();
      shadowFrames = Math.max(shadowFrames, 3);
      wake(18);
      return;
    }
    if (!isEditable && !isSelectable && t.kind === 'furniture' && t.interactiveProp) {
      const toggled = furnitureGroup.userData.toggleProp?.(t.index);
      if (toggled) {
        shadowFrames = Math.max(shadowFrames, 3);
        wake(30);
      }
      return;
    }
    if (walkthrough && t.kind === 'room' && t.hitPoint) {
      // In walkthrough mode, clicking the floor glides you to that spot!
      walk.goalPos.x = clamp(t.hitPoint.x, minX + 0.35, maxX - 0.35);
      walk.goalPos.z = clamp(t.hitPoint.z, minZ + 0.35, maxZ - 0.35);
      wake(24);
      return;
    }
    if (t.kind === 'light') lights.get(t.id)?.bump();
    onPick(t);
    wake();
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', (ev) => {
    fingers.delete(ev.pointerId);
    if (!fingers.size) pinch = null;
    drag = null;
    if (dragItem?.kind === 'opening') { openingDragOffset = null; rebuildSelectionOverlay(); }
    dragItem = null;
  });
  canvas.addEventListener('pointerleave', () => { if (!drag && !dragItem) setHover(null); });
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    markTouch();
    lastWheelAt = performance.now();
    if (walkthrough) {
      const sinY = Math.sin(walk.yaw);
      const cosY = Math.cos(walk.yaw);
      const step = -ev.deltaY * 0.003;
      walk.goalPos.x = clamp(walk.goalPos.x - sinY * step, minX + 0.3, maxX - 0.3);
      walk.goalPos.z = clamp(walk.goalPos.z - cosY * step, minZ + 0.3, maxZ - 0.3);
      wake(10);
      return;
    }
    rig.zoom = clamp(rig.zoom * Math.exp(ev.deltaY * 0.0015), ZOOM_MIN, ZOOM_MAX);
    frameGoal();
    wake(6);
  }, { passive: false });
  canvas.style.cursor = 'grab';

  /* ---------- loop ---------- */

  let raf = 0;
  let last = 0;
  let awake = 0;       // frames still owed after the last change
  let running = false;
  let shadowFrames = 3;

  function wake(frames = 2) {
    awake = Math.max(awake, frames);
    if (running && !raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
  }

  function frame(now) {
    raf = 0;
    const isIdleEco = ecoMode && !drag && !dragItem && !pinch && (now - lastUserTouchAt > 10000);
    if (isIdleEco && now - last < 52) {
      if (running) raf = requestAnimationFrame(frame);
      return;
    }
    const dt = Math.min(0.06, (now - last) / 1000);
    last = now;
    let active = updateRig(dt);
    active = (house.updateDoors?.(dt) || false) || active;
    active = updateWeather(dt, now / 1000) || active;
    if (furnitureGroup.userData.interactiveProps?.size) {
      if (furnitureGroup.userData.updateProps?.(dt, now / 1000)) {
        active = true;
      }
    }
    for (const unit of lights.values()) active = unit.update(dt) || active;
    for (const unit of acs.values()) active = unit.update(dt) || active;
    if (cameraPins.size) {
      const tSec = now / 1000;
      for (const pin of cameraPins.values()) {
        if (pin.alertUntil > now) {
          const pulse = 0.5 + 0.5 * Math.sin(tSec * 8);
          pin.coneMat.color.setHex(0xef4444);
          pin.coneMat.opacity = 0.16 + 0.22 * pulse;
          pin.ledMat.color.setHex(pulse > 0.5 ? 0xef4444 : 0xfca5a5);
          active = true;
        } else if (pin.alertUntil !== 0) {
          pin.alertUntil = 0;
          pin.coneMat.color.setHex(0x38bdf8);
          pin.coneMat.opacity = 0.12;
          pin.ledMat.color.setHex(0x38bdf8);
          active = true;
        }
      }
    }
    if (shadowFrames > 0) { renderer.shadowMap.needsUpdate = true; shadowFrames--; active = true; }
    if (active || awake > 0) {
      composer.render(dt);
      awake = Math.max(0, awake - 1);
      const anchor = hovered ? screenAnchor(hovered) : null;
      if (hovered && anchor && active) onHover({ ...hovered, ...anchor });
    }
    if (running && (active || awake > 0)) raf = requestAnimationFrame(frame);
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    width = r.width;
    height = r.height;
    const pr = Math.min(window.devicePixelRatio || 1, dprCap);
    renderer.setPixelRatio(pr);
    renderer.setSize(width, height, false);
    composer.setPixelRatio(pr);
    composer.setSize(width, height);
    camera.aspect = width / height;
    if (walkthrough) {
      camera.clearViewOffset();
    } else {
      camera.setViewOffset(width, height, 0, -(topInset - bottomInset) / 2, width, height);
    }
    camera.updateProjectionMatrix();
    frameGoal();
    wake(3);
  }

  const world = {
    lights,
    acs,

    setEditable(on) { isEditable = Boolean(on); wake(2); },
    get editable() { return isEditable; },
    setSelection(primary, extras = []) {
      currentSelection = {
        primary: primary || null,
        extras: Array.isArray(extras) ? extras.filter(Boolean) : [],
      };
      rebuildSelectionOverlay();
      wake(3);
    },
    toggleDoorByOpening(openIdx) {
      const door = (house.doors || []).find((d) => d.openIdx === openIdx);
      if (!door) return false;
      door.toggle();
      shadowFrames = Math.max(shadowFrames, 3);
      wake(18);
      return true;
    },
    getCutawayMode() { return cutawayMode; },
    setCutawayMode(mode) {
      cutawayMode = ['auto', 'low', 'full'].includes(mode) ? mode : 'auto';
      try { localStorage.setItem('house-control:cutaway', cutawayMode); } catch { /* ignore */ }
      house.updateCutaway?.(liveCamDir, cutawayMode);
      rebuildSelectionOverlay();
      shadowFrames = Math.max(shadowFrames, 2);
      wake(3);
    },
    getLightingMode() { return lightingMode; },
    setLightingMode(mode) {
      lightingMode = ['night', 'day', 'auto'].includes(mode) ? mode : 'night';
      try { localStorage.setItem('house-control:lighting', lightingMode); } catch { /* ignore */ }
      applyLightingEnvironment();
      shadowFrames = Math.max(shadowFrames, 2);
      wake(3);
    },
    getWeatherMode() { return weatherMode; },
    setWeatherMode(mode) {
      weatherMode = ['clear', 'rain', 'snow', 'stars'].includes(mode) ? mode : 'clear';
      try { localStorage.setItem('house-control:weather', weatherMode); } catch { /* ignore */ }
      configureWeatherMaterial();
      wake(6);
    },
    getHeatmapMode() { return heatmapMode; },
    setHeatmapMode(mode) {
      heatmapMode = ['off', 'temp', 'watts'].includes(mode) ? mode : 'off';
      updateHeatmapVisuals();
      wake(4);
    },
    getAutoOrbit() { return autoOrbit; },
    setAutoOrbit(on) {
      autoOrbit = Boolean(on);
      wake(6);
    },
    getEcoMode() { return ecoMode; },
    setEcoMode(on) {
      ecoMode = Boolean(on);
      localStorage.setItem('house.ecoFps', ecoMode ? '1' : '0');
      markTouch();
      wake(4);
    },
    getDprCap() { return dprCap; },
    setDprCap(cap) {
      dprCap = clamp(Number(cap) || 1.35, 1, 2);
      localStorage.setItem('house.dprCap', String(dprCap));
      resize();
    },
    setWalkPadInput(forward = 0, rightDir = 0) {
      markTouch();
      walk.padF = clamp(forward, -1, 1);
      walk.padR = clamp(rightDir, -1, 1);
      if (walk.padF || walk.padR) wake(6);
    },
    pulseCameraAlert(cameraId) {
      const targets = cameraId ? [cameraPins.get(cameraId)].filter(Boolean) : [...cameraPins.values()];
      const until = performance.now() + 14000;
      for (const p of targets) p.alertUntil = until;
      if (targets.length) wake(12);
    },
    getWalkthrough() { return walkthrough; },
    setWalkthrough(on, roomId = null) {
      walkthrough = Boolean(on);
      camera.fov = walkthrough ? 58 : 24;
      if (walkthrough) {
        const rm = (roomId && config.rooms.find((r) => r.id === roomId))
          || (rig.focus?.kind === 'room' && config.rooms.find((r) => r.id === rig.focus.id))
          || config.rooms[0];
        if (rm) {
          walk.pos.set(rm.x + rm.w / 2, 1.58, rm.z + rm.d / 2);
          walk.goalPos.copy(walk.pos);
        }
        walk.yaw = WalkYawFromAz(rig.az);
        walk.goalYaw = walk.yaw;
        walk.pitch = -0.06;
        walk.goalPitch = -0.06;
      }
      resize();
      shadowFrames = Math.max(shadowFrames, 3);
      wake(10);
    },
    getCameraState() { return { az: rig.az, el: rig.el, zoom: rig.zoom, focus: rig.focus }; },
    setCameraState(s) {
      if (!s) return;
      if (s.az != null) rig.az = rig.goal.az = s.az;
      if (s.el != null) rig.el = rig.goal.el = s.el;
      if (s.zoom != null) rig.zoom = s.zoom;
      if (s.focus !== undefined) rig.focus = s.focus;
      frameGoal();
      updateRig(0, true);
      wake(3);
    },

    setInsets(top, bottom) { topInset = top; bottomInset = bottom; resize(); },
    resize,

    focus(next) {
      rig.focus = next;
      if (walkthrough && next?.kind === 'room') {
        const rm = config.rooms.find((r) => r.id === next.id);
        if (rm) {
          walk.goalPos.set(rm.x + rm.w / 2, 1.58, rm.z + rm.d / 2);
          wake(24);
        }
        return;
      }
      rig.zoom = 1;
      rig.panOffset.set(0, 0, 0);
      rig.goal.az = baseAz + (next?.kind === 'ac' ? (WALL_SIDE[acs.get(next.id).cfg.wall] ?? 0) : 0);
      rig.goal.el = next?.kind === 'ac' ? 30 : config.camera.elevation;
      frameGoal();
      wake();
    },

    // Camera sweep + staggered light-up, played whenever the panel appears.
    intro() {
      syncAll({ instant: true });
      for (const unit of lights.values()) { unit.level = 0; unit.write(); }
      for (const unit of acs.values()) unit.power = 0;
      syncAll({ stagger: true });
      frameGoal();
      rig.az = rig.goal.az - 16;
      rig.el = rig.goal.el + 9;
      rig.dist = rig.goal.dist * 1.28;
      rig.target.copy(rig.goal.target);
      wake(4);
    },

    setRunning(on) {
      running = on;
      if (on) wake(4);
      else if (raf) { cancelAnimationFrame(raf); raf = 0; }
    },

    dispose() {
      clearSelectionOverlay();
      hlFillMat.dispose();
      hlEdgeMat.dispose();
      hlXrayEdgeMat.dispose();
      hlWallFillMat.dispose();
      hlWallEdgeMat.dispose();
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      unsubscribe();
      running = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      composer.dispose();
      target.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },

    // Jump every running animation to its end state (used by tests and screenshots).
    settle(seconds = 6) {
      for (let t = 0; t < seconds; t += 0.05) {
        updateRig(0.05);
        house.updateDoors?.(0.05);
        for (const unit of lights.values()) unit.update(0.05);
        for (const unit of acs.values()) unit.update(0.05);
      }
      renderer.shadowMap.needsUpdate = true;
      composer.render(0);
    },
  };

  syncAll({ instant: true });
  resize();
  updateRig(0, true);
  return world;
}

function WalkYawFromAz(az) {
  return rad(az);
}

// Looking at an AC slightly from the side shows its airflow better.
const WALL_SIDE = { north: -14, west: 14, south: 0, east: 0 };
