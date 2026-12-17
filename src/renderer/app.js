// UI entry point: receives state from the main process and lets each view patch the DOM.

import { h, call, toast } from './lib/dom.js';
import { createScenes } from './views/scenes.js';
import { createCameras } from './views/cameras.js';
import { createBottom } from './views/bottom.js';
import { openSettings, openUpdate, openIpad } from './views/dialogs.js';

const updateListeners = new Set();
const stateListeners = new Set();

const app = {
  state: null,
  recallScene: async (id) => {
    const r = await call('recallScene', { id });
    if (!r) return;
    const warnings = r.cameras.flatMap((c) => c.warnings.map((w) => `${c.camera}: ${w}`));
    if (r.extended) toast(`Lengthened to ${(r.durationMs / 1000).toFixed(1)} s so ${r.limitedBy} can keep up`, 'warn');
    if (warnings.length) toast(warnings.join(' · '), 'warn', 7000);
  },
  stopAll: () => call('stop', {}).then((r) => r && toast('All cameras stopped', 'ok', 1500)),
  focusSmooth: (id) => bottom.focusSmooth(id),
  openSettings: (tab) => app.state && openSettings(app, tab),
  onStateChange(fn) {
    stateListeners.add(fn);
    return () => stateListeners.delete(fn);
  },
  onUpdateStatus(fn) {
    updateListeners.add(fn);
    return () => updateListeners.delete(fn);
  },
};

const scenes = createScenes(document.getElementById('scenes'), app);
const cameras = createCameras(document.getElementById('cameras'), app);
const bottom = createBottom(document.getElementById('bottom'), app);
const chips = document.getElementById('status-chips');
const banner = document.getElementById('banner');

function chip(dotClass, label, value, title) {
  return h('span', { class: 'chip', title }, h('span', { class: `dot ${dotClass}` }), label, value !== undefined ? h('b', { text: value }) : null);
}

