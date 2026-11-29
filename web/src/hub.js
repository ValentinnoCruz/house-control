// Back to the home hub's dashboard (his ask, Nov 28, 2026: "i also need a button to return [from] the light app to the
// dashboard"). The hub opens House Control full screen in a frame of its own, with its address in ?hub=. House Control
// keeps that address for the visit (its other pages, like Cameras, drop the query) and puts a Dashboard button in their
// headers: in the hub's frame it asks the hub to close the frame; opened on its own, it goes to that address. The hub
// asks every page it shows whether it has the button ({ hub: 'ping' } after each load, answered { hub: 'button' }) and
// keeps its own bar over any page that doesn't answer, so a page without one is never a dead end in kiosk mode. Only an
// address on this device or the home network counts (as in Kin's lib/hub-return.ts), so a link from anywhere else
// can't make the button a way off to another site.
import { h } from './ui/dom.js';
import { icon } from './ui/icons.js';
import { haptic } from './bridge.js';

const KEY = 'house.hub';

const privateIPv4 = (n) => n[0] === 127 || n[0] === 10 || (n[0] === 172 && n[1] >= 16 && n[1] <= 31) || (n[0] === 192 && n[1] === 168);

/** The hub's address, cleaned (no #fragment), when `text` is one: http(s) on localhost, a private IPv4 address or a
 * .local name, with no user name or password; else null. */
export function hubAddress(text) {
  if (!text) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  const ipv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ? host.split('.').map(Number) : null;
  const local = host === 'localhost' || host === '[::1]' || host.endsWith('.local')
    || (ipv4 !== null && ipv4.every((n) => n <= 255) && privateIPv4(ipv4));
  if (!local) return null;
  url.hash = '';
  return url.href;
}

function saved() {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}

const hub = hubAddress(new URLSearchParams(location.search).get('hub')) ?? hubAddress(saved());
try {
  if (hub) sessionStorage.setItem(KEY, hub);
} catch { /* storage off: the button lasts as long as this page */ }
const hubOrigin = hub ? new URL(hub).origin : null;
const framed = window.parent !== window;

// A view nested in House Control itself (the camera picture-in-picture, the embed preview) is not where the button goes.
function insideHouseControl() {
  if (!framed) return false;
  try {
    return window.parent.location.origin === location.origin;
  } catch {
    return false; // another site's page: the hub's
  }
}

/** Whether this page shows the Dashboard button: the hub opened House Control, and this is its page, not a nested view. */
export const showsDashboard = Boolean(hub) && !insideHouseControl();
/** In the hub's frame, where opening a new window would leave the kiosk stuck in it. */
export const inHubFrame = showsDashboard && framed;

let asked = false;
let hasButton = false;
const answer = () => {
  if (asked && hasButton) window.parent.postMessage({ hub: 'button' }, hubOrigin);
};
if (inHubFrame) {
  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent || ev.origin !== hubOrigin || ev.data?.hub !== 'ping') return;
    asked = true;
    answer();
  });
}

/** Back to the dashboard: in its frame the hub closes it; opened on its own, this page goes to the hub. */
export function backToHub() {
  if (!hub) return;
  if (!inHubFrame) {
    location.assign(hub);
    return;
  }
  window.parent.postMessage({ hub: 'dashboard' }, hubOrigin);
  // The hub takes this page away at once; still here a moment later means it didn't hear, so the whole tab goes back.
  setTimeout(() => {
    try {
      window.top.location.href = hub;
    } catch { /* blocked: the hub's own bar is the way back */ }
  }, 1500);
}

/** The Dashboard button for a page's header (`spec`: the element and its classes), or null when this page doesn't show
 * one. Making it tells the hub this page has its own way back, so the hub's bar steps aside. */
export function dashboardButton(spec = 'button.dash-btn', size = 18) {
  if (!showsDashboard) return null;
  hasButton = true;
  answer();
  return h(spec, {
    type: 'button',
    title: 'Back to the dashboard',
    'aria-label': 'Dashboard',
    onclick: () => { haptic('light'); backToHub(); },
  }, icon('dashboard', size), h('span', 'Dashboard'));
}
