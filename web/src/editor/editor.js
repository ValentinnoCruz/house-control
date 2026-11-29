// Home editor (separate window): a top-down plan you can drag things around on,
// an inspector for the selected item, a live 3D preview and the links to real devices.
import './editor.css';
import { normalize, loadRawConfig, LIGHT_KINDS, FLOOR_KINDS, isLinked, isWithinSeasonalWindow } from '../config.js';
import { createWorld } from '../three/world.js';
import { FURNITURE_TYPES, footprint } from '../three/furniture.js';
import { h, clamp } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { isNative, isWebBackend, call } from '../bridge.js';
import { createConnections } from './connections.js';
import { dashboardButton } from '../hub.js';

const SVG = 'http://www.w3.org/2000/svg';
const sv = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  el.append(...kids.filter((k) => k != null));
  return el;
};

const KEYS = { room: 'rooms', light: 'lights', ac: 'acs', camera: 'cameras', furniture: 'furniture', opening: 'openings', scene: 'scenes' };
const TITLES = { room: 'Rooms', light: 'Lights', ac: 'Air conditioners', camera: 'Security cameras', furniture: 'Furniture', opening: 'Doors & windows', scene: 'Scenes' };
const FLOOR_FILL = {
  oak: '#4a3d2e', walnut: '#3c2f28', tile: '#39424b', stone: '#30353c', rug: '#3d4b66',
  patio: '#4b525c', deck: '#5a402b', grass: '#2d4a2c',
};
const WALLS = ['north', 'east', 'south', 'west'];
const SCENE_ICONS = ['sun', 'sofa', 'film', 'moon', 'door', 'table', 'bed', 'tv', 'sparkles'];
const REGIONS = [
  ['eu', 'Central Europe'], ['eu-w', 'Western Europe'], ['us', 'Western America'], ['us-e', 'Eastern America'],
  ['cn', 'China'], ['in', 'India'], ['sg', 'Singapore'],
];

const FURNITURE_LABELS = {
  rug: 'Rug / Carpet',
  sofa: 'Sofa (3-seat)',
  loveseat: 'Loveseat (both arms)',
  loveseatLeft: 'Loveseat (left arm — sectional)',
  loveseatRight: 'Loveseat (right arm — sectional)',
  chaise: 'Chaise lounge (both arms)',
  chaiseLeft: 'Chaise lounge (left arm — sectional)',
  chaiseRight: 'Chaise lounge (right arm — sectional)',
  armchair: 'Armchair',
  coffeeTable: 'Coffee table',
  tv: 'TV & media console',
  sideboard: 'Sideboard cabinet',
  diningSet: 'Rectangular dining table & chairs',
  roundDiningSet: 'Circular dining table & 4 chairs',
  coffeeBar: 'Coffee bar / buffet hutch',
  pantry: 'Tall kitchen pantry',
  island: 'Kitchen island & stools',
  kitchen: 'Kitchen counter & cabinets',
  fridge: 'Refrigerator',
  bed: 'Bed',
  nightstand: 'Nightstand',
  dresser: 'Dresser',
  plant: 'Potted plant',
  vanity: 'Bathroom vanity & mirror',
  bathtub: 'Bathtub',
  tubShower: 'Standing tub shower (glass shield)',
  toilet: 'Toilet',
  desk: 'Office desk & chair',
  wardrobe: 'Wardrobe closet',
  bookshelf: 'Bookshelf',
  chimney: 'Chimney / fireplace',
  washer: 'Washer / dryer',
  slidingGlassDoor: 'Sliding glass door',
  car: 'Car / SUV (Garage)',
  workbench: 'Garage tool workbench',
  christmasTree: 'Christmas tree (interactive)',
  gamingDesk: 'Dual-monitor gaming desk',
  curtains: 'Window curtains / drapes',
  wallArt: 'Framed wall art',
};

const round = (v, step = 0.05) => Math.round(v / step) * step;
const fix = (v) => Math.round(v * 1000) / 1000;
const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'item';

const FURNITURE_SWATCHES = [
  ['#6a584e', 'Warm Taupe'],
  ['#a89882', 'Oatmeal Linen'],
  ['#2e3540', 'Charcoal Slate'],
  ['#8a5a36', 'Warm Oak'],
  ['#4a3220', 'Dark Walnut'],
  ['#d8d2c7', 'Cream Boucle'],
  ['#3b5249', 'Forest Sage'],
  ['#2c4866', 'Navy Velvet'],
  ['#8c3f32', 'Terracotta'],
];

function fmtFeetInches(m) {
  const totalIn = Math.round(Math.abs(m) * 39.3700787);
  const ft = Math.floor(totalIn / 12);
  const inch = totalIn % 12;
  return `${ft}'${inch}"`;
}

function fmtDual(m) {
  return `${fix(m)}m (${fmtFeetInches(m)})`;
}

// Anchor the top-left corner (-w/2, -d/2 in local space) in world coordinates so
// changing width or length (depth) only moves one side instead of expanding from center.
function topLeftAnchor(item) {
  const [w, d] = footprint(item);
  const rad = -(item.rot || 0) * Math.PI / 180;
  return [
    item.pos[0] + (-w / 2) * Math.cos(rad) - (-d / 2) * Math.sin(rad),
    item.pos[1] + (-w / 2) * Math.sin(rad) + (-d / 2) * Math.cos(rad),
  ];
}

function setFurnitureFootprint(item, newW, newD) {
  const minD = ['slidingGlassDoor', 'curtains', 'wallArt'].includes(item.type) ? 0.06 : 0.25;
  const w = fix(clamp(newW, 0.25, 10));
  const d = fix(clamp(newD, minD, 10));
  if (item.type === 'rug') {
    item.size = [w, d];
    item.width = w;
    item.depth = d;
  } else if (item.type === 'bed') {
    item.width = fix(Math.max(0.25, w - 0.1));
    item.depth = d;
  } else if (item.type === 'roundDiningSet') {
    item.width = fix(Math.max(0.25, w - 0.55));
    item.depth = d;
  } else {
    item.width = w;
    item.depth = d;
  }
}

function resizeFurnitureOneSide(item, nextW, nextD, fixedAnchor = null) {
  const minD = ['slidingGlassDoor', 'curtains', 'wallArt'].includes(item.type) ? 0.06 : 0.25;
  const w = fix(clamp(nextW, 0.25, 10));
  const d = fix(clamp(nextD, minD, 10));
  const [ax, az] = fixedAnchor || topLeftAnchor(item);
  const rad = -(item.rot || 0) * Math.PI / 180;
  item.pos = [
    fix(ax + (w / 2) * Math.cos(rad) - (d / 2) * Math.sin(rad)),
    fix(az + (w / 2) * Math.sin(rad) + (d / 2) * Math.cos(rad)),
  ];
  setFurnitureFootprint(item, w, d);
}

