// Turns the rooms + openings of a plan into floors, walls, hinged doors, and windows,
// with Sims-style dynamic camera-facing wall cutaway and custom room wall paint colors.
import * as THREE from 'three';
import { box, cyl, mat, at, floorMesh } from './kit.js';

const EXT_T = 0.2;   // exterior wall thickness
const INT_T = 0.1;   // interior wall thickness
const CURB = 0.14;   // height of the cut-away walls on the camera side
const EPS = 1e-4;

const key = (v) => Math.round(v * 1000);

// Splits every room edge into wall segments, classifying each as exterior / interior
// and attaching the opening (door, window, ...) and room paint colors that cover it.
function wallSegments(config) {
  const lines = new Map();
  const findOrMakeLine = (axis, c, a, b) => {
    const exactKey = `${axis}:${key(c)}`;
    let target = lines.get(exactKey);
    if (!target) {
      for (const candidate of lines.values()) {
        if (candidate.axis !== axis) continue;
        if (Math.abs(candidate.c - c) <= 0.06) {
          const overlaps = candidate.edges.some((e) => Math.max(e.a, a) <= Math.min(e.b, b) + 0.06);
          if (overlaps) {
            target = candidate;
            break;
          }
        }
      }
    }
    if (!target) {
      target = { axis, c, edges: [], openings: [] };
      lines.set(exactKey, target);
    }
    return target;
  };

  for (const r of config.rooms) {
    if (r.outdoor) continue;
    const fw = Boolean(r.fullWalls);
    findOrMakeLine('x', r.z, r.x, r.x + r.w).edges.push({ a: r.x, b: r.x + r.w, inside: 1, roomId: r.id, side: 'north', wallColor: r.wallColor || null, fullWalls: fw });
    findOrMakeLine('x', r.z + r.d, r.x, r.x + r.w).edges.push({ a: r.x, b: r.x + r.w, inside: -1, roomId: r.id, side: 'south', wallColor: r.wallColor || null, fullWalls: fw });
    findOrMakeLine('z', r.x, r.z, r.z + r.d).edges.push({ a: r.z, b: r.z + r.d, inside: 1, roomId: r.id, side: 'west', wallColor: r.wallColor || null, fullWalls: fw });
    findOrMakeLine('z', r.x + r.w, r.z, r.z + r.d).edges.push({ a: r.z, b: r.z + r.d, inside: -1, roomId: r.id, side: 'east', wallColor: r.wallColor || null, fullWalls: fw });
  }
  config.openings.forEach((o, openIdx) => {
    const alongX = o.from[1] === o.to[1];
    const axis = alongX ? 'x' : 'z';
    const coord = alongX ? o.from[1] : o.from[0];
    const p = alongX ? [o.from[0], o.to[0]] : [o.from[1], o.to[1]];
    const oa = Math.min(...p);
    const ob = Math.max(...p);
    const k = `${axis}:${key(coord)}`;
    let l = lines.get(k);
    if (!l) {
      let bestDist = 0.081;
      for (const candidate of lines.values()) {
        if (candidate.axis !== axis) continue;
        const dist = Math.abs(candidate.c - coord);
        if (dist < bestDist && candidate.edges.some((e) => Math.max(e.a, oa) < Math.min(e.b, ob))) {
          bestDist = dist;
          l = candidate;
        }
      }
    }
    if (!l) return; // opening that is not on any wall: ignore
    l.openings.push({ ...o, openIdx, a: oa, b: ob });
  });

  const segments = [];
  for (const l of lines.values()) {
    const pts = [...new Set([...l.edges, ...l.openings].flatMap((e) => [key(e.a), key(e.b)]))]
      .sort((p, q) => p - q).map((p) => p / 1000);
    const run = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const mid = (pts[i] + pts[i + 1]) / 2;
      const covering = l.edges.filter((e) => e.a < mid && mid < e.b);
      if (!covering.length) continue;
      const colorPos = covering.find((e) => e.inside === 1)?.wallColor || null;
      const colorNeg = covering.find((e) => e.inside === -1)?.wallColor || null;
      const seg = {
        axis: l.axis, c: l.c, a: pts[i], b: pts[i + 1],
        kind: covering.length > 1 ? 'interior' : 'exterior',
        inside: covering[0].inside,
        roomIds: [...new Set(covering.map((e) => e.roomId))],
        sides: covering.map((e) => e.side),
        colorPos,
        colorNeg,
        fullWalls: covering.some((e) => e.fullWalls),
        opening: l.openings.find((o) => o.a < mid && mid < o.b) || null,
      };
      const prev = run[run.length - 1];
      if (prev && Math.abs(prev.b - seg.a) < EPS && prev.kind === seg.kind
        && prev.inside === seg.inside && prev.opening === seg.opening
        && prev.roomIds[0] === seg.roomIds[0] && prev.sides[0] === seg.sides[0]
        && prev.colorPos === seg.colorPos && prev.colorNeg === seg.colorNeg
        && prev.fullWalls === seg.fullWalls) prev.b = seg.b;
      else run.push(seg);
    }
    // Free ends get a small extension so corners close up.
    run.forEach((s, i) => {
      s.freeA = !(run[i - 1] && Math.abs(run[i - 1].b - s.a) < EPS);
      s.freeB = !(run[i + 1] && Math.abs(run[i + 1].a - s.b) < EPS);
    });
    segments.push(...run);
  }
  segments.forEach((s, idx) => { s.wallIndex = idx; });
  return segments;
}

