import { loadRawConfig, normalize, isLinked } from './config.js';
import { createStore } from './store.js';
import { createWorld } from './three/world.js';
import { createPanel } from './ui/panel.js';
import { createAgent } from './agent/tools.js';
import { h, openMenu } from './ui/dom.js';
import { icon } from './ui/icons.js';
import { isNative, isWebBackend, isPhone, isTouchDevice, post, incoming, haptic } from './bridge.js';

const DEMO_PLANS = [
  { id: 'home', name: 'Demo · Apartment' },
  { id: 'studio', name: 'Demo · Studio' },
];
const STAGE_INSETS = [62, 50]; // header above, panel overlap below

const app = document.getElementById('app');
if (isNative && !isWebBackend) document.documentElement.classList.add('native');
if (isPhone) document.documentElement.classList.add('ios');
if (isTouchDevice) document.documentElement.classList.add('touch-ui');

// Prevent Windows touch long-press from popping up the browser right-click context menu on interactive UI
window.addEventListener('contextmenu', (ev) => {
  if (ev.target.closest('input, textarea, code, .webhook-url, .qr-url')) return;
  if (ev.target.closest('.tile, .slider, .pad, .scene, .room, .dock-btn, .pill, .round, canvas, svg.plan, .walk-touch-pad')) {
    ev.preventDefault();
  }
});

// ?safeTop=62&safeBottom=34 stands in for a phone's safe areas when its layout is looked at in a browser.
for (const edge of ['top', 'bottom']) {
  const px = Number(new URLSearchParams(location.search).get(edge === 'top' ? 'safeTop' : 'safeBottom'));
  if (isPhone && px) document.documentElement.style.setProperty(`--safe-${edge}-preview`, `${px}px`);
}

// Height of the status bar / Dynamic Island on a phone; 0 everywhere else.
function safeAreaTop() {
  const probe = document.body.appendChild(h('div', { style: { position: 'fixed', paddingTop: 'var(--safe-top-preview, env(safe-area-inset-top, 0px))' } }));
  const top = parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return top;
}

function fatal(title, error) {
  console.error(error);
  app.replaceChildren(h('div.fatal', h('h1', title),
    'The floor plan could not be loaded. Fix the file and reload, or pick another plan from the menu bar icon.',
    h('code', String(error?.message || error))));
  post('ready', { error: String(error?.message || error) });
}