function renderChrome(state) {
  document.getElementById('version').textContent = `v${state.app.version}${state.app.runningUpdate ? ' · updated' : ''}${state.simulateAll ? ' · simulation' : ''}`;
  const online = state.cameras.filter((c) => c.online).length;
  const enabled = state.cameras.filter((c) => c.enabled).length;
  const srv = state.server;
  chips.replaceChildren(...[
    chip(online === enabled && enabled ? 'ok' : online ? 'warn' : 'bad', 'Cameras', `${online}/${enabled}`, 'Cameras answering position requests'),
    srv
      ? chip(srv.listening ? 'ok' : srv.enabled ? 'bad' : '', 'Stream Deck API', srv.listening ? `:${srv.port}${srv.lanAccess ? ' (LAN)' : ''}` : srv.enabled ? 'error' : 'off', srv.error || srv.baseUrl || '')
      : null,
    state.cameras.some((c) => c.afterBlack?.on) ? chip('sim', 'After Black', state.cameras.filter((c) => c.afterBlack?.on).map((c) => `${c.name}: ${c.afterBlack.label}`).join(' · '), 'Armed: frames everybody when the light comes back') : null,
    state.cameras.some((c) => c.tracking?.on) ? chip('ok', 'Tracking', String(state.cameras.filter((c) => c.tracking?.on).length), 'Cameras following a person') : null,
    state.motion.running ? chip('sim', 'Moving', `${Math.round(state.motion.progress * 100)}%`, state.motion.label) : null,
  ].filter(Boolean)); // replaceChildren(null) would print the text "null"
  // ---- test mode ----
  const test = state.testMode;
  const testBtn = document.getElementById('btn-test');
  testBtn.classList.toggle('primary', test.on);
  testBtn.setAttribute('aria-pressed', String(test.on));
  document.getElementById('btn-test-label').textContent = test.on ? 'Test mode ON' : 'Test mode';
  const testBanner = document.getElementById('test-banner');
  testBanner.hidden = !test.on;
  if (test.on) {
    testBanner.replaceChildren(
      h('span', { text: '🧪' }),
      h('span', { class: 'grow' }, h('b', { text: 'TEST MODE' }), ' – every camera is simulated. Nothing is sent to the real cameras. Scenes, Smooth-to-Point, joystick and the Stream Deck API all work as usual.'),
      h('button', {
        class: 'btn small',
        text: state.simWorld?.lights === false ? '💡 Lights on' : '💡 Lights off',
        title: 'Simulate a blackout in the studio (to rehearse After Black)',
        on: { click: () => call('simLights', {}) },
      }),
      test.lockedByLaunchFlag
        ? h('span', { class: 'note', text: 'started with --simulate' })
        : h('button', { class: 'btn small local-only', text: 'Back to real cameras', on: { click: () => setTestMode(false) } }),
    );
  }

  const problems = state.configWarnings || [];
  banner.hidden = !problems.length;
  if (problems.length) {
    banner.replaceChildren(
      h('span', { text: '⚠' }),
      h('span', { class: 'grow', text: `config.json: ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1} more in the Log)` : ''}` }),
      h('button', { class: 'btn small local-only', text: 'Open settings', on: { click: () => openSettings(app) } }),
    );
  }
}

let frame = 0;
let settingsAsked = new URLSearchParams(location.search).has('settings'); // /app/?settings : open Settings at once
function render(state) {
  app.state = state;
  // headless server (server.remoteSettings): the browser gets the full app, Settings included
  const remote = WEB && !!state.server?.remoteSettings;
  document.body.classList.toggle('remote-settings', remote);
  if (settingsAsked && remote) {
    settingsAsked = false;
    setTimeout(() => openSettings(app));
  }
  for (const fn of stateListeners) fn(state);
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    renderChrome(state);
    scenes.update(state);
    cameras.update(state);
    bottom.update(state);
  });
}

window.ptz.on((msg) => {
  if (msg.type === 'state') render(msg.data);
  else if (msg.type === 'log') bottom.log.add(msg.data);
  else if (msg.type === 'update') for (const fn of updateListeners) fn(msg.data);
  else if (msg.type === 'notice') toast(msg.data.text, msg.data.level === 'warn' ? 'warn' : 'info', 9000);
});

async function setTestMode(on) {
  const r = await call('setTestMode', { on });
  if (r) toast(on ? 'Test mode on: simulated cameras' : 'Test mode off: real cameras', 'ok');
}
document.getElementById('btn-test').addEventListener('click', () => app.state && setTestMode(!app.state.testMode.on));
document.getElementById('btn-settings').addEventListener('click', () => app.state && openSettings(app));
// In a browser (iPad, served at /app/ by the API server): settings, updates, test mode and scene
// editing stay on the computer (.local-only is hidden, unless server.remoteSettings is on: headless
// server), and the iPad button goes to the iPad pages.
const WEB = !!window.ptz.web;
document.body.classList.toggle('web', WEB);
if (WEB) {
  const ipadBtn = document.getElementById('btn-ipad');
  ipadBtn.title = 'iPad pages: big scene buttons, smooth path, After Black';
  ipadBtn.lastChild.textContent = ' iPad pages';
  ipadBtn.addEventListener('click', () => location.assign(`/ipad${location.search}`));
} else {
  document.getElementById('btn-ipad').addEventListener('click', () => app.state && openIpad(app));
}
document.getElementById('btn-update').addEventListener('click', () => app.state && openUpdate(app));

// Keyboard: 1-9 recall scenes, Esc stops everything (unless typing or a dialog is open).
document.addEventListener('keydown', (e) => {
  if (!app.state || e.metaKey || e.ctrlKey || e.altKey) return;
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '')) return;
  if (document.querySelector('.modal-backdrop')) return;
  if (e.key === 'Escape') app.stopAll();
  else if (/^[1-9]$/.test(e.key)) {
    const scene = app.state.scenes[Number(e.key) - 1];
    if (scene) app.recallScene(scene.id);
  }
});

call('getState').then((s) => s && render(s));