export function buildHouse(config, camDir) {
  const group = new THREE.Group();
  const floors = [];
  const doors = [];
  const doorHits = [];
  const wallHits = [];
  const openingHits = [];
  const wallSegmentMap = new Map();
  const openingEntries = new Map();
  const wallEntries = [];
  const H = config.wallHeight;
  const Hi = Math.min(config.interiorWallHeight, H);
  const { minX, minZ, maxX, maxZ } = config.bounds;

  // Plinth the model stands on.
  const plinth = box(maxX - minX + 0.7, 0.3, maxZ - minZ + 0.7, mat('#141927', { rough: 0.9 }), { r: 0.12 });
  at(plinth, (minX + maxX) / 2, -0.305, (minZ + maxZ) / 2);
  plinth.receiveShadow = true;
  group.add(plinth);

  for (const room of config.rooms) {
    const floor = floorMesh(room, room.floor);
    floor.userData = { kind: 'room', id: room.id };
    floors.push(floor);
    group.add(floor);
  }

  const wallBody = mat('#e7e3db', { rough: 0.95 });
  const wallCap = mat('#262b3a', { rough: 0.8 });
  const defaultWallMats = [wallBody, wallBody, wallCap, wallBody, wallBody, wallBody];
  const blocker = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
  const glass = new THREE.MeshStandardMaterial({
    color: '#9cc0ff', roughness: 0.08, transparent: true, opacity: 0.22,
    emissive: '#3d5fae', emissiveIntensity: 0.5,
  });
  const frame = mat('#2c3142', { rough: 0.6 });
  const doorWood = mat('#6b4f3a', { rough: 0.68 });
  const doorHandleMat = mat('#d4af37', { rough: 0.3, metal: 0.8 });

  // Build 6-face materials array taking custom room paint colors into account.
  // BoxGeometry face order: 0:+x, 1:-x, 2:+y, 3:-y, 4:+z, 5:-z
  function wallMatsForSegment(s) {
    if (!s.colorPos && !s.colorNeg) return defaultWallMats;
    const mPos = s.colorPos ? mat(s.colorPos, { rough: 0.9 }) : wallBody;
    const mNeg = s.colorNeg ? mat(s.colorNeg, { rough: 0.9 }) : wallBody;
    if (s.axis === 'x') {
      // Wall runs along X, normal is Z (+z is face 4, -z is face 5)
      return [wallBody, wallBody, wallCap, wallBody, mPos, mNeg];
    }
    // Wall runs along Z, normal is X (+x is face 0, -x is face 1)
    return [mPos, mNeg, wallCap, wallBody, wallBody, wallBody];
  }

  // A wall piece running from a..b along its axis, between heights y0..y1.
  const pieceTo = (parent, s, a, b, y0, y1, t, materials = defaultWallMats) => {
    const len = b - a;
    const geo = s.axis === 'x' ? new THREE.BoxGeometry(len, y1 - y0, t) : new THREE.BoxGeometry(t, y1 - y0, len);
    const m = new THREE.Mesh(geo, materials);
    const mid = (a + b) / 2;
    m.position.set(s.axis === 'x' ? mid : s.c, (y0 + y1) / 2, s.axis === 'x' ? s.c : mid);
    m.castShadow = m.receiveShadow = true;
    parent.add(m);
    return m;
  };

  for (const s of wallSegments(config)) {
    const exterior = s.kind === 'exterior';
    const t = exterior ? EXT_T : INT_T;
    const nx = s.axis === 'z' ? -s.inside : 0;
    const nz = s.axis === 'x' ? -s.inside : 0;
    const a = s.a - (s.freeA ? EXT_T / 2 : 0);
    const b = s.b + (s.freeB ? EXT_T / 2 : 0);
    const type = s.opening?.type;
    const segMats = wallMatsForSegment(s);

    if (type === 'open') {
      const openH = Math.min(2.1, (exterior || s.fullWalls) ? H : Hi);
      const len = Math.max(0.3, b - a);
      const hitGeo = s.axis === 'x'
        ? new THREE.BoxGeometry(len, openH, Math.max(0.28, t + 0.1))
        : new THREE.BoxGeometry(Math.max(0.28, t + 0.1), openH, len);
      const hit = new THREE.Mesh(hitGeo, blocker);
      const mid = (a + b) / 2;
      hit.position.set(s.axis === 'x' ? mid : s.c, openH / 2, s.axis === 'x' ? s.c : mid);
      hit.visible = false;
      hit.userData = { kind: 'opening', index: s.opening.openIdx };
      group.add(hit);
      openingHits.push(hit);
      openingEntries.set(s.opening.openIdx, { axis: s.axis, c: s.c, a, b, y0: 0, y1: openH, t, type: 'open', exterior });
      continue;
    }
    if (type === 'door' || type === 'garageDoor') {
      // Curb version (used when exterior wall is cut away)
      const curbGroup = new THREE.Group();
      pieceTo(curbGroup, s, a, b, 0, CURB, t, segMats);
      group.add(curbGroup);

      // Full version (used when wall is standing): header wall above door + trim + hinged or roll-up leaf
      const fullGroup = new THREE.Group();
      const height = (exterior || s.fullWalls) ? H : Hi;
      const doorLen = Math.max(0.4, b - a);
      const defaultHead = type === 'garageDoor' ? 2.2 : 2.05;
      const doorH = Math.min(s.opening?.head || defaultHead, height > CURB + 0.3 ? height - 0.12 : height);

      if (doorH < height - 0.02) {
        pieceTo(fullGroup, s, a, b, doorH, height, t, segMats);
      }
      if (!exterior && !s.fullWalls && Hi < H) {
        const blk = pieceTo(fullGroup, s, a, b, Hi, H, 0.04, blocker);
        blk.receiveShadow = false;
      }

      // Clean thin perimeter door jambs & header trim
      const fw = 0.045;
      const ft = t + 0.015;
      pieceTo(fullGroup, s, a, Math.min(b, a + fw), 0, doorH, ft, frame);
      pieceTo(fullGroup, s, Math.max(a, b - fw), b, 0, doorH, ft, frame);
      pieceTo(fullGroup, s, a, b, Math.max(0, doorH - fw), doorH, ft, frame);

      if (type === 'garageDoor') {
        const doorLeaf = new THREE.Group();
        doorLeaf.position.set(s.axis === 'x' ? (a + b) / 2 : s.c, 0, s.axis === 'x' ? s.c : (a + b) / 2);
        const garageWhite = mat('#e5e7eb', { rough: 0.55, metal: 0.15 });
        const seamMat = mat('#9ca3af', { rough: 0.7 });
        const panelCount = 4;
        const innerLen = Math.max(0.4, doorLen - fw * 2);
        const panelH = doorH / panelCount;
        for (let pi = 0; pi < panelCount; pi++) {
          const py = pi * panelH + 0.01;
          const ph = panelH - 0.02;
          const panel = s.axis === 'x'
            ? at(box(innerLen, ph, 0.055, garageWhite, { r: 0.008 }), 0, py, 0)
            : at(box(0.055, ph, innerLen, garageWhite, { r: 0.008 }), 0, py, 0);
          panel.castShadow = panel.receiveShadow = true;
          doorLeaf.add(panel);

          if (pi > 0) {
            const seam = s.axis === 'x'
              ? at(box(innerLen, 0.014, 0.062, seamMat, { r: 0 }), 0, pi * panelH - 0.007, 0)
              : at(box(0.062, 0.014, innerLen, seamMat, { r: 0 }), 0, pi * panelH - 0.007, 0);
            doorLeaf.add(seam);
          }

          // Top panel frosted glass transom windows
          if (pi === panelCount - 1 && innerLen >= 1.6) {
            const winCount = Math.min(6, Math.max(4, Math.floor(innerLen / 0.7)));
            const winW = (innerLen * 0.72) / winCount;
            const winH = ph * 0.48;
            for (let wi = 0; wi < winCount; wi++) {
              const off = -innerLen / 2 + (innerLen / winCount) * (wi + 0.5);
              const winPane = s.axis === 'x'
                ? at(box(winW, winH, 0.064, glass, { r: 0.005 }), off, py + ph * 0.26, 0)
                : at(box(0.064, winH, winW, glass, { r: 0.005 }), 0, py + ph * 0.26, off);
              winPane.castShadow = false;
              doorLeaf.add(winPane);
            }
          }
        }

        const hit = new THREE.Mesh(
          s.axis === 'x' ? new THREE.BoxGeometry(doorLen, Math.max(1.4, doorH), 0.34) : new THREE.BoxGeometry(0.34, Math.max(1.4, doorH), doorLen),
          new THREE.MeshBasicMaterial()
        );
        hit.position.set(0, doorH / 2, 0);
        hit.visible = false;
        const doorIndex = doors.length;
        hit.userData = { kind: 'door', index: doorIndex, openIdx: s.opening.openIdx };
        doorLeaf.add(hit);
        fullGroup.add(doorLeaf);
        group.add(fullGroup);

        const maxLift = Math.max(0.8, doorH - 0.18);
        doors.push({
          index: doorIndex,
          openIdx: s.opening.openIdx,
          mode: 'rollup',
          doorLeaf,
          open: false,
          lift: 0,
          goalLift: 0,
          maxLift,
          toggle() {
            this.open = !this.open;
            this.goalLift = this.open ? this.maxLift : 0;
          },
        });
        doorHits.push(hit);
        openingEntries.set(s.opening.openIdx, { axis: s.axis, c: s.c, a, b, y0: 0, y1: doorH, t: ft, type, doorIndex, fullGroup, curbGroup, exterior });
        wallEntries.push({ exterior, nx, nz, curbGroup, fullGroup });
        continue;
      }

      // Interactive 3D hinged door leaf inside the doorway
      const hinge = new THREE.Group();
      hinge.position.set(s.axis === 'x' ? a : s.c, 0, s.axis === 'x' ? s.c : a);
      const leaf = s.axis === 'x'
        ? at(box(doorLen, doorH, 0.045, doorWood, { r: 0.008 }), doorLen / 2, 0.01, 0)
        : at(box(0.045, doorH, doorLen, doorWood, { r: 0.008 }), 0, 0.01, doorLen / 2);
      leaf.castShadow = true;
      hinge.add(leaf);

      // Brass handles on both sides of the door leaf
      const handleOffset = doorLen * 0.84;
      const knob = s.axis === 'x'
        ? at(cyl(0.018, 0.018, 0.09, doorHandleMat, 12), handleOffset, 0.96, 0)
        : at(cyl(0.018, 0.018, 0.09, doorHandleMat, 12), 0, 0.96, handleOffset);
      if (s.axis === 'x') knob.rotation.x = Math.PI / 2;
      else knob.rotation.z = Math.PI / 2;
      hinge.add(knob);

      const hit = new THREE.Mesh(
        s.axis === 'x' ? new THREE.BoxGeometry(doorLen, Math.max(1.4, doorH), 0.28) : new THREE.BoxGeometry(0.28, Math.max(1.4, doorH), doorLen),
        new THREE.MeshBasicMaterial()
      );
      hit.position.set(s.axis === 'x' ? doorLen / 2 : 0, doorH / 2, s.axis === 'x' ? 0 : doorLen / 2);
      hit.visible = false;
      const doorIndex = doors.length;
      hit.userData = { kind: 'door', index: doorIndex, openIdx: s.opening.openIdx };
      hinge.add(hit);
      fullGroup.add(hinge);
      group.add(fullGroup);

      const doorState = {
        index: doorIndex,
        openIdx: s.opening.openIdx,
        mode: 'hinge',
        hinge,
        open: false,
        angle: 0,
        goalAngle: 0,
        swingSign: s.inside || 1,
        toggle() {
          this.open = !this.open;
          this.goalAngle = this.open ? this.swingSign * (Math.PI * 0.45) : 0;
        },
      };
      doors.push(doorState);
      doorHits.push(hit);
      openingEntries.set(s.opening.openIdx, { axis: s.axis, c: s.c, a, b, y0: 0, y1: doorH, t: ft, type, doorIndex, fullGroup, curbGroup, exterior });
      wallEntries.push({ exterior, nx, nz, curbGroup, fullGroup });
      continue;
    }
    if (type === 'window' && !exterior) continue;

    // Curb version (used when wall is cut away)
    const curbGroup = new THREE.Group();
    const curbMesh = pieceTo(curbGroup, s, a, b, 0, CURB, t, segMats);
    group.add(curbGroup);

    // Full version (used when wall is standing)
    const fullGroup = new THREE.Group();
    const height = (exterior || s.fullWalls) ? H : Hi;
    if (type === 'window' && exterior) {
      const { sill, head } = s.opening;
      pieceTo(fullGroup, s, a, b, 0, sill, t, segMats);
      pieceTo(fullGroup, s, a, b, Math.min(head, H), H, t, segMats);
      const pane = pieceTo(fullGroup, s, a, b, sill, head, 0.03, glass);
      pane.castShadow = false;
      const fw = 0.05;
      const bars = [[a, a + fw, sill, head], [b - fw, b, sill, head], [a, b, sill, sill + fw], [a, b, head - fw, head]];
      if (b - a > 1.2) bars.push([(a + b) / 2 - fw / 2, (a + b) / 2 + fw / 2, sill, head]);
      for (const [fa, fb, y0, y1] of bars) pieceTo(fullGroup, s, fa, fb, y0, y1, 0.07, frame);

      const winLen = Math.max(0.3, b - a);
      const winHitGeo = s.axis === 'x'
        ? new THREE.BoxGeometry(winLen, Math.max(0.4, head - sill), Math.max(0.24, t + 0.08))
        : new THREE.BoxGeometry(Math.max(0.24, t + 0.08), Math.max(0.4, head - sill), winLen);
      const winHit = new THREE.Mesh(winHitGeo, blocker);
      const mid = (a + b) / 2;
      winHit.position.set(s.axis === 'x' ? mid : s.c, (sill + head) / 2, s.axis === 'x' ? s.c : mid);
      winHit.visible = false;
      winHit.userData = { kind: 'opening', index: s.opening.openIdx };
      fullGroup.add(winHit);
      openingHits.push(winHit);
      openingEntries.set(s.opening.openIdx, { axis: s.axis, c: s.c, a, b, y0: sill, y1: head, t: t + 0.04, type: 'window', fullGroup, curbGroup, exterior });
    } else {
      const wallMesh = pieceTo(fullGroup, s, a, b, 0, height, t, segMats);
      const wallMeta = { kind: 'wall', wallIndex: s.wallIndex, roomId: s.roomIds[0], roomIds: s.roomIds, side: s.sides[0] };
      wallMesh.userData = wallMeta;
      curbMesh.userData = wallMeta;
      // Add slightly thicker invisible click volumes so thin interior & curb walls are easy to tap in 3D
      const wallHitStand = pieceTo(fullGroup, s, a, b, 0, height, Math.max(0.24, t + 0.08), blocker);
      wallHitStand.visible = false;
      wallHitStand.castShadow = wallHitStand.receiveShadow = false;
      wallHitStand.userData = wallMeta;
      const wallHitCurb = pieceTo(curbGroup, s, a, b, 0, CURB + 0.12, Math.max(0.26, t + 0.1), blocker);
      wallHitCurb.visible = false;
      wallHitCurb.castShadow = wallHitCurb.receiveShadow = false;
      wallHitCurb.userData = wallMeta;
      wallHits.push(wallMesh, curbMesh, wallHitStand, wallHitCurb);
      wallSegmentMap.set(s.wallIndex, { axis: s.axis, c: s.c, a, b, y0: 0, y1: height, t, exterior, roomId: s.roomIds[0], roomIds: s.roomIds, side: s.sides[0], fullGroup, curbGroup });
      if (!exterior && !s.fullWalls && Hi < H) {
        const blk = pieceTo(fullGroup, s, a, b, Hi, H, 0.04, blocker);
        blk.receiveShadow = false;
      }
    }
    group.add(fullGroup);

    wallEntries.push({ exterior, nx, nz, curbGroup, fullGroup });
  }

  function updateCutaway(curCamDir = camDir, mode = 'auto') {
    let changed = false;
    for (const w of wallEntries) {
      let cut = false;
      if (mode === 'low') {
        cut = true;
      } else if (mode === 'full') {
        cut = false;
      } else {
        // 'auto' (Sims-style): cut away exterior walls facing the current camera direction
        cut = w.exterior && (w.nx * curCamDir.x + w.nz * curCamDir.z > 0.15);
      }
      if (w.curbGroup.visible !== cut || w.fullGroup.visible !== !cut) {
        w.curbGroup.visible = cut;
        w.fullGroup.visible = !cut;
        changed = true;
      }
    }
    return changed;
  }

  function updateDoors(dt) {
    let moving = false;
    for (const d of doors) {
      if (d.mode === 'rollup') {
        const diff = d.goalLift - d.lift;
        if (Math.abs(diff) > 0.004) {
          d.lift += diff * (1 - Math.exp(-dt * 6.5));
          moving = true;
        } else if (d.lift !== d.goalLift) {
          d.lift = d.goalLift;
          moving = true;
        }
        d.doorLeaf.position.y = d.lift;
        d.doorLeaf.scale.y = Math.max(0.08, 1 - (d.lift / d.maxLift) * 0.92);
        continue;
      }
      const diff = d.goalAngle - d.angle;
      if (Math.abs(diff) > 0.003) {
        d.angle += diff * (1 - Math.exp(-dt * 8));
        d.hinge.rotation.y = d.angle;
        moving = true;
      } else if (d.angle !== d.goalAngle) {
        d.angle = d.goalAngle;
        d.hinge.rotation.y = d.angle;
        moving = true;
      }
    }
    return moving;
  }

  updateCutaway(camDir, 'auto');

  return { group, floors, doors, doorHits, wallHits, openingHits, wallSegmentMap, openingEntries, updateCutaway, updateDoors };
}