async function boot() {
  let config;
  let raw;
  try {
    raw = await loadRawConfig();
    config = normalize(structuredClone(raw));
  } catch (error) {
    fatal('Could not open this home', error);
    return;
  }

  const store = createStore(config);
  const linked = [...config.lights, ...config.acs].some(isLinked);
  // Never invent a starting state for real hardware: it reports its own.
  if (!store.restored && !linked) {
    // First launch: start with something worth looking at.
    const first = config.scenes.find((s) => s.id === 'cozy') || config.scenes[1] || config.scenes[0];
    if (first) store.applyScene(first.id);
    if (config.acs[0]) store.setAC(config.acs[0].id, { on: true, target: 23 });
  }

  let world;
  const panel = createPanel(app, config, store, {
    onFocus: (target) => world?.focus(target),
    onMenu: (anchor, reason) => {
      if (reason === 'escape') post('close');
      else if (reason === 'agent') {
        if (isWebBackend) location.href = `${location.pathname}?mode=agent`;
        else post('openAgent');
      } else if (isPhone && !isWebBackend) post('openSettings'); // plans, sync and sign-in are native screens there
      else planMenu(anchor);
    },
  });

  try {
    world = createWorld(panel.canvas, config, store, {
      onHover: panel.showTooltip,
      onPick(target) {
        if (!target) return;
        if (target.kind === 'light') { haptic('light'); store.toggleLight(target.id); }
        else if (target.kind === 'ac') panel.openSheet(target);
        else if (target.kind === 'camera') { haptic('light'); panel.openCameraPip?.(target); }
        else if (target.kind === 'room') panel.selectRoom(target.id);
      },
    });
  } catch (error) {
    fatal('3D view failed to start', error);
    return;
  }

  panel.attach(world);
  // On a phone the header sits lower (status bar) but is closer to the model.
  const applyInsets = () => {
    if (isPhone || window.innerWidth <= 680) {
      world.setInsets(58 + safeAreaTop(), 22);
    } else if (panel.card.classList.contains('tablet-landscape') && window.innerWidth >= 960) {
      world.setInsets(56, 16);
    } else {
      world.setInsets(...STAGE_INSETS);
    }
  };
  applyInsets();
  new ResizeObserver(() => ((isPhone || window.innerWidth <= 680) ? applyInsets() : world.resize())).observe(panel.canvas);
  window.addEventListener('resize', applyInsets);

  const show = () => { world.setRunning(true); world.intro(); };
  const hide = () => { world.setRunning(false); };
  incoming.shown = show;
  incoming.hidden = () => { hide(); panel.closeSheet(); if (panel.room !== 'all') panel.selectRoom('all'); };
  incoming.setNotch = (x) => panel.setNotch(x);
  // Swiping right from the left edge (or across a detail sheet header) goes back from a sheet on touch screens.
  {
    let swipeStart = null;
    window.addEventListener('pointerdown', (ev) => {
      const inSheetHead = Boolean(ev.target.closest('.sheet-head'));
      if (ev.clientX < 44 || (ev.pointerType === 'touch' && inSheetHead)) {
        swipeStart = { x: ev.clientX, y: ev.clientY };
      } else {
        swipeStart = null;
      }
    }, true);
    window.addEventListener('pointerup', (ev) => {
      const swiped = swipeStart && ev.clientX - swipeStart.x > 64 && Math.abs(ev.clientY - swipeStart.y) < 90;
      swipeStart = null;
      if (swiped && panel.closeSheet()) haptic('light');
    }, true);
    window.addEventListener('pointercancel', () => { swipeStart = null; }, true);
  }
  incoming.applyRemote = (update) => store.applyRemote(update);
  incoming.adopt = (state) => store.adopt(state);
  incoming.share = () => store.share();
  incoming.camerasUpdate = (payload) => panel.setCamerasList?.(payload);
  incoming.cameraAlert = (evt) => {
    if (!evt) return;
    world?.pulseCameraAlert?.(evt.cameraId);
    panel.toast(`${evt.cameraName}: ${evt.message}`, evt.kind === 'siren' ? 'Siren' : 'Camera', {
      actionLabel: 'View Live',
      onAction: () => panel.openCameraPip?.({ cameraId: evt.cameraId, name: evt.cameraName }),
    });
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try { new Notification(evt.cameraName, { body: `${evt.message} (${evt.time})`, icon: evt.snapshotUrl || './icon.svg' }); } catch { /* ignore */ }
    }
  };
  // AI Access: an AI assistant's requests are run here, where the state of every device lives.
  const agent = createAgent({
    store, config, raw,
    render: (room) => renderShot(config, store, room),
    onAction: ({ client, summary }) => { if (summary) panel.toast(summary, client || 'AI'); },
  });
  incoming.agent = async (request) => {
    store.source = request.client || 'AI'; // the other views say who made the change
    try {
      return JSON.stringify(await agent.handle(request));
    } finally {
      store.source = null;
    }
  };
  incoming.agentLive = (live) => panel.setAgentLive(Boolean(live));
  panel.setAgentLive(Boolean(window.__HOUSE_BOOT__?.agentLive));

  store.onDeviceError = (id, message) => {
    const name = store.lightCfg.get(id)?.name || store.acCfg.get(id)?.name || id;
    panel.toast(`${name}: ${message}`);
    haptic('error');
  };
  // The loop pauses whenever the page is hidden; any sign of life resumes it.
  const resume = () => { if (!document.hidden) world.setRunning(true); };
  document.addEventListener('visibilitychange', () => (document.hidden ? hide() : resume()));
  for (const type of ['focus', 'pageshow', 'pointermove', 'pointerdown']) window.addEventListener(type, resume, { passive: true });

  function planMenu(anchor) {
    const current = window.__HOUSE_BOOT__?.plan ?? (new URLSearchParams(location.search).get('plan') || 'home');
    const items = DEMO_PLANS.map((p) => ({
      label: p.name,
      selected: p.id === current,
      icon: p.id === current ? icon('check', 16, 2.4) : null,
      action: () => {
        if (isNative) post('selectPlan', { plan: p.id });
        else location.search = `?plan=${p.id}`;
      },
    }));
    if (window.__HOUSE_BOOT__?.hasCustomPlan) {
      items.unshift({
        label: 'My home',
        selected: current === 'custom',
        icon: current === 'custom' ? icon('check', 16, 2.4) : null,
        action: () => post('selectPlan', { plan: 'custom' }),
      });
    }
    items.push('-',
      { label: 'Security Cameras & 24/7 NVR…', icon: icon('video', 15), action: () => { location.href = `${location.pathname}?mode=cameras`; } },
      { label: 'Save Current Lights as Scene…', icon: icon('sparkles', 15), action: () => panel.openSheet({ kind: 'sceneBuilder' }) },
      { label: 'Schedules & Sunset Timers…', icon: icon('clock', 15), action: () => panel.openSheet({ kind: 'schedules' }) },
      { label: 'Edit Home (2D & 3D Floor Plan Editor)…', icon: icon('box', 15), action: () => { location.href = `${location.pathname}?mode=editor`; } },
      { label: 'Load Floor Plan File (.json)…', action: () => {
        const input = h('input', { type: 'file', accept: 'application/json,.json' });
        input.addEventListener('change', async () => {
          try {
            const json = JSON.parse(await input.files[0].text());
            normalize(structuredClone(json));
            await post('savePlan', { config: json });
            panel.toast('Floor plan loaded and applied');
          } catch (e) {
            panel.toast(`Could not load plan: ${e.message}`);
          }
        });
        input.click();
      } },
      { label: 'Connections (Govee, Home Assistant, Hue)…', action: () => { location.href = `${location.pathname}?mode=editor&section=connections`; } },
      { label: 'Show Dynamic Island View…', action: () => { location.href = `${location.pathname}?mode=island&expanded=1`; } },
      { label: 'Pair Phone / Show Wi-Fi QR Code…', icon: icon('qr', 15), action: () => panel.openSheet({ kind: 'phoneQr' }) },
      { label: 'iPhone / Mobile View…', action: () => { location.href = `${location.pathname}?platform=ios`; } },
      { label: 'AI Access…', action: () => { location.href = `${location.pathname}?mode=agent`; } },
      { label: 'Reveal Plan File in Explorer', action: () => post('revealPlan') },
      { label: 'Reveal Device Log in Explorer', action: () => post('revealLog') },
      { label: 'Reload', action: () => location.reload() });
    openMenu(panel.anchorMenu, anchor, items);
  }

  const opened = window.__HOUSE_BOOT__?.openDevice || new URLSearchParams(location.search).get('device');
  if (store.acCfg.has(opened)) panel.openSheet({ kind: 'ac', id: opened });
  else if (store.lightCfg.has(opened)) panel.openSheet({ kind: 'light', id: opened });

  if (!isNative || isWebBackend) show();
  post('ready', { summary: store.summary() });
  window.__house = { store, world, panel, config }; // handy in the dev console
}