export async function bootEditor(root) {
  let doc = structuredClone(await loadRawConfig());
  for (const key of Object.values(KEYS)) doc[key] ||= [];

  // HOUSE_OPEN_EDITOR=connections|smartlife|homeassistant|hue|homekit opens a connection screen.
  const startAt = window.__HOUSE_BOOT__?.section || new URLSearchParams(location.search).get('section') || '';
  let sel = startAt === 'connections' ? { kind: 'connections' }
    : startAt.startsWith('service:') ? { kind: 'service', service: startAt.slice(8) }
      : startAt === 'tuya' ? { kind: 'service', service: 'smartlife' } : { kind: 'home' };
  let dirty = false;
  let world = null;
  let previewLights = true;
  let previewSize = 'normal'; // 'normal' | 'large' | 'full'
  let edit3D = false;
  let cutaway3D = 'auto';
  let groupMove = true;
  let clipboard = null;
  let zoom2D = 1;
  let pan2D = [0, 0];
  let spaceDown = false;
  const multiSel = new Set(); // indices of multi-selected furniture items
  let marquee = null; // { x1, z1, x2, z2 }
  let activeGuides = []; // [{ x1, z1, x2, z2 }]
  let activeRulers = []; // [{ x1, z1, x2, z2, label }]
  let measureMode = false;
  let boxSelectMode = false;
  let measureLine = null; // { x1, z1, x2, z2 }
  const backupsState = { list: null, busy: false, error: null };

  const collapsedGroups = new Set();
  const collapsedFurnGroups = new Set();
  const collapsedRoomFolders = new Set();
  let sidebarMode = localStorage.getItem('house.editor.sidebarMode') === 'type' ? 'type' : 'room';
  const undo = [];
  const redo = [];
  const tuya = {
    info: window.__HOUSE_BOOT__?.tuya || { configured: false, accessId: '', region: 'eu' },
    account: window.__HOUSE_BOOT__?.smartLife || { connected: false, userCode: '', account: '' },
    devices: null, busy: false, error: null, qr: null,
    get linked() { return this.account.connected || this.info.configured; },
  };
  const links = createConnections({
    rerender: () => {
      renderSidebar();
      if (['connections', 'service', 'light', 'ac'].includes(sel.kind)) renderInspector();
    },
    toast,
    usedBy: () => links.usedMap(doc),
    onOpen: (service) => select(service ? { kind: 'service', service } : { kind: 'connections' }),
  });
  const smartLifeChanged = () => links.refreshInfo().then(() => links.load({ quiet: true }));

  /* ---------- layout ---------- */

  const nameInput = h('input.title-input', { value: doc.name || 'Home', spellcheck: 'false', 'aria-label': 'Home name' });
  nameInput.addEventListener('input', () => { snapshot('name'); doc.name = nameInput.value; touch({ inspector: sel.kind === 'home' }); });
  const status = h('div.status');
  const saveBtn = h('button.btn.primary', { onclick: save }, icon('check', 15, 2.4), 'Save & apply');
  const toastEl = h('div.toast');

  // Sidebar: a sticky search box above the list. The box stays mounted so typing never loses focus.
  let sidebarQuery = '';
  const sidebarList = h('div.side-list');
  const sidebarSearch = h('input.side-search-input', {
    type: 'search',
    placeholder: 'Search furniture, doors, lights…  ( / )',
    'aria-label': 'Search the floor plan',
    spellcheck: 'false',
  });
  sidebarSearch.addEventListener('input', () => { sidebarQuery = sidebarSearch.value.trim().toLowerCase(); renderSidebar(); });
  sidebarSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { sidebarSearch.value = ''; sidebarQuery = ''; renderSidebar(); sidebarSearch.blur(); }
    if (e.key === 'Enter') sidebarList.querySelector('.row[role="button"]')?.click();
  });
  const sidebar = h('aside.side', h('div.side-search', icon('search', 13), sidebarSearch), sidebarList);
  const plan = sv('svg', { class: 'plan', tabindex: 0 });
  const inspector = h('div.inspector');
  const previewHost = h('div.preview');
  const previewEditBar = h('div.preview-edit-bar');

  const zoomLabel = h('button.zoom-btn.zoom-readout', {
    title: 'Reset 2D zoom & pan',
    onclick: () => { zoom2D = 1; pan2D = [0, 0]; updateZoomUI(); renderPlan(); },
  }, '100%');

  function stepZoom2D(factor) {
    zoom2D = clamp(Math.round(zoom2D * factor * 100) / 100, 0.5, 6);
    if (Math.abs(zoom2D - 1) < 0.04) zoom2D = 1;
    updateZoomUI();
    renderPlan();
  }

  function updateZoomUI() {
    zoomLabel.textContent = `${Math.round(zoom2D * 100)}%`;
  }

  const measureBtn = h('button.zoom-btn', {
    title: 'Interactive Tape Measure tool — tap & drag on the 2D plan to measure any distance',
    onclick: () => {
      measureMode = !measureMode;
      if (measureMode) { boxSelectMode = false; boxSelectBtn.classList.remove('active'); }
      if (!measureMode) measureLine = null;
      measureBtn.classList.toggle('active', measureMode);
      renderPlan();
      toast(measureMode ? 'Tape Measure ON — drag on the 2D plan to measure' : 'Tape Measure OFF');
    },
  }, icon('ruler', 13), 'Measure');

  const boxSelectBtn = h('button.zoom-btn', {
    title: 'Touch Box Multi-Select — drag a box on empty space to select multiple furniture items without Shift key',
    onclick: () => {
      boxSelectMode = !boxSelectMode;
      if (boxSelectMode) { measureMode = false; measureLine = null; measureBtn.classList.remove('active'); }
      boxSelectBtn.classList.toggle('active', boxSelectMode);
      renderPlan();
      toast(boxSelectMode ? 'Touch Box-Select ON — drag across furniture items to multi-select' : 'Touch Box-Select OFF');
    },
  }, icon('layers', 13), 'Box Select');

  const zoomBar = h('div.zoom-bar',
    h('button.zoom-btn', { title: 'Zoom out 2D plan (−)', onclick: () => stepZoom2D(1 / 1.25) }, icon('zoomOut', 14)),
    zoomLabel,
    h('button.zoom-btn', { title: 'Zoom in 2D plan (+)', onclick: () => stepZoom2D(1.25) }, icon('zoomIn', 14)),
    h('button.zoom-btn', {
      title: 'Reset 2D view',
      onclick: () => { zoom2D = 1; pan2D = [0, 0]; measureLine = null; updateZoomUI(); renderPlan(); },
    }, 'Reset'),
    measureBtn,
    boxSelectBtn);

  const previewToggle = h('button.chip', {
    title: 'Toggle preview lights',
    onclick: () => { previewLights = !previewLights; schedulePreview(0); },
  });

  const edit3DBtn = h('button.chip', {
    title: 'Allow clicking & dragging furniture/lights directly in the 3D view',
    onclick: () => {
      edit3D = !edit3D;
      world?.setEditable(edit3D);
      updatePreviewControls();
      toast(edit3D ? '3D Edit Mode ON — click & drag furniture or lights in 3D' : '3D Edit Mode OFF — drag orbits camera');
    },
  });

  const size3DBtn = h('button.chip', {
    title: 'Cycle 3D view size (Normal Split → Large → Full 3D Workspace)',
    onclick: () => {
      previewSize = previewSize === 'normal' ? 'large' : previewSize === 'large' ? 'full' : 'normal';
      updatePreviewControls();
      setTimeout(() => world?.resize(), 40);
    },
  });

  const full3DBtn = h('button.chip', {
    title: 'Toggle full-size 3D workspace view',
    onclick: () => {
      previewSize = previewSize === 'full' ? 'normal' : 'full';
      updatePreviewControls();
      setTimeout(() => world?.resize(), 40);
    },
  });

  const cutaway3DBtn = h('button.chip', {
    title: 'Cycle 3D wall cutaway mode (Auto camera-facing · Low all · Full walls)',
    onclick: () => {
      cutaway3D = cutaway3D === 'auto' ? 'low' : cutaway3D === 'low' ? 'full' : 'auto';
      world?.setCutawayMode?.(cutaway3D);
      updatePreviewControls();
    },
  });

  const previewWrap = h('div.preview-wrap',
    previewHost,
    h('div.preview-toolbar', previewToggle, cutaway3DBtn, edit3DBtn, size3DBtn, full3DBtn),
    previewEditBar);

  const editorRoot = h('div.editor',
    h('header.bar',
      dashboardButton('button.btn.dash-btn', 15),
      h('div.bar-title', icon('home', 17), nameInput),
      h('div.bar-actions',
        h('button.btn', { title: 'Show 2D Floor Plan settings', onclick: () => { if (previewSize === 'full') { previewSize = 'normal'; updatePreviewControls(); setTimeout(() => world?.resize(), 40); } select({ kind: 'home' }); } }, icon('box', 14), '2D Floor Plan'),
        h('button.btn', { title: 'Toggle Full 3D View & Edit Mode', onclick: () => { previewSize = previewSize === 'full' ? 'normal' : 'full'; if (previewSize === 'full') edit3D = true; world?.setEditable(edit3D); updatePreviewControls(); setTimeout(() => world?.resize(), 40); } }, icon('maximize', 14), '3D View'),
        h('button.btn', { title: 'Open the live 3D Control Panel', onclick: () => { location.href = location.pathname; } }, icon('home', 14), '3D Control Panel'),
        h('button.btn', { title: 'Undo (Ctrl+Z)', onclick: () => stepHistory(undo, redo) }, icon('undo', 14), 'Undo'),
        h('button.btn', { title: 'Redo (Ctrl+Y)', onclick: () => stepHistory(redo, undo) }, icon('redo', 14), 'Redo'),
        h('button.btn', { title: 'View & restore saved floor plan snapshots', onclick: () => { backupsState.list = null; select({ kind: 'backups' }); } }, icon('history', 14), 'Backups…'),
        h('button.btn', { onclick: importPlan }, 'Import…'),
        h('button.btn', { onclick: exportPlan }, 'Export…'),
        saveBtn)),
    sidebar,
    h('main.canvas', zoomBar, plan, h('div.hint', 'Scroll to zoom · drag empty space to pan · Shift+Drag to box-select · drag blue handle to resize from one side · Ctrl+C / Ctrl+V copy & paste')),
    h('aside.right', previewWrap, inspector),
    h('footer.foot', status),
    toastEl);

  root.replaceChildren(editorRoot);

  function updatePreviewControls() {
    editorRoot.classList.toggle('preview-large', previewSize === 'large');
    editorRoot.classList.toggle('preview-full', previewSize === 'full');
    edit3DBtn.classList.toggle('active', edit3D);
    edit3DBtn.replaceChildren(icon('move', 13), edit3D ? '3D Edit: ON' : '3D Edit: OFF');
    cutaway3DBtn.replaceChildren(
      icon('layers', 13),
      cutaway3D === 'auto' ? 'Walls: Auto' : cutaway3D === 'low' ? 'Walls: Low' : 'Walls: Full'
    );
    size3DBtn.replaceChildren(
      icon(previewSize === 'normal' ? 'maximize' : 'minimize', 13),
      previewSize === 'normal' ? 'Size: Split' : previewSize === 'large' ? 'Size: Large' : 'Size: Full'
    );
    full3DBtn.classList.toggle('active', previewSize === 'full');
    full3DBtn.replaceChildren(icon(previewSize === 'full' ? 'minimize' : 'maximize', 13), previewSize === 'full' ? 'Exit Full 3D' : 'Expand 3D');
    render3DEditBar();
  }

  function render3DEditBar() {
    const kind = sel.kind;
    const item = sel.index != null ? doc[KEYS[kind]]?.[sel.index] : null;
    const hasSelectedItem = Boolean(item && ['furniture', 'light', 'room', 'ac', 'camera', 'opening'].includes(kind));
    if (!edit3D && previewSize !== 'full' && !hasSelectedItem) {
      previewEditBar.replaceChildren();
      previewEditBar.hidden = true;
      return;
    }
    previewEditBar.hidden = false;
    if (!hasSelectedItem) {
      previewEditBar.replaceChildren(
        h('span.pe-hint', edit3D
          ? '3D Edit Active: Tap any furniture, door, wall, or light in 3D to highlight & edit.'
          : 'Click any item in 3D or the list to highlight it. Tap "3D Edit: OFF" above to drag in 3D.')
      );
      return;
    }
    const label = kind === 'furniture'
      ? (item.name || FURNITURE_LABELS[item.type] || item.type)
      : kind === 'opening'
        ? openingDisplayName(item)
        : (kind === 'room' && sel.wallSide)
          ? `${item.name || item.id} · ${sel.wallSide[0].toUpperCase()}${sel.wallSide.slice(1)} Wall`
          : (item.name || item.id);

    const controls = [
      h('span.pe-title', label, item.group ? h('small.pe-group', ` (${item.group})`) : null),
    ];

    if (kind === 'furniture' || kind === 'light' || kind === 'camera') {
      controls.push(
        h('button.pe-btn', {
          title: 'Rotate -45°',
          disabled: Boolean(item.locked),
          onclick: () => { snapshot(); item.rot = ((item.rot || 0) - 45 + 360) % 360; touch(); },
        }, icon('rotate', 13), '−45°'),
        h('button.pe-btn', {
          title: 'Rotate +45°',
          disabled: Boolean(item.locked),
          onclick: () => { snapshot(); item.rot = ((item.rot || 0) + 45) % 360; touch(); },
        }, '+45°')
      );
    }

    if (kind === 'opening') {
      const len = fix(Math.hypot(item.to[0] - item.from[0], item.to[1] - item.from[1]));
      controls.push(h('span.pe-dim', `${len} m`));
      if (item.type === 'door' || item.type === 'garageDoor') {
        controls.push(
          h('button.pe-btn', {
            title: 'Test opening or closing this door in 3D',
            onclick: () => world?.toggleDoorByOpening?.(sel.index),
          }, icon('door', 13), 'Test Open/Close')
        );
      }
    }

    if (kind === 'room' && sel.wallSide) {
      controls.push(
        h(`button.pe-btn${item.fullWalls ? '.active' : ''}`, {
          title: 'Keep this room’s walls full height even on camera-facing sides',
          onclick: () => { snapshot(); item.fullWalls = !item.fullWalls; touch(); },
        }, item.fullWalls ? 'Full Walls: ON' : 'Full Walls')
      );
    }

    if (kind === 'furniture') {
      const [w, d] = footprint(item);
      controls.push(
        h('button.pe-btn', {
          title: 'Decrease Width (one-sided)',
          disabled: Boolean(item.locked),
          onclick: () => { snapshot(); resizeFurnitureOneSide(item, w - 0.1, d); touch(); },
        }, 'W −'),
        h('span.pe-dim', `${fix(w)}×${fix(d)}m`),
        h('button.pe-btn', {
          title: 'Increase Width (one-sided)',
          disabled: Boolean(item.locked),
          onclick: () => { snapshot(); resizeFurnitureOneSide(item, w + 0.1, d); touch(); },
        }, 'W +'),
        h('button.pe-btn', {
          title: 'Decrease Length (one-sided)',
          disabled: Boolean(item.locked),
          onclick: () => { snapshot(); resizeFurnitureOneSide(item, w, d - 0.1); touch(); },
        }, 'L −'),
        h('button.pe-btn', {
          title: 'Increase Length (one-sided)',
          disabled: Boolean(item.locked),
          onclick: () => { snapshot(); resizeFurnitureOneSide(item, w, d + 0.1); touch(); },
        }, 'L +'),
        h('button.pe-btn', {
          title: 'Copy & Paste Duplicate (Ctrl+C / Ctrl+V)',
          onclick: () => { copySelectedFurniture(false); pasteClipboard(); },
        }, icon('copy', 13), 'Duplicate')
      );
    }

    if (kind === 'light') {
      controls.push(
        h(`button.pe-btn${item.disabled ? '.warn' : ''}`, {
          title: 'Enable or disable this light on the active 3D map',
          onclick: () => { snapshot(); item.disabled = !item.disabled; touch(); },
        }, icon(item.disabled ? 'eyeOff' : 'eye', 13), item.disabled ? 'Disabled' : 'Enabled')
      );
    }

    controls.push(
      h(`button.pe-btn${item.locked ? '.locked' : ''}`, {
        title: item.locked ? 'Unlock item' : 'Lock item in place',
        onclick: () => { snapshot(); item.locked = !item.locked; touch(); },
      }, icon(item.locked ? 'lock' : 'unlock', 13), item.locked ? 'Locked' : 'Lock'),
      h('button.pe-btn.danger', {
        title: 'Delete selected item',
        onclick: () => remove(kind, sel.index),
      }, icon('close', 13))
    );

    previewEditBar.replaceChildren(...controls);
  }

  /* ---------- history & clipboard ---------- */

  let lastSnapshotKey = null;
  function snapshot(key = null) {
    if (key && key === lastSnapshotKey) return; // coalesce a drag or a burst of typing into one step
    lastSnapshotKey = key;
    undo.push(JSON.stringify(doc));
    if (undo.length > 100) undo.shift();
    redo.length = 0;
  }

  function stepHistory(from, to) {
    if (!from.length) return;
    to.push(JSON.stringify(doc));
    doc = JSON.parse(from.pop());
    for (const key of Object.values(KEYS)) doc[key] ||= [];
    lastSnapshotKey = null;
    if (sel.index != null && !doc[KEYS[sel.kind]]?.[sel.index]) sel = { kind: 'home' };
    nameInput.value = doc.name || '';
    touch();
  }

  function copySelectedFurniture(wholeGroup = false) {
    if (multiSel.size > 1) {
      const items = [...multiSel].map((i) => doc.furniture[i]).filter(Boolean).map((f) => structuredClone(f));
      if (!items.length) return false;
      clipboard = { kind: 'furniture-multi', group: `${items.length} items`, items, pasteCount: 0 };
      toast(`Copied ${items.length} selected furniture items — press Ctrl+V to paste`);
      return true;
    }
    if (sel.kind !== 'furniture' || !doc.furniture[sel.index]) return false;
    const item = doc.furniture[sel.index];
    if (wholeGroup && item.group) {
      const groupItems = doc.furniture.filter((f) => f.group === item.group).map((f) => structuredClone(f));
      clipboard = { kind: 'furniture-group', group: item.group, items: groupItems, pasteCount: 0 };
      toast(`Copied group "${item.group}" (${groupItems.length} items)`);
    } else {
      clipboard = { kind: 'furniture', items: [structuredClone(item)], pasteCount: 0 };
      toast(`Copied "${item.name || FURNITURE_LABELS[item.type] || item.type}" — press Ctrl+V to paste`);
    }
    return true;
  }

  function pasteClipboard() {
    if (!clipboard?.items?.length) return false;
    snapshot();
    clipboard.pasteCount = (clipboard.pasteCount || 0) + 1;
    const offset = 0.35 * clipboard.pasteCount;
    let lastIdx = doc.furniture.length;
    multiSel.clear();
    for (const src of clipboard.items) {
      const copy = structuredClone(src);
      delete copy.locked;
      if (Array.isArray(copy.pos)) {
        copy.pos = [fix(copy.pos[0] + offset), fix(copy.pos[1] + offset)];
      }
      doc.furniture.push(copy);
      lastIdx = doc.furniture.length - 1;
      if (clipboard.items.length > 1) multiSel.add(lastIdx);
    }
    sel = clipboard.items.length > 1 ? { kind: 'multi-furniture' } : { kind: 'furniture', index: lastIdx };
    touch();
    toast(clipboard.items.length > 1
      ? `Pasted ${clipboard.items.length} items`
      : `Pasted "${clipboard.items[0].name || FURNITURE_LABELS[clipboard.items[0].type] || clipboard.items[0].type}"`);
    return true;
  }

  function touch({ inspector: redrawInspector = true } = {}) {
    dirty = true;
    renderSidebar();
    renderPlan();
    if (redrawInspector) renderInspector();
    render3DEditBar();
    validate();
    schedulePreview();
  }

  function sync3DSelection() {
    if (!world?.setSelection) return;
    if (sel.kind === 'furniture' && sel.index != null) {
      const extras = [...multiSel]
        .filter((idx) => idx !== sel.index)
        .map((idx) => ({ kind: 'furniture', index: idx }));
      world.setSelection({ kind: 'furniture', index: sel.index }, extras);
      return;
    }
    if (sel.kind === 'multi-furniture') {
      world.setSelection(null, [...multiSel].map((idx) => ({ kind: 'furniture', index: idx })));
      return;
    }
    if (sel.kind === 'light') {
      const l = doc.lights[sel.index];
      world.setSelection(l ? { kind: 'light', id: l.id } : null);
      return;
    }
    if (sel.kind === 'ac') {
      const a = doc.acs[sel.index];
      world.setSelection(a ? { kind: 'ac', id: a.id } : null);
      return;
    }
    if (sel.kind === 'camera') {
      const c = (doc.cameras || [])[sel.index];
      world.setSelection(c ? { kind: 'camera', id: c.id, cameraId: c.cameraId } : null);
      return;
    }
    if (sel.kind === 'opening' && sel.index != null) {
      world.setSelection({ kind: 'opening', index: sel.index });
      return;
    }
    if (sel.kind === 'room') {
      const r = doc.rooms[sel.index];
      if (!r) { world.setSelection(null); return; }
      if (sel.wallIndex != null) {
        world.setSelection({ kind: 'wall', wallIndex: sel.wallIndex, id: r.id });
      } else {
        world.setSelection({ kind: 'room', id: r.id });
      }
      return;
    }
    world.setSelection(null);
  }

  function revealSelectedInSidebar() {
    if (!sel || sel.kind === 'home' || sel.kind === 'connections' || sel.kind === 'service') return;
    const item = sel.index != null ? doc[KEYS[sel.kind]]?.[sel.index] : null;
    if (sidebarMode === 'room') {
      let rid = null;
      if (sel.kind === 'room') rid = item?.id || null;
      else if (item) rid = roomForKindItem(sel.kind, item)?.id || '__unassigned__';
      if (rid) collapsedRoomFolders.delete(rid);
    } else {
      collapsedGroups.delete(sel.kind);
      if (item) {
        const rid = sel.kind === 'room' ? item.id : (roomForKindItem(sel.kind, item)?.id || '__unassigned__');
        if (rid) collapsedRoomFolders.delete(`${sel.kind}:${rid}`);
      }
    }
  }

  function select(next, { keepMulti = false } = {}) {
    if (!keepMulti && next.kind !== 'multi-furniture') {
      multiSel.clear();
      if (next.kind === 'furniture' && next.index != null) multiSel.add(next.index);
    }
    sel = next;
    lastSnapshotKey = null;
    revealSelectedInSidebar();
    renderSidebar();
    if (next.kind !== 'home') {
      requestAnimationFrame(() => sidebar.querySelector('.row.active, .room-folder.active')?.scrollIntoView({ block: 'nearest' }));
    }
    renderPlan();
    renderInspector();
    render3DEditBar();
    sync3DSelection();
  }

  function toast(text, bad = false) {
    toastEl.textContent = text;
    toastEl.className = `toast show${bad ? ' bad' : ''}`;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { toastEl.className = 'toast'; }, 2600);
  }

  /* ---------- validation + preview ---------- */

  let valid = null;
  function validate() {
    try {
      valid = normalize(structuredClone(doc));
      const linked = [...doc.lights, ...doc.acs].filter(isLinked).length;
      const disabledCount = doc.lights.filter((l) => l.disabled).length;
      status.className = 'status';
      status.replaceChildren(
        h('span.ok', '●'),
        ` ${doc.rooms.length} rooms · ${doc.lights.length - disabledCount} active lights`,
        disabledCount ? ` (${disabledCount} disabled)` : '',
        ` · ${doc.acs.length} ACs · ${linked} linked`,
        dirty ? h('span.dirty', ' · unsaved changes') : ''
      );
    } catch (e) {
      valid = null;
      status.className = 'status bad';
      status.textContent = `⚠ ${e.message}`;
    }
    saveBtn.disabled = !valid;
  }

  function previewStore(cfg) {
    const state = { lights: {}, acs: {} };
    for (const l of cfg.lights) state.lights[l.id] = { on: previewLights, brightness: 0.85, temp: 3200, color: l.color || null };
    for (const a of cfg.acs) state.acs[a.id] = { on: previewLights, mode: 'cool', fan: 'auto', swing: 'swing', sleep: false, target: 23 };
    return { state, on: () => () => {} };
  }

  let previewTimer = 0;
  function schedulePreview(delay = 350) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(buildPreview, delay);
  }

  /* ---------- 3D hover label: names what the pointer is over before you click ---------- */
  const hoverLabel = h('div.preview-hover-label', { hidden: true });
  function hoverInfo(t) {
    if (t.kind === 'furniture') {
      const item = doc.furniture[t.index];
      if (!item) return null;
      const room = roomForFurniture(item);
      return { name: item.name || FURNITURE_LABELS[item.type] || item.type, sub: room?.name || 'Unassigned', locked: item.locked };
    }
    if (t.kind === 'door' || t.kind === 'opening') {
      const o = doc.openings[t.kind === 'door' ? t.openIdx : t.index];
      if (!o) return null;
      const info = roomsTouchingOpening(o);
      const where = info.otherRoom
        ? `${info.primaryRoom.name} ↔ ${info.otherRoom.name}`
        : `${info.primaryRoom?.name || 'Exterior'}${info.primaryRoom ? ' · exterior' : ''}`;
      return { name: openingDisplayName(o), sub: where, locked: o.locked };
    }
    if (t.kind === 'wall') {
      const r = doc.rooms.find((x) => x.id === t.roomId);
      return r ? { name: `${r.name || r.id} wall`, sub: t.side ? `${t.side} side` : '', locked: r.locked } : null;
    }
    const list = doc[KEYS[t.kind]];
    const item = list?.find((x) => x.id === t.id || (t.cameraId && x.cameraId === t.cameraId));
    if (!item) return null;
    return { name: item.name || item.id, sub: roomName(item.room), locked: item.locked };
  }
  function showHoverLabel(t) {
    const info = t && Number.isFinite(t.x) ? hoverInfo(t) : null;
    if (!info) { hoverLabel.hidden = true; return; }
    hoverLabel.replaceChildren(...[
      info.locked ? icon('lock', 11, 2.4) : null,
      h('b', info.name),
      info.sub ? h('span', info.sub) : null,
    ].filter(Boolean));
    hoverLabel.style.transform = `translate(${Math.round(t.x)}px, ${Math.round(t.y)}px) translate(-50%, calc(-100% - 10px))`;
    hoverLabel.hidden = false;
  }

  function buildPreview() {
    previewToggle.replaceChildren(icon(previewLights ? 'bright' : 'moon', 14), previewLights ? 'Lights on' : 'Lights off');
    updatePreviewControls();
    if (!valid) return;
    const prevCam = world?.getCameraState?.() || null;
    world?.dispose();
    world = null;
    const canvas = h('canvas');
    hoverLabel.hidden = true;
    previewHost.replaceChildren(canvas, hoverLabel);
    try {
      world = createWorld(canvas, valid, previewStore(valid), {
        editable: edit3D,
        selectable: true,
        onHover(t) { showHoverLabel(t); },
        onPick(t) {
          if (!t) { select({ kind: 'home' }); return; }
          if (t.kind === 'furniture') {
            if (doc.furniture[t.index]) select({ kind: 'furniture', index: t.index });
            return;
          }
          if (t.kind === 'opening') {
            if (doc.openings[t.index]) select({ kind: 'opening', index: t.index });
            return;
          }
          if (t.kind === 'wall') {
            const roomIdx = doc.rooms.findIndex((r) => r.id === t.roomId);
            if (roomIdx >= 0) select({ kind: 'room', index: roomIdx, wallIndex: t.wallIndex, wallSide: t.side });
            return;
          }
          if (t.kind === 'camera') {
            const cIdx = (doc.cameras || []).findIndex((c) => c.id === t.id || (t.cameraId && c.cameraId === t.cameraId));
            if (cIdx >= 0) select({ kind: 'camera', index: cIdx });
            return;
          }
          const list = doc[KEYS[t.kind]];
          if (!list) return;
          const index = list.findIndex((x) => x.id === t.id);
          if (index >= 0) select({ kind: t.kind, index });
        },
        onMove(t, [nx, nz], committed) {
          if (t.kind === 'furniture') {
            const item = doc.furniture[t.index];
            if (!item || item.locked) return;
            if (!committed && !lastSnapshotKey) snapshot(`3d-furn-${t.index}`);
            const dx = fix(nx - item.pos[0]);
            const dz = fix(nz - item.pos[1]);
            item.pos = [fix(nx), fix(nz)];
            if (item.group && groupMove) {
              for (const other of doc.furniture) {
                if (other !== item && other.group === item.group && !other.locked && Array.isArray(other.pos)) {
                  other.pos = [fix(other.pos[0] + dx), fix(other.pos[1] + dz)];
                }
              }
            }
            if (committed) {
              lastSnapshotKey = null;
              touch();
            } else {
              dirty = true;
              renderPlan();
              render3DEditBar();
            }
          } else if (t.kind === 'light') {
            const idx = doc.lights.findIndex((l) => l.id === t.id);
            const item = doc.lights[idx];
            if (!item || item.locked) return;
            if (!committed && !lastSnapshotKey) snapshot(`3d-light-${idx}`);
            const dx = fix(nx - item.pos[0]);
            const dz = fix(nz - item.pos[1]);
            item.pos = [fix(nx), fix(nz)];
            const rm = roomAt(item.pos);
            if (rm) item.room = rm.id;
            if (item.type === 'fan') {
              for (const b of doc.lights) {
                if (b !== item && b.room === item.room && b.type === 'fanBulb' && !b.locked) {
                  b.pos = [fix(b.pos[0] + dx), fix(b.pos[1] + dz)];
                }
              }
            }
            if (committed) {
              lastSnapshotKey = null;
              touch();
            } else {
              dirty = true;
              renderPlan();
              render3DEditBar();
            }
          } else if (t.kind === 'camera') {
            const idx = (doc.cameras || []).findIndex((c) => c.id === t.id || c.cameraId === t.cameraId);
            const item = doc.cameras?.[idx];
            if (!item || item.locked) return;
            if (!committed && !lastSnapshotKey) snapshot(`3d-cam-${idx}`);
            item.pos = [fix(nx), fix(nz)];
            const rm = roomAt(item.pos);
            if (rm) item.room = rm.id;
            if (committed) {
              lastSnapshotKey = null;
              touch();
            } else {
              dirty = true;
              renderPlan();
            }
          } else if (t.kind === 'opening') {
            const applied = slideOpening(t.index, t.delta, committed);
            if (committed) {
              lastSnapshotKey = null;
              multiSel.clear();
              sel = { kind: 'opening', index: t.index };
              touch();
              if (applied !== 0) toast(`Moved ${openingDisplayName(doc.openings[t.index]).toLowerCase()} ${applied > 0 ? '+' : ''}${fix(applied)} m along the wall`);
            } else {
              dirty = true;
              renderPlan();
              render3DEditBar();
            }
            return applied;
          }
        },
      });
      world.setInsets(6, 6);
      world.setCutawayMode?.(cutaway3D);
      if (prevCam) world.setCameraState(prevCam);
      world.setRunning(true);
      sync3DSelection();
      const w = world;
      new ResizeObserver(() => { if (world === w) w.resize(); }).observe(canvas);
    } catch (e) {
      previewHost.replaceChildren(h('div.preview-error', String(e.message || e)));
    }
  }

  /* ---------- sidebar (By Room + By Type) ---------- */

  const roomName = (id) => doc.rooms.find((r) => r.id === id)?.name || id || '';
  const roomAt = ([x, z]) => doc.rooms.find((r) => x >= r.rect[0] && x <= r.rect[0] + r.rect[2] && z >= r.rect[1] && z <= r.rect[1] + r.rect[3]);

  function openingDisplayName(item) {
    return ({ door: 'Door', garageDoor: 'Garage Door', window: 'Window', open: 'Archway' }[item?.type] || item?.type || 'Door');
  }

  // 3D drag of a door/window/archway: slide it along its wall from where the drag started,
  // clamped so it never runs past the end of the wall it sits in. Returns the delta applied.
  let openingSlide = null;
  function slideOpening(index, delta, committed) {
    const o = doc.openings[index];
    if (!o || o.locked) return 0;
    if (!openingSlide || openingSlide.index !== index || performance.now() - openingSlide.at > 1500) {
      snapshot(`3d-open-${index}`);
      openingSlide = { index, from: [...o.from], to: [...o.to] };
    }
    openingSlide.at = performance.now();
    const base = openingSlide;
    const alongX = Math.abs(base.to[1] - base.from[1]) <= Math.abs(base.to[0] - base.from[0]);
    const ai = alongX ? 0 : 1;
    const ci = alongX ? 1 : 0;
    const lo = Math.min(base.from[ai], base.to[ai]);
    const hi = Math.max(base.from[ai], base.to[ai]);
    const c = base.from[ci];
    // Wall extent: every room edge on the same line that the opening currently overlaps, merged.
    let wallLo = lo;
    let wallHi = hi;
    for (const r of doc.rooms) {
      const [rx, rz, rw, rd] = r.rect;
      const edgesAt = alongX ? [rz, rz + rd] : [rx, rx + rw];
      if (!edgesAt.some((e) => Math.abs(e - c) <= 0.12)) continue;
      const a = alongX ? rx : rz;
      const b = alongX ? rx + rw : rz + rd;
      if (Math.min(b, hi) - Math.max(a, lo) <= 0) continue;
      wallLo = Math.min(wallLo, a);
      wallHi = Math.max(wallHi, b);
    }
    const margin = 0.05;
    const minD = (wallLo + margin) - lo;
    const maxD = (wallHi - margin) - hi;
    const d = fix(clamp(Number(delta) || 0, Math.min(0, minD), Math.max(0, maxD)));
    o.from = [...base.from];
    o.to = [...base.to];
    o.from[ai] = fix(base.from[ai] + d);
    o.to[ai] = fix(base.to[ai] + d);
    if (committed) openingSlide = null;
    return d;
  }

  function roomForFurniture(item) {
    if (!item || !Array.isArray(item.pos)) return null;
    const exact = roomAt(item.pos);
    if (exact) return exact;
    const [x, z] = item.pos;
    let best = null;
    let bestDist = 0.55;
    for (const r of doc.rooms) {
      const cx = clamp(x, r.rect[0], r.rect[0] + r.rect[2]);
      const cz = clamp(z, r.rect[1], r.rect[1] + r.rect[3]);
      const d = Math.hypot(x - cx, z - cz);
      if (d < bestDist) {
        bestDist = d;
        best = r;
      }
    }
    return best;
  }

  function roomsTouchingOpening(o) {
    if (!o || !Array.isArray(o.from) || !Array.isArray(o.to) || !doc.rooms.length) {
      return { primaryRoom: null, otherRoom: null, isExterior: true };
    }
    const alongX = Math.abs(o.to[1] - o.from[1]) <= Math.abs(o.to[0] - o.from[0]);
    const oa = alongX ? Math.min(o.from[0], o.to[0]) : Math.min(o.from[1], o.to[1]);
    const ob = alongX ? Math.max(o.from[0], o.to[0]) : Math.max(o.from[1], o.to[1]);
    const c = alongX ? (o.from[1] + o.to[1]) / 2 : (o.from[0] + o.to[0]) / 2;
    const touching = [];

    for (const r of doc.rooms) {
      const [rx, rz, rw, rd] = r.rect;
      const rSpanA = alongX ? rx : rz;
      const rSpanB = alongX ? rx + rw : rz + rd;
      const overlap = Math.min(ob, rSpanB) - Math.max(oa, rSpanA);
      if (overlap <= 0.08) continue;
      const e1 = alongX ? rz : rx;
      const e2 = alongX ? rz + rd : rx + rw;
      if (Math.min(Math.abs(c - e1), Math.abs(c - e2)) <= 0.18) touching.push(r);
    }

    if (touching.length >= 2) {
      const ranked = [...touching].sort((a, b) => {
        const aPass = /hall|corridor|entry|foyer/i.test(a.id + ' ' + a.name) ? 1 : 0;
        const bPass = /hall|corridor|entry|foyer/i.test(b.id + ' ' + b.name) ? 1 : 0;
        return aPass - bPass;
      });
      return { primaryRoom: ranked[0], otherRoom: ranked[1], isExterior: false };
    }
    if (touching.length === 1) {
      return { primaryRoom: touching[0], otherRoom: null, isExterior: true };
    }
    const mx = (o.from[0] + o.to[0]) / 2;
    const mz = (o.from[1] + o.to[1]) / 2;
    let nearest = doc.rooms[0];
    let bestD = Infinity;
    for (const r of doc.rooms) {
      const cx = clamp(mx, r.rect[0], r.rect[0] + r.rect[2]);
      const cz = clamp(mz, r.rect[1], r.rect[1] + r.rect[3]);
      const d = Math.hypot(mx - cx, mz - cz);
      if (d < bestD) { bestD = d; nearest = r; }
    }
    return { primaryRoom: bestD <= 1.2 ? nearest : null, otherRoom: null, isExterior: true };
  }

  function roomForKindItem(kind, item) {
    if (!item) return null;
    if (kind === 'light' || kind === 'ac' || kind === 'camera') {
      return doc.rooms.find((r) => r.id === item.room) || (Array.isArray(item.pos) ? roomAt(item.pos) : null);
    }
    if (kind === 'furniture') return roomForFurniture(item);
    if (kind === 'opening') return roomsTouchingOpening(item).primaryRoom;
    return null;
  }

  function rowLabel(kind, item, { hideRoom = false } = {}) {
    if (kind === 'room') return [item.name || item.id, `${fix(item.rect[2])} × ${fix(item.rect[3])} m`];
    if (kind === 'light') {
      const prefix = hideRoom ? '' : `${roomName(item.room)} · `;
      return [item.name || item.id, `${prefix}${item.type}${item.disabled ? ' · disabled' : ''}`];
    }
    if (kind === 'ac') {
      const prefix = hideRoom ? '' : `${roomName(item.room)} · `;
      return [item.name || item.id, `${prefix}${item.wall} wall`];
    }
    if (kind === 'camera') {
      const prefix = hideRoom ? '' : `${roomName(item.room)} · `;
      return [item.name || item.id, `${prefix}${item.cameraId || 'Unlinked'}`];
    }
    if (kind === 'furniture') {
      const [w, d] = footprint(item);
      const title = item.name || FURNITURE_LABELS[item.type] || item.type;
      const room = roomForFurniture(item);
      const grp = item.group ? ` · ${item.group}` : '';
      const prefix = hideRoom ? '' : `${room ? room.name : 'Unassigned'} · `;
      return [title, `${prefix}${fix(w)}×${fix(d)}m${grp}`];
    }
    if (kind === 'opening') {
      const len = fix(Math.hypot(item.to[0] - item.from[0], item.to[1] - item.from[1]));
      const info = roomsTouchingOpening(item);
      const peer = info.otherRoom
        ? `↔ ${info.otherRoom.name}`
        : (info.primaryRoom ? 'Exterior' : 'Unassigned');
      const prefix = hideRoom
        ? `${peer} · `
        : `${info.primaryRoom ? info.primaryRoom.name : 'Exterior'}${info.otherRoom ? ` ↔ ${info.otherRoom.name}` : ''} · `;
      return [openingDisplayName(item), `${prefix}${len} m`];
    }
    return [item.name || item.id, `${Object.keys(item.lights || {}).length} rules`];
  }

  function renderItemRow(kind, item, index, opts = {}) {
    const [name, sub] = rowLabel(kind, item, opts);
    const active = sel.kind === kind && sel.index === index;
    const canLock = ['room', 'light', 'ac', 'camera', 'furniture', 'opening'].includes(kind);
    const isLight = kind === 'light';
    return h(`div.row${opts.indented ? '.grouped-row' : ''}${active ? '.active' : ''}${item.disabled ? '.is-disabled' : ''}${item.locked ? '.is-locked' : ''}`, {
      role: 'button',
      tabindex: 0,
      onclick: () => select({ kind, index }),
    },
      h('span.row-name', name),
      isLinked(item) ? h('span.linked', { title: 'Linked to a real device' }, icon('link', 12, 2.2)) : null,
      item.disabled ? h('span.badge-disabled', { title: 'Disabled — hidden from 3D map & controls' }, 'Off-season') : null,
      h('span.row-sub', sub),
      isLight ? h(`button.row-icon${item.disabled ? '.off' : ''}`, {
        title: item.disabled ? 'Enable light on map' : 'Disable light (hide from map & controls)',
        'aria-label': item.disabled ? `Enable ${name}` : `Disable ${name}`,
        onclick: (e) => {
          e.stopPropagation();
          snapshot();
          item.disabled = !item.disabled;
          touch();
          toast(item.disabled ? `"${name}" disabled and hidden from active map` : `"${name}" enabled on map`);
        },
      }, icon(item.disabled ? 'eyeOff' : 'eye', 13, 2.2)) : null,
      canLock ? h(`button.row-icon${item.locked ? '.on' : ''}`, {
        title: item.locked ? 'Locked — click to unlock' : 'Lock position & size',
        'aria-label': item.locked ? `Unlock ${name}` : `Lock ${name}`,
        onclick: (e) => {
          e.stopPropagation();
          snapshot();
          item.locked = !item.locked;
          touch();
        },
      }, icon(item.locked ? 'lock' : 'unlock', 12, 2.2)) : null,
      h('button.del', {
        title: 'Remove',
        'aria-label': `Remove ${name}`,
        onclick: (e) => { e.stopPropagation(); remove(kind, index); },
      }, icon('close', 13, 2.4)));
  }

  function partitionByRoom(kind, items) {
    const map = new Map();
    for (const r of doc.rooms) map.set(r.id, []);
    const unassigned = [];
    items.forEach((item, index) => {
      const rm = roomForKindItem(kind, item);
      if (rm && map.has(rm.id)) map.get(rm.id).push({ item, index });
      else unassigned.push({ item, index });
    });
    return { map, unassigned };
  }

  function renderSidebarByRoom(nodes) {
    const partByKind = {
      light: partitionByRoom('light', doc.lights),
      ac: partitionByRoom('ac', doc.acs),
      camera: partitionByRoom('camera', doc.cameras || []),
      furniture: partitionByRoom('furniture', doc.furniture),
      opening: partitionByRoom('opening', doc.openings),
    };

    const categories = [
      { kind: 'light', title: 'Lights', iconName: 'bright' },
      { kind: 'opening', title: 'Doors & Windows', iconName: 'door' },
      { kind: 'furniture', title: 'Furniture', iconName: 'layers' },
      { kind: 'ac', title: 'ACs', iconName: 'ac' },
      { kind: 'camera', title: 'Cameras', iconName: 'video' },
    ];

    const renderRoomBlock = (room, roomIdx, roomIdKey, title, subText) => {
      const bucketItems = [];
      for (const c of categories) {
        const list = room ? (partByKind[c.kind].map.get(room.id) || []) : partByKind[c.kind].unassigned;
        for (const entry of list) bucketItems.push({ kind: c.kind, ...entry });
      }
      if (!room && !bucketItems.length) return;

      const isClosed = collapsedRoomFolders.has(roomIdKey);
      const isRoomSel = room && sel.kind === 'room' && sel.index === roomIdx;
      const allLocked = bucketItems.length > 0 && bucketItems.every((x) => x.item.locked) && (!room || room.locked);

      nodes.push(h(`div.room-folder${isRoomSel ? '.active' : ''}`, {
        onclick: () => {
          if (room) {
            if (isRoomSel) {
              if (collapsedRoomFolders.has(roomIdKey)) collapsedRoomFolders.delete(roomIdKey);
              else collapsedRoomFolders.add(roomIdKey);
              renderSidebar();
            } else {
              select({ kind: 'room', index: roomIdx });
            }
          } else {
            if (collapsedRoomFolders.has(roomIdKey)) collapsedRoomFolders.delete(roomIdKey);
            else collapsedRoomFolders.add(roomIdKey);
            renderSidebar();
          }
        },
      },
        h('button.row-icon.folder-chevron', {
          type: 'button',
          title: isClosed ? `Expand ${title}` : `Collapse ${title}`,
          onclick: (e) => {
            e.stopPropagation();
            if (collapsedRoomFolders.has(roomIdKey)) collapsedRoomFolders.delete(roomIdKey);
            else collapsedRoomFolders.add(roomIdKey);
            renderSidebar();
          },
        }, icon(isClosed ? 'next' : 'down', 12, 2.4)),
        icon('home', 13),
        h('span.room-folder-name', title),
        subText ? h('span.room-folder-dim', subText) : null,
        h('span.n', bucketItems.length),
        bucketItems.length || room ? h(`button.row-icon${allLocked ? '.on' : ''}`, {
          title: allLocked ? `Unlock everything in ${title}` : `Lock everything in ${title}`,
          onclick: (e) => {
            e.stopPropagation();
            snapshot();
            if (room) room.locked = !allLocked;
            for (const b of bucketItems) b.item.locked = !allLocked;
            touch();
            toast(`${allLocked ? 'Unlocked' : 'Locked'} ${title}`);
          },
        }, icon(allLocked ? 'lock' : 'unlock', 12, 2.2)) : null,
        room ? h('button.row-icon.del-room', {
          title: `Remove room "${title}"`,
          onclick: (e) => { e.stopPropagation(); remove('room', roomIdx); },
        }, icon('close', 12, 2.3)) : null));

      if (!isClosed) {
        for (const c of categories) {
          const list = room ? (partByKind[c.kind].map.get(room.id) || []) : partByKind[c.kind].unassigned;
          if (!list.length) continue;
          nodes.push(h('div.room-cat-label',
            icon(c.iconName, 11),
            h('span', `${c.title} (${list.length})`),
            room ? h('button.row-icon', {
              title: `Add ${c.title.toLowerCase()} in ${title}`,
              onclick: (e) => { e.stopPropagation(); add(c.kind, '', room.id); },
            }, icon('plus', 11, 2.4)) : null));
          for (const { item, index } of list) {
            nodes.push(renderItemRow(c.kind, item, index, { hideRoom: true, indented: true }));
          }
        }
        if (room) {
          nodes.push(h('div.room-quick-adds',
            h('button.pill-mini', { type: 'button', onclick: () => add('light', '', room.id) }, '+ Light'),
            h('button.pill-mini', { type: 'button', onclick: () => add('furniture', '', room.id) }, '+ Furn'),
            h('button.pill-mini', { type: 'button', onclick: () => add('opening', '', room.id) }, '+ Door/Win'),
            h('button.pill-mini', { type: 'button', onclick: () => add('camera', '', room.id) }, '+ Cam')));
        }
      }
    };

    doc.rooms.forEach((r, idx) => {
      renderRoomBlock(r, idx, r.id, r.name || r.id, `${fix(r.rect[2])}×${fix(r.rect[3])}m`);
    });
    renderRoomBlock(null, -1, '__unassigned__', 'Unassigned / Exterior', '');

    // Keep Scenes section at the bottom in By Room mode
    const scenesClosed = collapsedGroups.has('scene');
    nodes.push(h('div.group.collapsible', {
      onclick: () => {
        if (collapsedGroups.has('scene')) collapsedGroups.delete('scene');
        else collapsedGroups.add('scene');
        renderSidebar();
      },
    },
      icon(scenesClosed ? 'next' : 'down', 12, 2.4),
      h('span', TITLES.scene), h('span.n', doc.scenes.length),
      h('button.add', {
        title: 'Add scene',
        onclick: (e) => { e.stopPropagation(); collapsedGroups.delete('scene'); add('scene'); },
      }, icon('plus', 14, 2.4))));
    if (!scenesClosed) {
      doc.scenes.forEach((s, idx) => nodes.push(renderItemRow('scene', s, idx)));
    }
  }

  function renderRoomGroupedType(kind, items, nodes) {
    const { map, unassigned } = partitionByRoom(kind, items);
    for (const r of doc.rooms) {
      const entries = map.get(r.id) || [];
      if (!entries.length) continue;
      const subKey = `${kind}:${r.id}`;
      const subClosed = collapsedRoomFolders.has(subKey);
      const subLocked = entries.every(({ item }) => item.locked);
      nodes.push(h('div.sub-group', {
        onclick: () => {
          if (collapsedRoomFolders.has(subKey)) collapsedRoomFolders.delete(subKey);
          else collapsedRoomFolders.add(subKey);
          renderSidebar();
        },
      },
        icon(subClosed ? 'next' : 'down', 11, 2.4),
        icon('home', 12),
        h('span.sub-group-name', r.name || r.id),
        h('span.n', entries.length),
        h(`button.row-icon${subLocked ? '.on' : ''}`, {
          title: subLocked ? `Unlock ${TITLES[kind].toLowerCase()} in ${r.name}` : `Lock ${TITLES[kind].toLowerCase()} in ${r.name}`,
          onclick: (e) => {
            e.stopPropagation();
            snapshot();
            entries.forEach(({ item }) => { item.locked = !subLocked; });
            touch();
          },
        }, icon(subLocked ? 'lock' : 'unlock', 12, 2.2)),
        h('button.row-icon', {
          title: `Add to ${r.name}`,
          onclick: (e) => { e.stopPropagation(); collapsedRoomFolders.delete(subKey); add(kind, '', r.id); },
        }, icon('plus', 12, 2.4))));
      if (!subClosed) {
        for (const { item, index } of entries) {
          nodes.push(renderItemRow(kind, item, index, { hideRoom: true, indented: true }));
        }
      }
    }
    for (const { item, index } of unassigned) {
      nodes.push(renderItemRow(kind, item, index));
    }
  }

  function renderSidebar() {
    const allKinds = Object.keys(KEYS);
    const allCollapsed = sidebarMode === 'room'
      ? doc.rooms.length > 0 && doc.rooms.every((r) => collapsedRoomFolders.has(r.id))
      : allKinds.every((k) => collapsedGroups.has(k));

    const nodes = [
      h(`button.row.home-row${sel.kind === 'home' ? '.active' : ''}`, { onclick: () => select({ kind: 'home' }) },
        icon('home', 15), h('span.row-name', 'Home & 2D Floor Plan')),
      links.sidebarRow(sel.kind === 'connections' || sel.kind === 'service', () => select({ kind: 'connections' })),
      h('div.group-bar',
        h('div.sidebar-mode-seg',
          h(`button.seg-btn${sidebarMode === 'room' ? '.active' : ''}`, {
            type: 'button',
            onclick: () => {
              sidebarMode = 'room';
              localStorage.setItem('house.editor.sidebarMode', 'room');
              renderSidebar();
            },
          }, 'By Room'),
          h(`button.seg-btn${sidebarMode === 'type' ? '.active' : ''}`, {
            type: 'button',
            onclick: () => {
              sidebarMode = 'type';
              localStorage.setItem('house.editor.sidebarMode', 'type');
              renderSidebar();
            },
          }, 'By Type')),
        sidebarMode === 'room' ? h('button.btn.link', {
          onclick: () => add('room'),
        }, '+ Room') : null,
        h('button.btn.link', {
          onclick: () => {
            if (sidebarMode === 'room') {
              if (allCollapsed) collapsedRoomFolders.clear();
              else doc.rooms.forEach((r) => collapsedRoomFolders.add(r.id));
            } else {
              if (allCollapsed) collapsedGroups.clear();
              else allKinds.forEach((k) => collapsedGroups.add(k));
            }
            renderSidebar();
          },
        }, allCollapsed ? 'Expand all' : 'Collapse all')),
    ];

    if (sidebarQuery) {
      nodes.length = 1; // keep the Home row; show flat search results instead of folders
      const results = [];
      for (const kind of Object.keys(KEYS)) {
        (doc[KEYS[kind]] || []).forEach((item, index) => {
          const [name, sub] = rowLabel(kind, item);
          const hay = `${name} ${sub} ${item.type || ''} ${item.id || ''} ${TITLES[kind] || kind}`.toLowerCase();
          if (sidebarQuery.split(/\s+/).every((w) => hay.includes(w))) results.push({ kind, item, index });
        });
      }
      nodes.push(h('div.group', h('span', results.length ? `${results.length} match${results.length === 1 ? '' : 'es'}` : 'No matches'),
        h('button.btn.link', { onclick: () => { sidebarSearch.value = ''; sidebarQuery = ''; renderSidebar(); } }, 'Clear')));
      for (const r of results.slice(0, 120)) nodes.push(renderItemRow(r.kind, r.item, r.index));
    } else if (sidebarMode === 'room') {
      renderSidebarByRoom(nodes);
    } else {
      for (const kind of allKinds) {
        const items = doc[KEYS[kind]];
        const isCollapsed = collapsedGroups.has(kind);
        const canLockGroup = ['room', 'light', 'ac', 'furniture', 'opening'].includes(kind) && items.length > 0;
        const allLocked = canLockGroup && items.every((x) => x.locked);
        nodes.push(h('div.group.collapsible', {
          onclick: () => {
            if (collapsedGroups.has(kind)) collapsedGroups.delete(kind);
            else collapsedGroups.add(kind);
            renderSidebar();
          },
        },
          icon(isCollapsed ? 'next' : 'down', 12, 2.4),
          h('span', `${TITLES[kind]}`), h('span.n', items.length),
          canLockGroup ? h(`button.add.lock-all${allLocked ? '.on' : ''}`, {
            title: allLocked ? `Unlock all ${TITLES[kind].toLowerCase()}` : `Lock all ${TITLES[kind].toLowerCase()} in place`,
            onclick: (e) => {
              e.stopPropagation();
              snapshot();
              items.forEach((x) => { x.locked = !allLocked; });
              touch();
              toast(`${allLocked ? 'Unlocked' : 'Locked'} all ${TITLES[kind].toLowerCase()}`);
            },
          }, icon(allLocked ? 'lock' : 'unlock', 12, 2.2)) : null,
          h('button.add', {
            title: `Add to ${TITLES[kind].toLowerCase()}`,
            'aria-label': `Add ${kind}`,
            onclick: (e) => { e.stopPropagation(); collapsedGroups.delete(kind); add(kind); },
          }, icon('plus', 14, 2.4))));

        if (!isCollapsed) {
          if (['light', 'ac', 'camera', 'furniture', 'opening'].includes(kind)) {
            renderRoomGroupedType(kind, items, nodes);
          } else {
            items.forEach((item, index) => {
              nodes.push(renderItemRow(kind, item, index));
            });
          }
        }
      }
    }
    const top = sidebar.scrollTop;
    sidebarList.replaceChildren(...nodes);
    sidebar.scrollTop = top;
  }

  function uniqueId(base) {
    const ids = new Set([...doc.rooms, ...doc.lights, ...doc.acs, ...doc.scenes].map((x) => x.id));
    if (!ids.has(base)) return base;
    for (let i = 2; ; i++) if (!ids.has(`${base}${i}`)) return `${base}${i}`;
  }

  function add(kind, customGroup = '', targetRoomId = null) {
    snapshot();
    const room = (targetRoomId && doc.rooms.find((r) => r.id === targetRoomId))
      || (sel.kind === 'room' && doc.rooms[sel.index])
      || doc.rooms.find((r) => r.id === doc[KEYS[sel.kind]]?.[sel.index]?.room)
      || doc.rooms[0];
    const center = room ? [fix(room.rect[0] + room.rect[2] / 2), fix(room.rect[1] + room.rect[3] / 2)] : [1, 1];
    const list = doc[KEYS[kind]];
    if (kind === 'room') {
      const maxX = Math.max(0, ...doc.rooms.map((r) => r.rect[0] + r.rect[2]));
      const minZ = Math.min(...doc.rooms.map((r) => r.rect[1]), 0);
      list.push({ id: uniqueId('room'), name: 'New room', rect: [fix(maxX), fix(doc.rooms.length ? minZ : 0), 3, 3], floor: 'oak' });
    } else if (kind === 'light') {
      if (!room) return toast('Add a room first', true);
      list.push({ id: uniqueId(`${room.id}.light`), name: 'New light', room: room.id, type: 'ceiling', pos: center, capabilities: [] });
    } else if (kind === 'ac') {
      if (!room) return toast('Add a room first', true);
      list.push({ id: uniqueId(`${room.id}.ac`), name: `${room.name} AC`, room: room.id, wall: 'north', pos: [center[0], room.rect[1]], y: 2.2 });
    } else if (kind === 'camera') {
      if (!room) return toast('Add a room first', true);
      const bootCams = window.__HOUSE_BOOT__?.cameras?.cameras || [];
      const firstUnplaced = bootCams.find((bc) => !list.some((x) => x.cameraId === bc.id)) || bootCams[0];
      list.push({
        id: uniqueId('cam'),
        name: firstUnplaced?.name || 'Security Camera',
        cameraId: firstUnplaced?.id || '',
        room: room.id,
        pos: center,
        y: 2.35,
        rot: 0,
      });
    } else if (kind === 'furniture') {
      const next = { type: 'sofa', pos: center, rot: 0 };
      if (customGroup) next.group = customGroup;
      list.push(next);
    } else if (kind === 'opening') {
      if (!room) return toast('Add a room first', true);
      const z = room.rect[1] + room.rect[3];
      list.push({ type: 'door', from: [fix(center[0] - 0.45), fix(z)], to: [fix(center[0] + 0.45), fix(z)] });
    } else if (kind === 'scene') {
      list.push({ id: uniqueId('scene'), name: 'New scene', icon: 'sparkles', lights: { '*': { on: false } } });
    }
    sel = { kind, index: list.length - 1 };
    touch();
  }

  function remove(kind, index) {
    snapshot();
    const [gone] = doc[KEYS[kind]].splice(index, 1);
    if (kind === 'room') {
      doc.lights = doc.lights.filter((l) => l.room !== gone.id);
      doc.acs = doc.acs.filter((a) => a.room !== gone.id);
    }
    if (kind === 'light' || kind === 'ac' || kind === 'room') {
      const ids = new Set([...doc.lights, ...doc.acs].map((d) => d.id));
      for (const sc of doc.scenes) {
        for (const map of [sc.lights, sc.acs]) for (const id of Object.keys(map || {})) if (id !== '*' && !ids.has(id)) delete map[id];
      }
    }
    sel = { kind: 'home' };
    touch();
  }

  /* ---------- plan (SVG) ---------- */

  function bounds() {
    const rs = doc.rooms.length ? doc.rooms : [{ rect: [0, 0, 6, 4] }];
    const minX = Math.min(...rs.map((r) => r.rect[0]));
    const minZ = Math.min(...rs.map((r) => r.rect[1]));
    const maxX = Math.max(...rs.map((r) => r.rect[0] + r.rect[2]));
    const maxZ = Math.max(...rs.map((r) => r.rect[1] + r.rect[3]));
    return { minX, minZ, maxX, maxZ };
  }

  const isSel = (kind, index) => sel.kind === kind && sel.index === index;

  function renderPlan() {
    const b = bounds();
    const m = 1.4;
    const baseW = b.maxX - b.minX + m * 2;
    const baseH = b.maxZ - b.minZ + m * 2;
    const vw = baseW / zoom2D;
    const vh = baseH / zoom2D;
    const cx = (b.minX + b.maxX) / 2 + pan2D[0];
    const cz = (b.minZ + b.maxZ) / 2 + pan2D[1];
    plan.setAttribute('viewBox', `${cx - vw / 2} ${cz - vh / 2} ${vw} ${vh}`);
    const kids = [
      sv('defs', {}, sv('pattern', { id: 'grid', width: 1, height: 1, patternUnits: 'userSpaceOnUse' },
        sv('path', { d: 'M1 0H0V1', fill: 'none', stroke: 'rgba(255,255,255,0.07)', 'stroke-width': 0.015 }),
        sv('path', { d: 'M0.5 0V1M0 0.5H1', fill: 'none', stroke: 'rgba(255,255,255,0.03)', 'stroke-width': 0.01 }))),
      sv('rect', { x: b.minX - 40, y: b.minZ - 40, width: 120, height: 120, fill: 'url(#grid)', 'data-kind': 'none' }),
    ];

    if (doc.underlay?.url && doc.underlay.visible !== false) {
      const u = doc.underlay;
      const uw = Number(u.width) || 12;
      const uh = Number(u.height) || uw * 0.75;
      const ux = Number(u.x) || 0;
      const uz = Number(u.z) || 0;
      const uop = clamp(Number(u.opacity ?? 0.4), 0.05, 0.95);
      kids.push(sv('image', {
        href: u.url,
        x: ux,
        y: uz,
        width: uw,
        height: uh,
        opacity: uop,
        preserveAspectRatio: 'none',
        style: 'pointer-events:none',
      }));
    }

    doc.rooms.forEach((r, i) => {
      const [x, z, w, d] = r.rect;
      const areaM2 = (w * d).toFixed(1);
      const areaSqFt = Math.round(w * d * 10.7639);
      const wallStroke = r.wallColor ? `stroke:${r.wallColor};stroke-width:0.08` : null;
      const g = sv('g', { class: `p-room${isSel('room', i) ? ' sel' : ''}${r.locked ? ' locked' : ''}`, 'data-kind': 'room', 'data-index': i },
        sv('rect', { x, y: z, width: w, height: d, fill: FLOOR_FILL[r.floor] || FLOOR_FILL.oak, style: wallStroke }),
        sv('text', { x: x + w / 2, y: z + d / 2 - 0.08, class: 'p-label' }, document.createTextNode(`${r.locked ? '🔒 ' : ''}${r.name || r.id}`)),
        sv('text', { x: x + w / 2, y: z + d / 2 + 0.2, class: 'p-dim' }, document.createTextNode(`${fix(w)}×${fix(d)}m (${fmtFeetInches(w)}×${fmtFeetInches(d)})`)),
        sv('text', { x: x + w / 2, y: z + d / 2 + 0.44, class: 'p-dim p-area' }, document.createTextNode(`${areaSqFt} sq ft · ${areaM2} m²`)));
      kids.push(g);
    });

    (doc.cameras || []).forEach((c, i) => {
      if (!Array.isArray(c.pos)) return;
      kids.push(sv('g', {
        class: `p-cam${isSel('camera', i) ? ' sel' : ''}${c.locked ? ' locked' : ''}`,
        'data-kind': 'camera', 'data-index': i,
        transform: `translate(${c.pos[0]} ${c.pos[1]}) rotate(${-(c.rot || 0)})`,
      },
        sv('path', { d: 'M0 0 L-0.55 1.1 A0.9 0.9 0 0 0 0.55 1.1 Z', class: 'cam-fov' }),
        sv('rect', { x: -0.14, y: -0.14, width: 0.28, height: 0.28, rx: 0.08 }),
        sv('circle', { cx: 0, cy: 0.09, r: 0.055, class: 'cam-lens' })));
    });

    const selectedGroup = sel.kind === 'furniture' && doc.furniture[sel.index]?.group ? doc.furniture[sel.index].group : null;

    doc.furniture.forEach((f, i) => {
      if (!Array.isArray(f.pos)) return;
      const [w, d] = footprint(f);
      const isRound = f.type === 'roundDiningSet' && Math.abs(w - d) < 0.02;
      const inSameGroup = Boolean(selectedGroup && f.group === selectedGroup && !isSel('furniture', i));
      const isMulti = multiSel.has(i) && (!isSel('furniture', i) || multiSel.size > 1);
      const labelText = f.name || (f.group ? f.group : '');
      const tintStyle = f.color ? `fill:${f.color};fill-opacity:0.46` : null;
      kids.push(sv('g', {
        class: `p-furn${isSel('furniture', i) ? ' sel' : ''}${isMulti ? ' multi-sel' : ''}${inSameGroup ? ' group-peer' : ''}${f.locked ? ' locked' : ''}`,
        'data-kind': 'furniture', 'data-index': i,
        transform: `translate(${f.pos[0]} ${f.pos[1]}) rotate(${-(f.rot || 0)})`,
      },
        isRound
          ? sv('circle', { cx: 0, cy: 0, r: w / 2, style: tintStyle })
          : sv('rect', { x: -w / 2, y: -d / 2, width: w, height: d, rx: 0.06, style: tintStyle }),
        isRound
          ? sv('circle', { cx: 0, cy: 0, r: (f.width || 1.25) / 2, fill: 'none', stroke: 'currentColor', 'stroke-width': 0.025, opacity: 0.65 })
          : f.type === 'slidingGlassDoor'
            ? sv('g', {},
                sv('line', { x1: -w * 0.46, y1: -d * 0.14, x2: w * 0.04, y2: -d * 0.14, stroke: '#93c5fd', 'stroke-width': 0.03 }),
                sv('line', { x1: -w * 0.04, y1: d * 0.14, x2: w * 0.46, y2: d * 0.14, stroke: '#bae6fd', 'stroke-width': 0.03 }))
            : null,
        // a tick marks the front of the piece
        sv('path', { d: `M${-w / 4} ${d / 2}H${w / 4}`, class: 'front' }),
        labelText ? sv('text', { x: 0, y: 0.06, class: 'p-furn-label' }, document.createTextNode(labelText)) : null));
    });

    doc.openings.forEach((o, i) => {
      kids.push(sv('line', {
        class: `p-open ${o.type || 'door'}${isSel('opening', i) ? ' sel' : ''}${o.locked ? ' locked' : ''}`, 'data-kind': 'opening', 'data-index': i,
        x1: o.from[0], y1: o.from[1], x2: o.to[0], y2: o.to[1],
      }));
    });

    doc.acs.forEach((a, i) => {
      const rot = { north: 0, east: 90, south: 180, west: 270 }[a.wall] || 0;
      kids.push(sv('g', {
        class: `p-ac${isSel('ac', i) ? ' sel' : ''}${a.locked ? ' locked' : ''}`, 'data-kind': 'ac', 'data-index': i,
        transform: `translate(${a.pos[0]} ${a.pos[1]}) rotate(${rot})`,
      }, sv('rect', { x: -0.47, y: 0.08, width: 0.94, height: 0.24, rx: 0.07 }),
        sv('path', { d: 'M-0.3 0.42v0.22M0 0.42v0.3M0.3 0.42v0.22', class: 'flow' })));
    });

    doc.lights.forEach((l, i) => {
      const g = sv('g', {
        class: `p-light ${l.type}${isSel('light', i) ? ' sel' : ''}${isLinked(l) ? ' linked' : ''}${l.disabled ? ' disabled' : ''}${l.locked ? ' locked' : ''}`,
        'data-kind': 'light', 'data-index': i,
        transform: `translate(${l.pos[0]} ${l.pos[1]}) rotate(${-(l.rot || 0)})`,
      });
      if (l.type === 'strip') {
        const len = l.length || 1;
        g.append(sv('rect', { x: -len / 2, y: -0.07, width: len, height: 0.14, rx: 0.07 }));
      } else if (l.type === 'fan') {
        g.append(
          sv('circle', { r: 0.48, class: 'halo' }),
          sv('path', { d: 'M-0.42 0H0.42M0 -0.42V0.42', stroke: 'currentColor', 'stroke-width': 0.05, 'stroke-linecap': 'round' }),
          sv('circle', { cx: 0, cy: -0.22, r: 0.12 })
        );
      } else if (l.type === 'fanBulb') {
        g.append(
          sv('circle', { r: 0.17, class: 'halo' }),
          sv('circle', { r: 0.12 })
        );
      } else {
        g.append(sv('circle', { r: 0.34, class: 'halo' }), sv('circle', { r: l.type === 'table' ? 0.13 : 0.19 }));
      }
      kids.push(g);
    });

    (doc.cameras || []).forEach((c, i) => {
      if (!Array.isArray(c.pos)) return;
      kids.push(sv('g', {
        class: `p-cam${isSel('camera', i) ? ' sel' : ''}${c.locked ? ' locked' : ''}`,
        'data-kind': 'camera', 'data-index': i,
        transform: `translate(${c.pos[0]} ${c.pos[1]}) rotate(${-(c.rot || 0)})`,
      },
        sv('path', { d: 'M0 0 L-0.55 1.1 A0.9 0.9 0 0 0 0.55 1.1 Z', class: 'cam-fov' }),
        sv('rect', { x: -0.14, y: -0.14, width: 0.28, height: 0.28, rx: 0.08 }),
        sv('circle', { cx: 0, cy: 0.09, r: 0.055, class: 'cam-lens' })));
    });

    // Smart alignment guides & distance rulers
    for (const g of activeGuides) {
      kids.push(sv('line', { x1: g.x1, y1: g.z1, x2: g.x2, y2: g.z2, class: 'p-guide' }));
    }
    for (const r of activeRulers) {
      const mx = (r.x1 + r.x2) / 2;
      const mz = (r.z1 + r.z2) / 2;
      const tagW = Math.max(1.2, r.label.length * 0.105);
      kids.push(
        sv('line', { x1: r.x1, y1: r.z1, x2: r.x2, y2: r.z2, class: 'p-ruler-line' }),
        sv('rect', { x: mx - tagW / 2, y: mz - 0.16, width: tagW, height: 0.3, rx: 0.06, class: 'p-ruler-bg' }),
        sv('text', { x: mx, y: mz + 0.05, class: 'p-ruler-label' }, document.createTextNode(r.label))
      );
    }
    if (marquee) {
      const mx = Math.min(marquee.x1, marquee.x2);
      const mz = Math.min(marquee.z1, marquee.z2);
      const mw = Math.abs(marquee.x2 - marquee.x1);
      const md = Math.abs(marquee.z2 - marquee.z1);
      kids.push(sv('rect', { x: mx, y: mz, width: mw, height: md, class: 'p-marquee' }));
    }
    if (measureLine) {
      const dist = Math.hypot(measureLine.x2 - measureLine.x1, measureLine.z2 - measureLine.z1);
      const mx = (measureLine.x1 + measureLine.x2) / 2;
      const mz = (measureLine.z1 + measureLine.z2) / 2;
      const label = `${fmtFeetInches(dist)} (${fix(dist)} m)`;
      const tagW = Math.max(1.4, label.length * 0.115);
      kids.push(
        sv('line', { x1: measureLine.x1, y1: measureLine.z1, x2: measureLine.x2, y2: measureLine.z2, class: 'p-measure-line' }),
        sv('circle', { cx: measureLine.x1, cy: measureLine.z1, r: 0.09 / Math.sqrt(zoom2D), class: 'p-measure-dot' }),
        sv('circle', { cx: measureLine.x2, cy: measureLine.z2, r: 0.09 / Math.sqrt(zoom2D), class: 'p-measure-dot' }),
        sv('rect', { x: mx - tagW / 2, y: mz - 0.19, width: tagW, height: 0.34, rx: 0.07, class: 'p-measure-bg' }),
        sv('text', { x: mx, y: mz + 0.04, class: 'p-measure-label' }, document.createTextNode(label))
      );
    }

    if (sel.kind === 'room' && doc.rooms[sel.index] && !doc.rooms[sel.index].locked) {
      const [x, z, w, d] = doc.rooms[sel.index].rect;
      kids.push(sv('circle', { cx: x + w, cy: z + d, r: 0.22 / Math.sqrt(zoom2D), class: 'p-handle', 'data-kind': 'resize', 'data-index': sel.index }));
    } else if (sel.kind === 'furniture' && doc.furniture[sel.index] && !doc.furniture[sel.index].locked) {
      const f = doc.furniture[sel.index];
      if (Array.isArray(f.pos)) {
        const [w, d] = footprint(f);
        const rad = -(f.rot || 0) * Math.PI / 180;
        const hx = f.pos[0] + (w / 2) * Math.cos(rad) - (d / 2) * Math.sin(rad);
        const hz = f.pos[1] + (w / 2) * Math.sin(rad) + (d / 2) * Math.cos(rad);
        const [ax, az] = topLeftAnchor(f);
        // Show small anchor dot on the fixed corner and draggable handle on the active resize corner
        kids.push(
          sv('circle', { cx: ax, cy: az, r: 0.09 / Math.sqrt(zoom2D), class: 'p-anchor-dot' }),
          sv('circle', { cx: hx, cy: hz, r: 0.22 / Math.sqrt(zoom2D), class: 'p-handle', 'data-kind': 'resize-furn', 'data-index': sel.index })
        );
      }
    } else if (sel.kind === 'opening' && doc.openings[sel.index] && !doc.openings[sel.index].locked) {
      const o = doc.openings[sel.index];
      kids.push(
        sv('circle', { cx: o.from[0], cy: o.from[1], r: 0.22 / Math.sqrt(zoom2D), class: 'p-handle', 'data-kind': 'resize-open-from', 'data-index': sel.index }),
        sv('circle', { cx: o.to[0], cy: o.to[1], r: 0.22 / Math.sqrt(zoom2D), class: 'p-handle', 'data-kind': 'resize-open-to', 'data-index': sel.index })
      );
    }
    plan.replaceChildren(...kids);
  }

  function planPoint(ev) {
    const pt = plan.createSVGPoint();
    pt.x = ev.clientX;
    pt.y = ev.clientY;
    const p = pt.matrixTransform(plan.getScreenCTM().inverse());
    return [p.x, p.y];
  }

  // Wheel zoom on the 2D floor plan (zooms smoothly around cursor, rAF-coalesced).
  let wheelRaf = 0;
  plan.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const [wx, wz] = planPoint(ev);
    const prevZoom = zoom2D;
    zoom2D = clamp(zoom2D * Math.exp(-ev.deltaY * 0.0016), 0.5, 6);
    if (Math.abs(zoom2D - prevZoom) < 1e-4) return;
    const b = bounds();
    const cx = (b.minX + b.maxX) / 2 + pan2D[0];
    const cz = (b.minZ + b.maxZ) / 2 + pan2D[1];
    const k = 1 - prevZoom / zoom2D;
    pan2D = [pan2D[0] + (wx - cx) * k, pan2D[1] + (wz - cz) * k];
    if (!wheelRaf) {
      wheelRaf = requestAnimationFrame(() => {
        wheelRaf = 0;
        updateZoomUI();
        renderPlan();
      });
    }
  }, { passive: false });

  // Puts an AC on the nearest wall of the room under (or nearest to) the pointer.
  function snapAC(ac, [x, z]) {
    const room = roomAt([x, z]) || doc.rooms.find((r) => r.id === ac.room);
    if (!room) return;
    const [rx, rz, rw, rd] = room.rect;
    const options = [
      ['north', Math.abs(z - rz)], ['south', Math.abs(z - (rz + rd))],
      ['west', Math.abs(x - rx)], ['east', Math.abs(x - (rx + rw))],
    ].sort((p, q) => p[1] - q[1]);
    const wall = options[0][0];
    ac.room = room.id;
    ac.wall = wall;
    const cx = fix(clamp(round(x), rx + 0.6, rx + rw - 0.6));
    const cz = fix(clamp(round(z), rz + 0.6, rz + rd - 0.6));
    ac.pos = wall === 'north' ? [cx, rz] : wall === 'south' ? [cx, fix(rz + rd)] : wall === 'west' ? [rx, cz] : [fix(rx + rw), cz];
  }

  function computeSmartGuidesAndRulers(item, idx, allowSnap = true) {
    activeGuides = [];
    activeRulers = [];
    if (!item || !Array.isArray(item.pos)) return [0, 0];
    const [w, d] = footprint(item);
    const rad = ((item.rot || 0) % 180 === 90 || (item.rot || 0) % 180 === -90);
    const halfW = (rad ? d : w) / 2;
    const halfD = (rad ? w : d) / 2;
    const cx = item.pos[0];
    const cz = item.pos[1];
    let snapDx = 0;
    let snapDz = 0;
    const SNAP_THRESH = 0.045;

    if (allowSnap) {
      let bestX = SNAP_THRESH;
      let bestZ = SNAP_THRESH;
      let guideX = null;
      let guideZ = null;
      for (let i = 0; i < doc.furniture.length; i++) {
        if (i === idx || multiSel.has(i)) continue;
        const other = doc.furniture[i];
        if (!Array.isArray(other.pos)) continue;
        const [ow, od] = footprint(other);
        const orad = ((other.rot || 0) % 180 === 90 || (other.rot || 0) % 180 === -90);
        const oHalfW = (orad ? od : ow) / 2;
        const oHalfD = (orad ? ow : od) / 2;
        const xCandidates = [
          [cx, other.pos[0]],
          [cx - halfW, other.pos[0] - oHalfW],
          [cx + halfW, other.pos[0] + oHalfW],
        ];
        for (const [mine, theirs] of xCandidates) {
          const diff = theirs - mine;
          if (Math.abs(diff) < bestX) {
            bestX = Math.abs(diff);
            snapDx = diff;
            guideX = { x1: theirs, z1: Math.min(cz, other.pos[1]) - 0.8, x2: theirs, z2: Math.max(cz, other.pos[1]) + 0.8 };
          }
        }
        const zCandidates = [
          [cz, other.pos[1]],
          [cz - halfD, other.pos[1] - oHalfD],
          [cz + halfD, other.pos[1] + oHalfD],
        ];
        for (const [mine, theirs] of zCandidates) {
          const diff = theirs - mine;
          if (Math.abs(diff) < bestZ) {
            bestZ = Math.abs(diff);
            snapDz = diff;
            guideZ = { x1: Math.min(cx, other.pos[0]) - 0.8, z1: theirs, x2: Math.max(cx, other.pos[0]) + 0.8, z2: theirs };
          }
        }
      }
      if (guideX) activeGuides.push(guideX);
      if (guideZ) activeGuides.push(guideZ);
    }

    const fx = fix(cx + snapDx);
    const fz = fix(cz + snapDz);
    const rm = roomAt([fx, fz]);
    if (rm) {
      const [rx, rz, rw, rd] = rm.rect;
      const distWest = fix((fx - halfW) - rx);
      const distEast = fix((rx + rw) - (fx + halfW));
      const distNorth = fix((fz - halfD) - rz);
      const distSouth = fix((rz + rd) - (fz + halfD));
      if (distWest >= 0.05 && distWest <= distEast) {
        activeRulers.push({ x1: rx, z1: fz, x2: fx - halfW, z2: fz, label: fmtDual(distWest) });
      } else if (distEast >= 0.05) {
        activeRulers.push({ x1: fx + halfW, z1: fz, x2: rx + rw, z2: fz, label: fmtDual(distEast) });
      }
      if (distNorth >= 0.05 && distNorth <= distSouth) {
        activeRulers.push({ x1: fx, z1: rz, x2: fx, z2: fz - halfD, label: fmtDual(distNorth) });
      } else if (distSouth >= 0.05) {
        activeRulers.push({ x1: fx, z1: fz + halfD, x2: fx, z2: rz + rd, label: fmtDual(distSouth) });
      }
    }
    return [snapDx, snapDz];
  }

  let drag = null;
  const planFingers = new Map();
  let planPinch = null;
  const planSpread = () => {
    const [a, b] = [...planFingers.values()];
    return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  };
  const planMidpoint = () => {
    const [a, b] = [...planFingers.values()];
    return [(a.x + b.x) / 2, (a.y + b.y) / 2];
  };

  plan.addEventListener('pointerdown', (ev) => {
    const el = ev.target.closest('[data-kind]');
    const kind = el?.dataset.kind;
    plan.setPointerCapture(ev.pointerId);
    planFingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (planFingers.size === 2) {
      planPinch = {
        spread: planSpread(),
        zoom: zoom2D,
        mid: planMidpoint(),
        panStart: [...pan2D],
      };
      drag = null;
      return;
    }
    if (planFingers.size > 2) return;

    // Interactive Tape Measure tool
    if (measureMode && ev.button === 0 && !spaceDown) {
      const [sx, sz] = planPoint(ev);
      measureLine = { x1: fix(round(sx, 0.05)), z1: fix(round(sz, 0.05)), x2: fix(round(sx, 0.05)), z2: fix(round(sz, 0.05)) };
      drag = { kind: 'measure', start: [sx, sz], moved: false };
      renderPlan();
      return;
    }

    // Shift + Drag (or Touch Box-Select Mode) starts marquee box multi-selection
    if ((ev.shiftKey || boxSelectMode) && (!kind || kind === 'none' || boxSelectMode) && ev.button === 0 && !spaceDown) {
      const [sx, sz] = planPoint(ev);
      marquee = { x1: sx, z1: sz, x2: sx, z2: sz };
      drag = { kind: 'marquee', start: [sx, sz], moved: false };
      renderPlan();
      return;
    }

    // Panning 2D view when dragging empty background, middle-clicking, or holding Space.
    if (ev.button === 1 || spaceDown || !kind || kind === 'none') {
      drag = {
        kind: 'pan',
        clientStart: [ev.clientX, ev.clientY],
        panStart: [...pan2D],
        moved: false,
      };
      return;
    }

    const index = Number(el.dataset.index);
    const start = planPoint(ev);
    if (kind === 'resize') {
      if (doc.rooms[index]?.locked) { toast('Room is locked — unlock it first', true); return; }
      drag = { kind, index, start, rect: [...doc.rooms[index].rect] };
      return;
    }
    if (kind === 'resize-furn') {
      const f = doc.furniture[index];
      if (f?.locked) { toast('Furniture is locked — unlock it first', true); return; }
      drag = { kind, index, start, anchor: topLeftAnchor(f), moved: false };
      return;
    }
    if (kind === 'resize-open-from' || kind === 'resize-open-to') {
      const o = doc.openings[index];
      if (o?.locked) { toast('Opening is locked — unlock it first', true); return; }
      drag = { kind, index, start, from: [...o.from], to: [...o.to], moved: false };
      return;
    }
    if (kind === 'furniture' && ev.shiftKey) {
      if (multiSel.has(index)) multiSel.delete(index);
      else multiSel.add(index);
      if (multiSel.size > 1) select({ kind: 'multi-furniture' }, { keepMulti: true });
      else if (multiSel.size === 1) select({ kind: 'furniture', index: [...multiSel][0] });
      else select({ kind: 'home' });
      return;
    }
    if (kind === 'furniture' && multiSel.size > 1 && multiSel.has(index)) {
      // Keep multi-selection intact so user can drag all selected items together
    } else if (!isSel(kind, index)) {
      select({ kind, index });
    }
    const item = doc[KEYS[kind]][index];
    if (item?.locked) {
      toast(`"${item.name || item.type || item.id}" is locked in place`, false);
      return;
    }
    drag = { kind, index, start, moved: false };
    if (kind === 'room') {
      const [x, z, w, d] = item.rect;
      const inside = ([px, pz]) => px >= x - 1e-6 && px <= x + w + 1e-6 && pz >= z - 1e-6 && pz <= z + d + 1e-6;
      drag.rect = [...item.rect];
      // Everything standing in the room travels with it (unless locked).
      drag.riders = [
        ...doc.lights.filter((l) => l.room === item.id && !l.locked).map((o) => ({ o, pos: [...o.pos] })),
        ...doc.acs.filter((a) => a.room === item.id && !a.locked).map((o) => ({ o, pos: [...o.pos] })),
        ...doc.furniture.filter((f) => !f.locked && Array.isArray(f.pos) && inside(f.pos)).map((o) => ({ o, pos: [...o.pos] })),
      ];
      drag.openings = doc.openings.filter((o) => !o.locked && inside(o.from) && inside(o.to)).map((o) => ({ o, from: [...o.from], to: [...o.to] }));
    } else if (kind === 'opening') {
      drag.from = [...item.from];
      drag.to = [...item.to];
    } else {
      drag.pos = [...item.pos];
      if (kind === 'light' && item.type === 'fan') {
        drag.riders = doc.lights
          .filter((l) => l !== item && l.room === item.room && l.type === 'fanBulb' && !l.locked)
          .map((o) => ({ o, pos: [...o.pos] }));
      } else if (kind === 'furniture') {
        const riderSet = new Set();
        if (multiSel.size > 1 && multiSel.has(index)) {
          for (const mi of multiSel) {
            const mf = doc.furniture[mi];
            if (mf && mf !== item && !mf.locked && Array.isArray(mf.pos)) riderSet.add(mf);
          }
        }
        if (item.group && groupMove && !ev.altKey) {
          for (const gf of doc.furniture) {
            if (gf !== item && gf.group === item.group && !gf.locked && Array.isArray(gf.pos)) riderSet.add(gf);
          }
        }
        drag.riders = [...riderSet].map((o) => ({ o, pos: [...o.pos] }));
      }
    }
  });

  plan.addEventListener('pointermove', (ev) => {
    if (planFingers.has(ev.pointerId)) {
      planFingers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    }
    if (planPinch && planFingers.size >= 2) {
      zoom2D = clamp(planPinch.zoom * (planSpread() / planPinch.spread), 0.5, 6);
      const mid = planMidpoint();
      const ctm = plan.getScreenCTM();
      if (ctm) {
        pan2D = [
          planPinch.panStart[0] - (mid[0] - planPinch.mid[0]) / ctm.a,
          planPinch.panStart[1] - (mid[1] - planPinch.mid[1]) / ctm.d,
        ];
      }
      updateZoomUI();
      renderPlan();
      return;
    }
    if (!drag) return;
    if (drag.kind === 'measure') {
      const [px, pz] = planPoint(ev);
      measureLine = {
        x1: measureLine.x1,
        z1: measureLine.z1,
        x2: fix(round(px, 0.05)),
        z2: fix(round(pz, 0.05)),
      };
      drag.moved = true;
      renderPlan();
      return;
    }
    if (drag.kind === 'marquee') {
      const [px, pz] = planPoint(ev);
      marquee = { x1: drag.start[0], z1: drag.start[1], x2: px, z2: pz };
      drag.moved = true;
      const minX = Math.min(marquee.x1, marquee.x2);
      const maxX = Math.max(marquee.x1, marquee.x2);
      const minZ = Math.min(marquee.z1, marquee.z2);
      const maxZ = Math.max(marquee.z1, marquee.z2);
      multiSel.clear();
      doc.furniture.forEach((f, idx) => {
        if (!Array.isArray(f.pos)) return;
        if (f.pos[0] >= minX && f.pos[0] <= maxX && f.pos[1] >= minZ && f.pos[1] <= maxZ) {
          multiSel.add(idx);
        }
      });
      renderPlan();
      return;
    }
    if (drag.kind === 'pan') {
      const dxPx = ev.clientX - drag.clientStart[0];
      const dyPx = ev.clientY - drag.clientStart[1];
      if (!drag.moved && Math.hypot(dxPx, dyPx) > 4) drag.moved = true;
      if (drag.moved) {
        const ctm = plan.getScreenCTM();
        if (ctm) {
          pan2D = [drag.panStart[0] - dxPx / ctm.a, drag.panStart[1] - dyPx / ctm.d];
          renderPlan();
        }
      }
      return;
    }
    const [px, pz] = planPoint(ev);
    const dx = round(px - drag.start[0]);
    const dz = round(pz - drag.start[1]);
    if (!drag.moved && !dx && !dz) return;
    if (!drag.moved) { drag.moved = true; snapshot(); }
    const item = drag.kind === 'resize' ? doc.rooms[drag.index]
      : drag.kind === 'resize-furn' ? doc.furniture[drag.index]
        : (drag.kind === 'resize-open-from' || drag.kind === 'resize-open-to') ? doc.openings[drag.index]
          : doc[KEYS[drag.kind]][drag.index];

    if (drag.kind === 'resize') {
      item.rect[2] = fix(Math.max(1, round(drag.rect[2] + px - drag.start[0], 0.1)));
      item.rect[3] = fix(Math.max(1, round(drag.rect[3] + pz - drag.start[1], 0.1)));
    } else if (drag.kind === 'resize-furn') {
      // One-sided resize: keep drag.anchor (top-left corner) fixed and move only the opposite corner!
      const rad = -(item.rot || 0) * Math.PI / 180;
      const vx = px - drag.anchor[0];
      const vz = pz - drag.anchor[1];
      const localW = vx * Math.cos(-rad) - vz * Math.sin(-rad);
      const localD = vx * Math.sin(-rad) + vz * Math.cos(-rad);
      const newW = fix(clamp(round(localW, 0.05), 0.25, 10));
      const newD = fix(clamp(round(localD, 0.05), 0.25, 10));
      resizeFurnitureOneSide(item, newW, newD, drag.anchor);
      computeSmartGuidesAndRulers(item, drag.index, false);
      activeRulers.push({
        x1: drag.anchor[0],
        z1: drag.anchor[1],
        x2: item.pos[0],
        z2: item.pos[1],
        label: `${fmtDual(newW)} × ${fmtDual(newD)}`,
      });
    } else if (drag.kind === 'resize-open-from' || drag.kind === 'resize-open-to') {
      const alongX = Math.abs(drag.from[1] - drag.to[1]) < 1e-4;
      const endKey = drag.kind === 'resize-open-from' ? 'from' : 'to';
      const otherKey = endKey === 'from' ? 'to' : 'from';
      if (alongX) {
        const nx = fix(round(px, 0.05));
        if (Math.abs(nx - item[otherKey][0]) >= 0.2) item[endKey] = [nx, drag.from[1]];
      } else {
        const nz = fix(round(pz, 0.05));
        if (Math.abs(nz - item[otherKey][1]) >= 0.2) item[endKey] = [drag.from[0], nz];
      }
    } else if (drag.kind === 'room') {
      const mx = round(px - drag.start[0], 0.1);
      const mz = round(pz - drag.start[1], 0.1);
      item.rect[0] = fix(drag.rect[0] + mx);
      item.rect[1] = fix(drag.rect[1] + mz);
      for (const r of drag.riders) r.o.pos = [fix(r.pos[0] + mx), fix(r.pos[1] + mz)];
      for (const r of drag.openings) {
        r.o.from = [fix(r.from[0] + mx), fix(r.from[1] + mz)];
        r.o.to = [fix(r.to[0] + mx), fix(r.to[1] + mz)];
      }
    } else if (drag.kind === 'opening') {
      item.from = [fix(drag.from[0] + dx), fix(drag.from[1] + dz)];
      item.to = [fix(drag.to[0] + dx), fix(drag.to[1] + dz)];
    } else if (drag.kind === 'ac') {
      snapAC(item, [px, pz]);
    } else {
      item.pos = [fix(drag.pos[0] + dx), fix(drag.pos[1] + dz)];
      let snapDx = 0;
      let snapDz = 0;
      if (drag.kind === 'furniture') {
        [snapDx, snapDz] = computeSmartGuidesAndRulers(item, drag.index, !ev.altKey);
        if (snapDx || snapDz) {
          item.pos = [fix(item.pos[0] + snapDx), fix(item.pos[1] + snapDz)];
        }
      }
      if (drag.kind === 'light') {
        const room = roomAt(item.pos);
        if (room) item.room = room.id;
      }
      if (drag.riders) {
        for (const r of drag.riders) {
          r.o.pos = [fix(r.pos[0] + dx + snapDx), fix(r.pos[1] + dz + snapDz)];
          if (drag.kind === 'light') {
            const room = roomAt(item.pos);
            if (room) r.o.room = room.id;
          }
        }
      }
    }
    touch();
  });

  const endDrag = (ev) => {
    if (ev?.pointerId != null) planFingers.delete(ev.pointerId);
    if (planPinch) {
      if (!planFingers.size) planPinch = null;
      return;
    }
    if (drag?.kind === 'marquee') {
      marquee = null;
      if (multiSel.size > 1) {
        select({ kind: 'multi-furniture' }, { keepMulti: true });
        toast(`Selected ${multiSel.size} furniture items`);
      } else if (multiSel.size === 1) {
        select({ kind: 'furniture', index: [...multiSel][0] });
      } else {
        renderPlan();
      }
    } else if (drag?.kind === 'pan' && !drag.moved) {
      select({ kind: 'home' });
    }
    if (activeGuides.length || activeRulers.length) {
      activeGuides = [];
      activeRulers = [];
      renderPlan();
    }
    drag = null;
    lastSnapshotKey = null;
  };
  plan.addEventListener('pointerup', endDrag);
  plan.addEventListener('pointercancel', endDrag);

  /* ---------- inspector ---------- */

  function bind(label, input, { get, set, parse = (v) => v, event = 'input' }) {
    const v = get();
    if (input.type === 'checkbox') input.checked = Boolean(v);
    else input.value = v ?? '';
    input.addEventListener(event, () => {
      const raw = input.type === 'checkbox' ? input.checked : input.value;
      const next = parse(raw);
      if (next === undefined) return;
      snapshot(label + sel.kind + sel.index);
      set(next);
      touch({ inspector: event === 'change' });
    });
    return h('label.field', h('span', label), input);
  }

  const number = (step = 0.05) => h('input', { type: 'number', step, inputmode: 'decimal' });
  const parseNum = (v) => (v === '' || Number.isNaN(Number(v)) ? undefined : Number(v));
  const text = () => h('input', { type: 'text', spellcheck: 'false' });
  const choice = (options) => h('select', options.map((o) => (Array.isArray(o) ? h('option', { value: o[0] }, o[1]) : h('option', { value: o }, o))));

  const prop = (obj, key, fallback) => ({ get: () => obj[key] ?? fallback, set: (v) => { obj[key] = v; } });
  const at = (obj, key, i) => ({ get: () => obj[key][i], set: (v) => { obj[key][i] = v; } });
  const optional = (obj, key) => ({
    get: () => obj[key] ?? '',
    set: (v) => { if (v === '' || v == null) delete obj[key]; else obj[key] = v; },
  });
  const optNum = (v) => (v === '' ? '' : Number.isNaN(Number(v)) ? undefined : Number(v));

  const row = (...fields) => h('div.fields', fields);
  const section = (title, ...nodes) => h('section.block', h('h3', title), nodes);

  const linkHooks = { snapshot: () => snapshot(), changed: (note) => { touch(); if (note) toast(note); } };

  function lockBanner(item, label) {
    return h(`button.lock-banner${item.locked ? '.locked' : ''}`, {
      onclick: () => {
        snapshot();
        item.locked = !item.locked;
        touch();
      },
    },
      icon(item.locked ? 'lock' : 'unlock', 15, 2.2),
      h('span', item.locked ? `${label} is locked in place (click to unlock)` : `Lock ${label.toLowerCase()} in place`));
  }

  function renderInspector() {
    const kind = sel.kind;
    const item = sel.index != null ? doc[KEYS[kind]]?.[sel.index] : null;
    const nodes = [];
    const head = (title, sub) => nodes.push(h('div.insp-head', h('h2', title), sub ? h('span', sub) : null));

    if (kind === 'home') {
      const totalM2 = doc.rooms.reduce((acc, r) => acc + (r.rect[2] * r.rect[3]), 0);
      const totalSqFt = Math.round(totalM2 * 10.7639);
      head('Home', `Total Area: ${totalSqFt} sq ft (${totalM2.toFixed(1)} m²) across ${doc.rooms.length} rooms`);
      doc.camera ||= { azimuth: 34, elevation: 47 };
      const u = doc.underlay || null;
      const uploadBlueprint = () => {
        const inp = h('input', { type: 'file', accept: 'image/*' });
        inp.addEventListener('change', () => {
          const file = inp.files?.[0];
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => {
            const img = new Image();
            img.onload = () => {
              snapshot('underlay-upload');
              const aspect = img.height / Math.max(1, img.width);
              const b = bounds();
              const defW = Math.max(6, fix(b.maxX - b.minX));
              doc.underlay = {
                url: String(reader.result),
                x: fix(b.minX),
                z: fix(b.minZ),
                width: defW,
                height: fix(defW * aspect),
                opacity: 0.42,
                visible: true,
              };
              touch();
              toast('Blueprint underlay image loaded');
            };
            img.src = String(reader.result);
          };
          reader.readAsDataURL(file);
        });
        inp.click();
      };

      nodes.push(section('Building',
        row(bind('Wall height, m', number(0.1), { ...prop(doc, 'wallHeight', 2.6), parse: parseNum }),
          bind('Inner walls shown, m', number(0.05), { ...prop(doc, 'interiorWallHeight', 1.25), parse: parseNum })),
        bind('Outdoor temperature, °C', number(1), { ...prop(doc, 'outdoorTemp', 27), parse: parseNum })),
      section('Blueprint / Floor Plan Image Underlay',
        h('div.fields',
          h('button.btn', { onclick: uploadBlueprint }, icon('image', 13), u?.url ? 'Replace Blueprint Image…' : 'Upload Blueprint Image…'),
          u?.url ? h('button.btn', {
            onclick: () => {
              snapshot('underlay-toggle');
              doc.underlay.visible = doc.underlay.visible === false;
              touch();
            },
          }, u.visible === false ? 'Show Underlay' : 'Hide Underlay') : null,
          u?.url ? h('button.btn', {
            onclick: () => {
              snapshot('underlay-clear');
              delete doc.underlay;
              touch();
              toast('Blueprint underlay removed');
            },
          }, 'Clear') : null),
        u?.url ? row(
          bind('Origin X, m', number(0.1), { ...prop(doc.underlay, 'x', 0), parse: parseNum }),
          bind('Origin Z, m', number(0.1), { ...prop(doc.underlay, 'z', 0), parse: parseNum })
        ) : null,
        u?.url ? row(
          bind('Width, m', number(0.25), {
            get: () => fix(doc.underlay.width ?? 12),
            set: (nextW) => {
              const ratio = (doc.underlay.height || 9) / Math.max(0.1, doc.underlay.width || 12);
              doc.underlay.width = fix(nextW);
              doc.underlay.height = fix(nextW * ratio);
            },
            parse: parseNum,
          }),
          bind('Opacity (0.05–0.95)', number(0.05), { ...prop(doc.underlay, 'opacity', 0.42), parse: parseNum })
        ) : null,
        h('p.note', 'Upload a screenshot or architectural floor plan to trace your exact room walls and furniture positions to scale.')),
      section('Default camera',
        row(bind('Azimuth, °', number(1), { ...prop(doc.camera, 'azimuth', 34), parse: parseNum }),
          bind('Elevation, °', number(1), { ...prop(doc.camera, 'elevation', 47), parse: parseNum })),
        h('p.note', 'Walls facing the camera are cut away, so the azimuth decides which side of the home is open.')),
      section('Keyboard shortcuts',
        h('p.note', '• Shift+Drag on empty canvas: Box multi-select furniture\n• Ctrl+C / Ctrl+V: Copy & paste selected furniture (Shift+Ctrl+C copies whole group)\n• Ctrl+Z / Ctrl+Y: Undo & Redo\n• Mouse Wheel: Zoom 2D plan in & out\n• Drag empty canvas / Space+Drag: Pan 2D plan')));
    } else if (kind === 'backups') {
      nodes.push(h('button.back-link', { onclick: () => select({ kind: 'home' }) }, icon('back', 14, 2.2), 'Back to 2D Floor Plan'));
      head('Plan Backups', 'Automatic snapshots created every time you save');
      if (!backupsState.list && !backupsState.busy) {
        backupsState.busy = true;
        call('plan.backups').then((r) => {
          backupsState.list = r?.backups || [];
          backupsState.busy = false;
          if (sel.kind === 'backups') renderInspector();
        }).catch((e) => {
          backupsState.error = e.message;
          backupsState.busy = false;
          if (sel.kind === 'backups') renderInspector();
        });
      }
      if (backupsState.busy) {
        nodes.push(h('p.note', 'Loading saved snapshots…'));
      } else if (backupsState.error) {
        nodes.push(h('p.note.bad', backupsState.error));
      } else if (!backupsState.list?.length) {
        nodes.push(section('Snapshots', h('p.note', 'No snapshot backups yet. Every time you click “Save & apply”, the previous plan is automatically archived here.')));
      } else {
        nodes.push(section(`Saved Snapshots (${backupsState.list.length})`,
          h('div.backup-list', backupsState.list.map((b) => h('div.backup-row',
            h('div.backup-meta',
              h('b', new Date(b.mtime).toLocaleString()),
              h('span', `${b.filename} · ${(b.size / 1024).toFixed(1)} KB`)),
            h('button.btn', {
              onclick: async () => {
                try {
                  const res = await call('plan.restore', { filename: b.filename });
                  if (res?.config) {
                    snapshot('restore-backup');
                    doc = res.config;
                    for (const key of Object.values(KEYS)) doc[key] ||= [];
                    nameInput.value = doc.name || 'Home';
                    dirty = false;
                    backupsState.list = null;
                    touch();
                    toast(`Restored snapshot from ${new Date(b.mtime).toLocaleTimeString()}`);
                  }
                } catch (err) {
                  toast(err.message || 'Restore failed', true);
                }
              },
            }, 'Restore'))))));
      }
    } else if (kind === 'multi-furniture') {
      const indices = [...multiSel].filter((i) => doc.furniture[i]);
      const items = indices.map((i) => doc.furniture[i]);
      head(`${items.length} Furniture Items`, 'Multi-selection batch actions');
      const existingGroups = [...new Set(doc.furniture.map((f) => (f.group || '').trim()).filter(Boolean))];
      const commonGroup = items.every((f) => (f.group || '') === (items[0]?.group || '')) ? (items[0]?.group || '') : '';
      const groupInput = h('input', { type: 'text', value: commonGroup, placeholder: 'Assign group name to all selected…' });
      const applyGroupBtn = h('button.btn.primary', {
        onclick: () => {
          snapshot('multi-group');
          const val = groupInput.value.trim();
          for (const f of items) {
            if (val) f.group = val;
            else delete f.group;
          }
          touch();
          toast(val ? `Assigned ${items.length} items to group "${val}"` : `Cleared group on ${items.length} items`);
        },
      }, 'Apply Group');
      const allLocked = items.every((f) => f.locked);
      nodes.push(
        section('Batch Grouping',
          h('label.field', h('span', 'Group name for all selected'), groupInput),
          existingGroups.length ? h('div.seasonal-presets', existingGroups.map((g) => h('button.seasonal-chip', {
            onclick: () => { groupInput.value = g; applyGroupBtn.click(); },
          }, g))) : null,
          applyGroupBtn),
        section('Batch Material & Color Tinting',
          h('div.furn-swatches',
            ...FURNITURE_SWATCHES.map(([hex, label]) => h('button.furn-swatch', {
              style: { background: hex },
              title: `Tint all ${items.length} items: ${label} (${hex})`,
              onclick: () => {
                snapshot('multi-color');
                for (const f of items) f.color = hex;
                touch();
              },
            })),
            h('button.btn', {
              onclick: () => {
                snapshot('multi-color-clear');
                for (const f of items) delete f.color;
                touch();
              },
            }, 'Reset default colors'))),
        section('Batch Actions',
          h('div.fields',
            h('button.btn', {
              onclick: () => {
                snapshot('multi-lock');
                for (const f of items) f.locked = !allLocked;
                touch();
              },
            }, icon(allLocked ? 'unlock' : 'lock', 13), allLocked ? 'Unlock All' : 'Lock All'),
            h('button.btn', {
              onclick: () => { copySelectedFurniture(false); pasteClipboard(); },
            }, icon('copy', 13), 'Duplicate All'),
            h('button.btn', {
              onclick: () => {
                snapshot('multi-delete');
                const sorted = [...indices].sort((a, b) => b - a);
                for (const idx of sorted) doc.furniture.splice(idx, 1);
                multiSel.clear();
                select({ kind: 'home' });
                touch();
                toast(`Deleted ${sorted.length} furniture items`);
              },
            }, icon('trash', 13), 'Delete All')))
      );
    } else if (kind === 'connections') {
      nodes.push(h('button.back-link', { onclick: () => select({ kind: 'home' }) }, icon('back', 14, 2.2), 'Back to 2D Floor Plan'));
      head('Connections', 'Where your real lamps and air conditioners live');
      nodes.push(...links.overview());
    } else if (kind === 'service') {
      nodes.push(h('button.back-link', { onclick: () => { links.stopPairing(); select({ kind: 'connections' }); } }, icon('back', 14, 2.2), 'Connections'));
      nodes.push(h('div.insp-head.svc-head', links.tile(sel.service, 40),
        h('div', h('h2', links.title(sel.service)), h('span', links.blurb(sel.service)))));
      nodes.push(...[links.detail(sel.service, tuyaPanel)].flat());
    } else if (!item) {
      head('Nothing selected');
    } else if (kind === 'room') {
      const rAreaM2 = (item.rect[2] * item.rect[3]).toFixed(1);
      const rAreaSqFt = Math.round(item.rect[2] * item.rect[3] * 10.7639);
      head(item.name || item.id, `id: ${item.id} · ${rAreaSqFt} sq ft (${rAreaM2} m²)`);
      const WALL_SWATCHES = [
        ['#ded9d0', 'Default Alabaster'],
        ['#b8c7be', 'Sage Mist'],
        ['#d8c9b4', 'Warm Sand'],
        ['#2c3b52', 'Navy Accent'],
        ['#c27d63', 'Terracotta Clay'],
        ['#3c4046', 'Charcoal Loft'],
        ['#dec4c6', 'Soft Blush'],
        ['#9fb6c6', 'Sky Slate'],
      ];
      const wallColorPicker = h('input', {
        type: 'color',
        value: /^#[0-9a-fA-F]{6}$/.test(item.wallColor || '') ? item.wallColor : '#ded9d0',
        oninput: (e) => {
          snapshot(`room-wall-${sel.index}`);
          item.wallColor = e.target.value;
          touch({ inspector: false });
        },
      });
      nodes.push(
        lockBanner(item, 'Room'),
        section('Room & Wall Paint',
          bind('Name', text(), prop(item, 'name', '')),
          bind('Floor', choice(FLOOR_KINDS), { ...prop(item, 'floor', 'oak'), event: 'change' }),
          h('label.field', h('span', 'Interior wall paint color'),
            h('div.color-picker-row',
              wallColorPicker,
              bind('', text(), optional(item, 'wallColor')).lastChild,
              item.wallColor ? h('button.btn', {
                title: 'Reset to default Alabaster wall paint',
                onclick: () => { snapshot(); delete item.wallColor; touch(); },
              }, 'Reset') : null)),
          h('div.furn-swatches',
            ...WALL_SWATCHES.map(([hex, label]) => h(`button.furn-swatch${(item.wallColor || '#ded9d0').toLowerCase() === hex ? '.active' : ''}`, {
              style: { background: hex },
              title: `${label} (${hex})`,
              onclick: () => {
                snapshot();
                if (hex === '#ded9d0') delete item.wallColor;
                else item.wallColor = hex;
                touch();
              },
            }))),
          h('div.checks',
            bind('Keep walls full height (upper cabinets / garage)', h('input', { type: 'checkbox' }), { ...prop(item, 'fullWalls', false), event: 'change' }),
            bind('Outdoor zone (patio / deck / yard — no outer walls)', h('input', { type: 'checkbox' }), { ...prop(item, 'outdoor', false), event: 'change' })),
          h('p.note', 'Customizes interior wall paint, full-height walls behind cabinets, or wall-less outdoor spaces.')),
        section('Position & size, m',
          row(bind('X', number(0.1), { ...at(item, 'rect', 0), parse: parseNum }), bind('Z', number(0.1), { ...at(item, 'rect', 1), parse: parseNum })),
          row(bind('Width', number(0.1), { ...at(item, 'rect', 2), parse: parseNum }), bind('Depth', number(0.1), { ...at(item, 'rect', 3), parse: parseNum })),
          h('p.note', `Dimensions: ${fmtDual(item.rect[2])} × ${fmtDual(item.rect[3])}. Rooms that share an edge get an interior wall there.`)));
    } else if (kind === 'light') {
      head(item.name || item.id, `id: ${item.id}`);
      item.capabilities ||= [];
      const cap = (name) => ({
        get: () => item.capabilities.includes(name),
        set: (on) => { item.capabilities = item.capabilities.filter((c) => c !== name); if (on) item.capabilities.push(name); },
      });
      const inSeason = isWithinSeasonalWindow(item.seasonalFrom, item.seasonalTo);
      const setSeasonPreset = (from, to) => {
        snapshot('light-season');
        if (!from || !to) {
          delete item.seasonalFrom;
          delete item.seasonalTo;
        } else {
          item.seasonalFrom = from;
          item.seasonalTo = to;
          delete item.disabled;
        }
        touch();
      };
      nodes.push(
        lockBanner(item, 'Light'),
        section('Seasonal / Map Visibility',
          h(`button.disable-banner${item.disabled ? '.disabled' : ''}`, {
            onclick: () => {
              snapshot();
              item.disabled = !item.disabled;
              touch();
              toast(item.disabled ? `"${item.name}" disabled — hidden from active 3D map & controls` : `"${item.name}" enabled on 3D map & controls`);
            },
          },
            icon(item.disabled ? 'eyeOff' : 'eye', 16, 2.2),
            h('div',
              h('b', item.disabled ? 'Disabled (Hidden from 3D Map & Controls)' : 'Enabled (Shown on 3D Map & Controls)'),
              h('span', item.disabled
                ? 'Click to re-enable. Device link & position are saved for when you bring this light back out.'
                : 'Click to disable manually, or set an automatic seasonal active window below.'))
          ),
          h('div.seasonal-presets',
            h(`button.seasonal-chip${!item.seasonalFrom && !item.seasonalTo ? '.active' : ''}`, {
              onclick: () => setSeasonPreset('', ''),
            }, 'Always Year-Round'),
            h(`button.seasonal-chip${item.seasonalFrom === '11-25' && item.seasonalTo === '01-06' ? '.active' : ''}`, {
              onclick: () => setSeasonPreset('11-25', '01-06'),
            }, 'Christmas (Nov 25 – Jan 6)'),
            h(`button.seasonal-chip${item.seasonalFrom === '10-01' && item.seasonalTo === '11-02' ? '.active' : ''}`, {
              onclick: () => setSeasonPreset('10-01', '11-02'),
            }, 'Halloween (Oct 1 – Nov 2)'),
            h(`button.seasonal-chip${item.seasonalFrom === '05-01' && item.seasonalTo === '09-30' ? '.active' : ''}`, {
              onclick: () => setSeasonPreset('05-01', '09-30'),
            }, 'Summer (May 1 – Sep 30)')
          ),
          row(
            bind('Active from (MM-DD)', h('input', { type: 'text', placeholder: 'e.g. 11-25' }), optional(item, 'seasonalFrom')),
            bind('Active until (MM-DD)', h('input', { type: 'text', placeholder: 'e.g. 01-06' }), optional(item, 'seasonalTo'))
          ),
          (item.seasonalFrom && item.seasonalTo)
            ? h('p.note', inSeason
              ? `Currently IN SEASON (${item.seasonalFrom} → ${item.seasonalTo}): shown on the live 3D map.`
              : `Currently OFF-SEASON (${item.seasonalFrom} → ${item.seasonalTo}): automatically hidden on the live 3D map until ${item.seasonalFrom}.`)
            : null),
        section('Light',
          bind('Name', text(), prop(item, 'name', '')),
          row(bind('Room', choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
            bind('Fixture', choice(LIGHT_KINDS), { ...prop(item, 'type'), event: 'change' })),
          bind('Power rating, Watts (for Live Energy Monitor)', number(1), { ...optional(item, 'watts'), parse: optNum })),
        section('Position, m',
          row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum })),
          row(bind('Height (auto if empty)', number(), { ...optional(item, 'y'), parse: optNum }),
            bind('Rotation, °', number(15), { ...prop(item, 'rot', 0), parse: parseNum })),
          item.type === 'strip' ? bind('Strip length, m', number(0.1), { ...prop(item, 'length', 1), parse: parseNum }) : null),
        section('What it can do',
          h('div.checks',
            bind('Dimming', h('input', { type: 'checkbox' }), { ...cap('brightness'), event: 'change' }),
            bind('White temperature', h('input', { type: 'checkbox' }), { ...cap('temp'), event: 'change' }),
            bind('Colour', h('input', { type: 'checkbox' }), { ...cap('color'), event: 'change' })),
          h('p.note', 'Leave all three off for a lamp on a plain smart plug: it is then a simple on/off switch.')),
        (item.type === 'fan' || item.type === 'fanBulb') ? (() => {
          const fanItem = item.type === 'fan' ? item : doc.lights.find((l) => l.room === item.room && l.type === 'fan');
          const fanBulbs = doc.lights.filter((l) => l.room === item.room && (l.type === 'fan' || l.type === 'fanBulb'));
          const snapBulbs = () => {
            if (!fanItem) return;
            snapshot('snap-fan-bulbs');
            const [cx, cz] = fanItem.pos;
            const extras = doc.lights.filter((l) => l !== fanItem && l.room === fanItem.room && l.type === 'fanBulb');
            const offsets = [[-0.19, 0.11], [0.19, 0.11]];
            extras.slice(0, 2).forEach((b, idx) => {
              b.pos = [fix(cx + offsets[idx][0]), fix(cz + offsets[idx][1])];
            });
            touch();
            toast('Snapped 3 bulbs to ceiling fan sockets');
          };
          return section('Ceiling Fan · 3 Bulb Sockets',
            h('p.note', 'Socket 1 is on the "fan" fixture; Sockets 2 & 3 use "fanBulb" fixtures in the same room so all 3 smart bulbs can be linked and controlled individually.'),
            h('div.devices-list', fanBulbs.map((b, idx) => {
              const bIdx = doc.lights.indexOf(b);
              return h('div.device',
                h(`span.dot${isLinked(b) ? '.on' : ''}`),
                h('div', h('b', `Bulb ${idx + 1}: ${b.name}`), h('span', `${b.type} · [${b.pos[0]}, ${b.pos[1]}]`)),
                b === item
                  ? h('span.pill.on', 'Selected')
                  : h('button.btn', { onclick: () => select({ kind: 'light', index: bIdx }) }, 'Select'));
            })),
            fanItem ? h('button.btn', { onclick: snapBulbs }, 'Snap 3 bulbs to fan center') : null
          );
        })() : null,
        links.deviceSection(item, 'light', linkHooks));
    } else if (kind === 'ac') {
      head(item.name || item.id, `id: ${item.id}`);
      nodes.push(
        lockBanner(item, 'Air conditioner'),
        section('Air conditioner',
          bind('Name', text(), prop(item, 'name', '')),
          row(bind('Room', choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
            bind('Mounted on wall', choice(WALLS), { ...prop(item, 'wall', 'north'), event: 'change' }))),
        section('Position, m',
          row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum })),
          row(bind('Height', number(), { ...prop(item, 'y', 2.2), parse: parseNum }),
            bind('Min / max °C', text(), {
              get: () => `${item.min ?? 16}-${item.max ?? 30}`,
              set: ([a, b]) => { item.min = a; item.max = b; },
              parse: (v) => { const m = /^(\d+)\s*-\s*(\d+)$/.exec(v.trim()); return m && +m[1] < +m[2] ? [+m[1], +m[2]] : undefined; },
            })),
          h('p.note', 'Dragging the unit on the plan snaps it to the nearest wall of its room.')),
        links.deviceSection(item, 'ac', linkHooks),
        links.sensorSection(item, linkHooks));
    } else if (kind === 'furniture') {
      const [curW, curD] = footprint(item);
      const existingGroups = [...new Set(doc.furniture.map((f) => (f.group || '').trim()).filter(Boolean))];
      const groupListId = 'furn-groups-datalist';
      const groupInput = h('input', { type: 'text', spellcheck: 'false', list: groupListId, placeholder: 'e.g. Living Room Sectional' });
      const groupDatalist = h('datalist', { id: groupListId }, existingGroups.map((g) => h('option', { value: g })));

      const moveGroupCheck = h('input', { type: 'checkbox', checked: groupMove });
      moveGroupCheck.addEventListener('change', () => { groupMove = moveGroupCheck.checked; });

      const colorPicker = h('input', {
        type: 'color',
        value: /^#[0-9a-fA-F]{6}$/.test(item.color || '') ? item.color : '#6a584e',
        oninput: (e) => {
          snapshot(`furn-color-${sel.index}`);
          item.color = e.target.value;
          touch({ inspector: false });
        },
      });

      head(item.name || FURNITURE_LABELS[item.type] || item.type, item.group ? `Group: ${item.group}` : `${fmtDual(curW)} × ${fmtDual(curD)}`);
      nodes.push(
        lockBanner(item, 'Furniture'),
        section('Furniture Identity & Grouping',
          bind('Type', choice(FURNITURE_TYPES.map((t) => [t, FURNITURE_LABELS[t] || t])), { ...prop(item, 'type'), event: 'change' }),
          bind('Custom name (optional)', text(), optional(item, 'name')),
          bind('Group name (optional)', groupInput, optional(item, 'group')),
          groupDatalist,
          h('label.field.check-inline', moveGroupCheck, h('span', 'Move entire group together when dragging (hold Alt to move single piece)')),
          h('div.fields',
            h('button.btn', {
              onclick: () => { copySelectedFurniture(false); pasteClipboard(); },
            }, icon('copy', 13), 'Duplicate item'),
            item.group ? h('button.btn', {
              onclick: () => { copySelectedFurniture(true); pasteClipboard(); },
            }, icon('copy', 13), `Duplicate "${item.group}"`) : null)),
        section('One-Sided Size (Width & Length)',
          row(
            bind(`Width (${fmtFeetInches(curW)})`, number(0.05), {
              get: () => fix(curW),
              set: (nextW) => {
                const [, d] = footprint(item);
                resizeFurnitureOneSide(item, nextW, d);
              },
              parse: parseNum,
            }),
            bind(`Length (${fmtFeetInches(curD)})`, number(0.05), {
              get: () => fix(curD),
              set: (nextD) => {
                const [w] = footprint(item);
                resizeFurnitureOneSide(item, w, nextD);
              },
              parse: parseNum,
            })
          ),
          ['plant', 'wardrobe', 'bookshelf', 'chimney', 'slidingGlassDoor', 'christmasTree', 'curtains', 'wallArt'].includes(item.type)
            ? bind('Height, m', number(0.05), { ...optional(item, 'height'), parse: optNum })
            : null,
          h('p.note', 'Changing Width or Length anchors the top-left corner (marked with a small dot on the 2D plan) and resizes from one side only.')),
        section('Position, Material & Color Tinting',
          row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum })),
          row(
            bind('Rotation, °', number(15), { ...prop(item, 'rot', 0), parse: parseNum }),
            h('label.field', h('span', 'Custom color / finish'),
              h('div.color-picker-row',
                colorPicker,
                bind('', text(), optional(item, 'color')).lastChild,
                item.color ? h('button.btn', {
                  title: 'Reset to default material finish',
                  onclick: () => { snapshot(); delete item.color; touch(); },
                }, 'Reset') : null
              ))
          ),
          h('div.furn-swatches',
            ...FURNITURE_SWATCHES.map(([hex, label]) => h(`button.furn-swatch${item.color === hex ? '.active' : ''}`, {
              style: { background: hex },
              title: `${label} (${hex})`,
              onclick: () => {
                snapshot();
                item.color = hex;
                touch();
              },
            }))
          ),
          h('p.note', 'Pick any material swatch or custom color to tint the 3D furniture model and 2D floor plan footprint.')));
    } else if (kind === 'camera') {
      head(item.name || item.id, `id: ${item.id}`);
      const bootCams = window.__HOUSE_BOOT__?.cameras?.cameras || [];
      const camOptions = [['', 'Unlinked'], ...bootCams.map((bc) => [bc.id, `${bc.name} (${bc.room || bc.ip})`])];
      nodes.push(
        lockBanner(item, 'Camera'),
        section('3D Security Camera Pin',
          bind('Name', text(), prop(item, 'name', '')),
          row(
            bind('Linked Live Camera', choice(camOptions), { ...prop(item, 'cameraId', ''), event: 'change' }),
            bind('Room', choice(doc.rooms.map((r) => [r.id, r.name || r.id])), { ...prop(item, 'room'), event: 'change' }),
          )),
        section('Position & Aim, m',
          row(bind('X', number(), { ...at(item, 'pos', 0), parse: parseNum }), bind('Z', number(), { ...at(item, 'pos', 1), parse: parseNum })),
          row(bind('Height, m', number(0.1), { ...prop(item, 'y', 2.35), parse: parseNum }),
            bind('Facing Angle, °', number(15), { ...prop(item, 'rot', 0), parse: parseNum })),
          h('p.note', 'Tap this camera directly in the 3D house to pop up a live video stream!')));
    } else if (kind === 'opening') {
      head(item.type || 'door', 'A gap or a window in a wall');
      nodes.push(
        lockBanner(item, 'Opening'),
        section('Opening',
          bind('Type', choice([['door', 'Door'], ['garageDoor', 'Garage door (roll-up)'], ['open', 'Open passage'], ['window', 'Window']]), { ...prop(item, 'type', 'door'), event: 'change' }),
          row(bind('From X', number(), { ...at(item, 'from', 0), parse: parseNum }), bind('From Z', number(), { ...at(item, 'from', 1), parse: parseNum })),
          row(bind('To X', number(), { ...at(item, 'to', 0), parse: parseNum }), bind('To Z', number(), { ...at(item, 'to', 1), parse: parseNum })),
          item.type === 'window'
            ? row(bind('Sill, m', number(), { ...prop(item, 'sill', 0.85), parse: parseNum }),
                bind('Head, m', number(), { ...prop(item, 'head', 2.1), parse: parseNum }))
            : (item.type === 'door' || item.type === 'garageDoor')
              ? bind('Head, m (header wall starts above this height)', number(0.05), { ...prop(item, 'head', item.type === 'garageDoor' ? 2.2 : 2.05), parse: parseNum })
              : null,
          h('p.note', 'Both points must lie on the same wall line (same X or same Z). Windows only show on the far walls; the walls facing the camera are cut away.')));
    } else if (kind === 'scene') {
      head(item.name || item.id, `id: ${item.id}`);
      item.lights ||= {};
      const rule = (id) => ({
        get: () => (item.lights[id]?.on === true ? 'on' : item.lights[id]?.on === false ? 'off' : ''),
        set: (v) => {
          if (v === '') delete item.lights[id];
          else item.lights[id] = { ...(item.lights[id] || {}), on: v === 'on' };
        },
      });
      const tri = () => choice([['', 'Leave as is'], ['on', 'On'], ['off', 'Off']]);
      nodes.push(section('Scene',
        row(bind('Name', text(), prop(item, 'name', '')), bind('Icon', choice(SCENE_ICONS), { ...prop(item, 'icon', 'sun'), event: 'change' }))),
      section('Lights',
        bind('All lights (default)', tri(), { ...rule('*'), event: 'change' }),
        doc.lights.map((l) => bind(`${l.name} · ${roomName(l.room)}${l.disabled ? ' (disabled)' : ''}`, tri(), { ...rule(l.id), event: 'change' })),
        h('p.note', 'Brightness, temperature and colour per light are kept from the plan file; edit them there for fine control.')),
      section('Air conditioners',
        bind('All ACs', choice([['', 'Leave as is'], ['off', 'Turn off'], ['on', 'Turn on']]), {
          get: () => (item.acs?.['*']?.on === true ? 'on' : item.acs?.['*']?.on === false ? 'off' : ''),
          set: (v) => { item.acs ||= {}; if (v === '') delete item.acs['*']; else item.acs['*'] = { on: v === 'on' }; },
          event: 'change',
        })));
    }
    const key = `${sel.kind}:${sel.index ?? sel.service ?? ''}`;
    const same = key === inspector.dataset.key;
    const top = same ? inspector.scrollTop : 0;
    const fields = () => [...inspector.querySelectorAll('input, select, textarea')];
    const focused = same ? fields().indexOf(document.activeElement) : -1;
    const caret = focused >= 0 ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    inspector.dataset.key = key;
    inspector.replaceChildren(...nodes.flat(2).filter(Boolean));
    inspector.scrollTop = top;
    if (focused >= 0) {
      const el = fields()[focused];
      el?.focus();
      try { if (caret?.[0] != null) el.setSelectionRange(caret[0], caret[1]); } catch { /* not a text field */ }
    }
  }

  /* ---------- Smart Life ---------- */

  let loginTimer = 0;
  function stopLoginPolling() { clearInterval(loginTimer); loginTimer = 0; }

  async function fetchDevices() {
    tuya.busy = true; tuya.error = null;
    if (sel.kind === 'service') renderInspector();
    try {
      tuya.devices = (await call('tuya.devices')).devices;
    } catch (e) {
      tuya.error = e.message;
      tuya.devices = null;
    }
    tuya.busy = false;
    renderSidebar();
    if (sel.kind === 'service') renderInspector();
  }

  function deviceList() {
    if (tuya.busy) return h('p.note', 'Talking to Smart Life…');
    if (tuya.error) return h('p.note.bad', tuya.error);
    if (!tuya.devices) return null;
    if (!tuya.devices.length) return h('p.note.bad', 'Connected, but this account has no devices yet.');
    const used = new Map([...doc.lights, ...doc.acs].filter((d) => d.tuya?.deviceId).map((d) => [d.tuya.deviceId, d.name]));
    return h('div.devices-list', h('h3', `${tuya.devices.length} devices in your account`), tuya.devices.map((d) => h('div.device',
      h(`span.dot${d.online ? '.on' : ''}`),
      h('div', h('b', d.name), h('span', `${d.product || d.category || 'device'} · ${d.codes.join(', ') || 'no functions reported'}`)),
      used.has(d.id) ? h('span.pill.on', used.get(d.id)) : null)));
  }

  function tuyaPanel() {
    const nodes = [];
    if (!isNative) nodes.push(h('p.note.bad', 'Connecting is only available inside the macOS app (this is the browser preview).'));

    if (tuya.account.connected) {
      nodes.push(section('Smart Life account',
        h('div.device', h('span.dot.on'), h('div', h('b', tuya.account.account || 'Signed in'), h('span', `User Code ${tuya.account.userCode}`))),
        h('div.fields',
          h('button.btn', { onclick: fetchDevices }, 'Refresh devices'),
          h('button.btn', { onclick: async () => {
            stopLoginPolling();
            tuya.account = await call('smartlife.signOut');
            tuya.devices = null; tuya.qr = null;
            renderSidebar(); renderInspector();
            smartLifeChanged();
          } }, 'Sign out')),
        h('p.note', 'Pick a lamp or an AC on the plan, choose its device under “Smart Life device”, then press “Save & apply”.')),
      deviceList());
      if (!tuya.devices && !tuya.busy && !tuya.error && isNative) setTimeout(fetchDevices, 0);
    } else {
      const codeInput = text();
      codeInput.value = tuya.account.userCode || '';
      codeInput.placeholder = 'e.g. aB12cD3';
      const message = h('p.note');
      const qrBox = h('div.qr');
      const start = async () => {
        stopLoginPolling();
        message.className = 'note';
        message.textContent = 'Requesting a login code…';
        qrBox.replaceChildren();
        try {
          const userCode = codeInput.value.trim();
          const { token, qr } = await call('smartlife.begin', { userCode });
          qrBox.replaceChildren(h('img', { src: qr, alt: 'Smart Life login QR code', width: 220, height: 220 }));
          message.textContent = 'Scan this code with the Smart Life app (the scan icon on the Home tab) and confirm the login. Waiting…';
          let tries = 0;
          loginTimer = setInterval(async () => {
            if (++tries > 90) { stopLoginPolling(); message.className = 'note bad'; message.textContent = 'The code expired. Press “Show QR code” again.'; return; }
            const r = await call('smartlife.poll', { token, userCode }).catch(() => null);
            if (!r?.connected) return;
            stopLoginPolling();
            tuya.account = r.info;
            renderSidebar();
            renderInspector();
            smartLifeChanged();
          }, 2000);
        } catch (e) {
          message.className = 'note bad';
          message.textContent = e.message;
        }
      };
      nodes.push(section('Sign in with the Smart Life app',
        h('ol.steps',
          h('li', 'In the Smart Life app open Me → ⚙ Settings → Account and Security and copy the User Code at the bottom.'),
          h('li', 'Type it here and press “Show QR code”.'),
          h('li', 'Scan the code with the Smart Life app and confirm.')),
        h('label.field', h('span', 'User Code'), codeInput),
        h('button.btn.primary.wide', { onclick: start, disabled: !isNative }, 'Show QR code'),
        qrBox, message,
        h('p.note', 'Free and needs no Tuya developer account: this is the same sign-in the Home Assistant integration uses. The session is stored only on this Mac.')));
    }

    const idInput = text();
    idInput.value = tuya.info.accessId || '';
    idInput.placeholder = 'Access ID / Client ID';
    const secretInput = h('input', { type: 'password', autocomplete: 'off' });
    secretInput.placeholder = tuya.info.hasSecret ? '•••••••• (saved — leave empty to keep)' : 'Access Secret / Client Secret';
    const region = choice(REGIONS.map(([id, label]) => [id, `${label} (${id})`]));
    region.value = tuya.info.region || 'eu';
    const saveCloud = async () => {
      try {
        tuya.info = await call('tuya.save', { accessId: idInput.value, accessSecret: secretInput.value, region: region.value });
        renderSidebar();
        smartLifeChanged();
        if (tuya.info.configured) await fetchDevices(); else renderInspector();
      } catch (e) { toast(e.message, true); }
    };
    nodes.push(h('details.advanced', h('summary', 'Advanced: Tuya Cloud project instead'),
      h('p.note', 'Only if you already have a project on platform.tuya.com with your app account linked. The QR sign-in above takes priority when both are set.'),
      h('label.field', h('span', 'Access ID'), idInput),
      h('label.field', h('span', 'Access Secret'), secretInput),
      h('label.field', h('span', 'Data center'), region),
      h('button.btn.wide', { onclick: saveCloud, disabled: !isNative }, 'Save & fetch devices'),
      tuya.account.connected ? null : deviceList()));
    return nodes;
  }

  /* ---------- file actions ---------- */

  async function save() {
    if (!valid) return;
    if (!isNative) {
      download();
      toast('Browser preview: the plan was downloaded instead of applied');
      return;
    }
    try {
      await call('savePlan', { config: doc });
      dirty = false;
      validate();
      toast('Saved — the menu bar panel now shows this home');
    } catch (e) {
      toast(e.message, true);
    }
  }

  function download() {
    const a = h('a', { href: URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' })), download: `${slug(doc.name)}.json` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  async function exportPlan() {
    if (!isNative || isWebBackend) { download(); return; }
    try {
      const r = await call('exportPlan', { config: doc });
      if (r.ok) toast('Plan exported');
    } catch (e) { toast(e.message, true); }
  }

  async function importPlan() {
    const load = (json) => {
      try {
        normalize(structuredClone(json));
      } catch (e) {
        toast(`Not a valid plan: ${e.message}`, true);
        return;
      }
      snapshot();
      doc = json;
      for (const key of Object.values(KEYS)) doc[key] ||= [];
      nameInput.value = doc.name || 'Home';
      sel = { kind: 'home' };
      touch();
      toast('Plan imported — review it and press “Save & apply”');
    };
    if (isNative && !isWebBackend) {
      try {
        const r = await call('importPlan');
        if (r.config) load(r.config);
      } catch (e) { toast(e.message, true); }
      return;
    }
    const input = h('input', { type: 'file', accept: 'application/json,.json' });
    input.addEventListener('change', async () => {
      try { load(JSON.parse(await input.files[0].text())); } catch (e) { toast(`Could not read the file: ${e.message}`, true); }
    });
    input.click();
  }

  /* ---------- keyboard ---------- */

  window.addEventListener('keydown', (ev) => {
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '');
    if (ev.code === 'Space' && !typing) spaceDown = true;
    if (!typing && (ev.key === '/' || ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'f'))) {
      ev.preventDefault();
      sidebarSearch.focus();
      sidebarSearch.select();
      return;
    }

    if ((ev.metaKey || ev.ctrlKey) && !typing) {
      const k = ev.key.toLowerCase();
      if (k === 'z') {
        ev.preventDefault();
        if (ev.shiftKey) stepHistory(redo, undo); else stepHistory(undo, redo);
        return;
      }
      if (k === 'y') {
        ev.preventDefault();
        stepHistory(redo, undo);
        return;
      }
      if (k === 'c') {
        if (copySelectedFurniture(ev.shiftKey)) ev.preventDefault();
        return;
      }
      if (k === 'v') {
        if (pasteClipboard()) ev.preventDefault();
        return;
      }
      if (k === 's') {
        ev.preventDefault();
        save();
        return;
      }
    } else if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      save();
      return;
    }

    if ((ev.key === 'Backspace' || ev.key === 'Delete') && !typing) {
      if (sel.kind === 'multi-furniture' && multiSel.size > 0) {
        ev.preventDefault();
        snapshot('multi-delete-key');
        const sorted = [...multiSel].sort((a, b) => b - a);
        for (const idx of sorted) doc.furniture.splice(idx, 1);
        multiSel.clear();
        select({ kind: 'home' });
        touch();
        return;
      }
      if (sel.index != null) {
        ev.preventDefault();
        remove(sel.kind, sel.index);
      }
    } else if (ev.key?.startsWith('Arrow') && !typing) {
      const stepSize = ev.shiftKey ? 0.5 : 0.05;
      const dx = ev.key === 'ArrowLeft' ? -stepSize : ev.key === 'ArrowRight' ? stepSize : 0;
      const dz = ev.key === 'ArrowUp' ? -stepSize : ev.key === 'ArrowDown' ? stepSize : 0;
      if (sel.kind === 'multi-furniture' && multiSel.size > 0) {
        ev.preventDefault();
        snapshot('nudge-multi');
        for (const idx of multiSel) {
          const f = doc.furniture[idx];
          if (f && !f.locked && Array.isArray(f.pos)) {
            f.pos = [fix(f.pos[0] + dx), fix(f.pos[1] + dz)];
          }
        }
        touch();
        return;
      }
      if (sel.index != null) {
        const item = doc[KEYS[sel.kind]]?.[sel.index];
        if (!item || item.locked) return;
        const target = item.pos || item.rect;
        if (!target) return;
        ev.preventDefault();
        snapshot(`nudge${sel.kind}${sel.index}`);
        target[0] = fix(target[0] + dx);
        target[1] = fix(target[1] + dz);
        if (sel.kind === 'furniture' && item.group && groupMove) {
          for (const other of doc.furniture) {
            if (other !== item && other.group === item.group && !other.locked && Array.isArray(other.pos)) {
              other.pos = [fix(other.pos[0] + dx), fix(other.pos[1] + dz)];
            }
          }
        }
        touch();
      }
    }
  });

  window.addEventListener('keyup', (ev) => {
    if (ev.code === 'Space') spaceDown = false;
  });

  renderSidebar();
  renderPlan();
  renderInspector();
  validate();
  dirty = false;
  validate();
  schedulePreview(0);
  window.__editor = { get doc() { return doc; }, select, tuya, links };
}