// A still of the 3D model for an AI checking its own edit: a second, off-screen world
// rendered once and thrown away, so the panel's own view is left as it is.
async function renderShot(config, store, room) {
  const canvas = h('canvas', { style: { width: '100%', height: '100%', display: 'block' } });
  const holder = h('div', { style: { position: 'fixed', left: '-4000px', top: '0', width: '880px', height: '660px', pointerEvents: 'none' } }, canvas);
  document.body.append(holder);
  let shot;
  try {
    shot = createWorld(canvas, config, store, { onHover() {}, onPick() {} });
    shot.setInsets(0, 0);
    if (room) shot.focus({ kind: 'room', id: room });
    shot.settle(8);
    return canvas.toDataURL('image/jpeg', 0.86);
  } finally {
    shot?.dispose();
    holder.remove();
  }
}

const mode = window.__HOUSE_BOOT__?.mode
  || new URLSearchParams(location.search).get('mode')
  || (/^\/cameras\/?$/i.test(location.pathname) ? 'cameras' : 'panel');
if (mode === 'cameras') {
  import('./ui/cameras.js').then((m) => m.bootCameras(app)).catch((e) => fatal('Security Cameras failed to start', e));
} else if (mode === 'editor') {
  document.documentElement.classList.add('mode-editor');
  import('./editor/editor.js').then((m) => m.bootEditor(app)).catch((e) => fatal('Editor failed to start', e));
} else if (mode === 'agent') {
  import('./agent/console.js').then((m) => m.bootConsole(app)).catch((e) => fatal('AI Access failed to start', e));
} else if (mode === 'island') {
  document.documentElement.classList.add('mode-island');
  import('./island/island.js').then((m) => m.bootIsland(app)).catch((e) => console.error(e));
} else {
  boot();
}
