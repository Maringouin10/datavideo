'use strict';

/**
 * HTTP routes for Stream Deck / Bitfocus Companion, and the catalogue of ready-made URLs shown
 * in the app's "Stream Deck" tab.
 *
 * Every route works with a plain GET (what Companion's "Generic HTTP" module and most Stream
 * Deck web-request plugins send) and also with POST + JSON body.
 * Query values are strings; the controller converts and validates them.
 */

/** Actions that may be triggered remotely (HTTP / WebSocket). Settings & updates stay local. */
const REMOTE_ACTIONS = new Set([
  'getState', 'recallScene', 'smoothTo', 'stop', 'home', 'jog', 'recallPreset', 'storePreset',
  'setTransition', 'saveScene', 'createScene', 'getLog',
  'startTracking', 'stopTracking', 'toggleTracking', 'lockTarget', 'setTrackingFraming',
  // iPad page (and Stream Deck): smooth-path buttons, After Black, test-mode studio lights
  'pathPress', 'pathSave', 'pathClear', 'setPathTiming',
  'afterBlackSaveFull', 'afterBlackArm', 'afterBlackCancel', 'afterBlackToggle', 'simLights',
]);

/** Query/body aliases -> controller parameter names. */
function commonParams(q) {
  const p = {};
  if (q.duration !== undefined) p.duration = q.duration; // seconds
  if (q.durationMs !== undefined) p.durationMs = q.durationMs;
  if (q.easing !== undefined) p.easing = q.easing;
  if (q.wait !== undefined) p.wait = q.wait === '' || q.wait === '1' || q.wait === 'true' || q.wait === true;
  return p;
}

const ROUTES = [
  { path: '/api/status', action: 'getState', params: () => ({}) },
  { path: '/api/scenes', action: 'getState', params: () => ({}), pick: (s) => s.scenes },
  { path: '/api/scene/:scene', action: 'recallScene', params: (m, q) => ({ id: m.scene, ...commonParams(q) }) },
  { path: '/api/scene/:scene/save', action: 'saveScene', params: (m, q) => ({ id: m.scene, ...(q.cam ? { cameras: String(q.cam).split(',') } : {}) }) },
  {
    path: '/api/smooth',
    action: 'smoothTo',
    params: (m, q, body) => {
      if (body && Array.isArray(body.moves)) return { ...body, ...commonParams(q) };
      const cams = String(q.cam ?? q.camera ?? body?.camera ?? '').split(',').filter(Boolean);
      const src = { ...body, ...q };
      return {
        moves: (cams.length ? cams : ['']).map((camera) => ({ camera, pan: src.pan, tilt: src.tilt, zoom: src.zoom, preset: src.preset })),
        ...commonParams(src),
      };
    },
  },
  { path: '/api/stop', action: 'stop', params: (m, q) => ({ camera: q.cam ?? q.camera }) },
  { path: '/api/home', action: 'home', params: (m, q) => ({ camera: q.cam ?? q.camera }) },
  { path: '/api/transition', action: 'setTransition', params: (m, q) => ({ ...(q.duration !== undefined ? { durationMs: Number(q.duration) * 1000 } : {}), ...(q.durationMs !== undefined ? { durationMs: q.durationMs } : {}), easing: q.easing, useSceneTiming: q.useSceneTiming }) },
  { path: '/api/camera/:cam/track', action: 'toggleTracking', params: (m, q) => ({ camera: m.cam, framing: q.framing }) },
  { path: '/api/camera/:cam/track/on', action: 'startTracking', params: (m, q) => ({ camera: m.cam, framing: q.framing }) },
  { path: '/api/camera/:cam/track/off', action: 'stopTracking', params: (m) => ({ camera: m.cam }) },
  { path: '/api/camera/:cam/track/framing/:framing', action: 'setTrackingFraming', params: (m) => ({ camera: m.cam, framing: m.framing }) },
  { path: '/api/camera/:cam/track/lock/:id', action: 'lockTarget', params: (m) => ({ camera: m.cam, id: m.id }) },
  { path: '/api/camera/:cam/path', action: 'pathPress', params: (m, q) => ({ camera: m.cam, ...commonParams(q) }) },
  { path: '/api/camera/:cam/path/save', action: 'pathSave', params: (m) => ({ camera: m.cam }) },
  { path: '/api/camera/:cam/path/clear', action: 'pathClear', params: (m) => ({ camera: m.cam }) },
  { path: '/api/path/timing', action: 'setPathTiming', params: (m, q) => ({ duration: q.duration, durationMs: q.durationMs, easing: q.easing }) },
  { path: '/api/camera/:cam/afterblack', action: 'afterBlackToggle', params: (m) => ({ camera: m.cam }) },
  { path: '/api/camera/:cam/afterblack/on', action: 'afterBlackArm', params: (m) => ({ camera: m.cam }) },
  { path: '/api/camera/:cam/afterblack/off', action: 'afterBlackCancel', params: (m) => ({ camera: m.cam }) },
  { path: '/api/camera/:cam/afterblack/full/save', action: 'afterBlackSaveFull', params: (m) => ({ camera: m.cam }) },
  { path: '/api/afterblack/off', action: 'afterBlackCancel', params: () => ({ camera: 'all' }) },
  { path: '/api/sim/lights/:state', action: 'simLights', params: (m) => ({ on: m.state === 'on' ? true : m.state === 'off' ? false : undefined }) },
  { path: '/api/track/off', action: 'stopTracking', params: () => ({ camera: 'all' }) },
  { path: '/api/camera/:cam/stop', action: 'stop', params: (m) => ({ camera: m.cam }) },
  { path: '/api/camera/:cam/home', action: 'home', params: (m) => ({ camera: m.cam }) },
  { path: '/api/camera/:cam/preset/:n', action: 'recallPreset', params: (m) => ({ camera: m.cam, preset: m.n }) },
  { path: '/api/camera/:cam/preset/:n/store', action: 'storePreset', params: (m) => ({ camera: m.cam, preset: m.n }) },
  { path: '/api/camera/:cam/jog/stop', action: 'stop', params: (m) => ({ camera: m.cam }) },
  {
    path: '/api/camera/:cam/jog',
    action: 'jog',
    params: (m, q) => ({ camera: m.cam, pan: q.pan, tilt: q.tilt, zoom: q.zoom, speed: q.speed, ttlMs: q.ttl ?? q.ttlMs ?? 1000 }),
  },
  { path: '/api/action/:name', action: null, params: (m, q, body) => ({ ...q, ...(body || {}) }) },
];

// compile "/api/scene/:scene" -> regex once
for (const r of ROUTES) {
  const keys = [];
  const re = r.path.replace(/:([a-z]+)/g, (_, k) => {
    keys.push(k);
    return '([^/]+)';
  });
  r.regex = new RegExp(`^${re}/?$`);
  r.keys = keys;
}

/** @returns {{route:object, match:Object<string,string>}|null} */
function matchRoute(pathname) {
  for (const route of ROUTES) {
    const m = route.regex.exec(pathname);
    if (!m) continue;
    const match = {};
    route.keys.forEach((k, i) => (match[k] = decodeURIComponent(m[i + 1])));
    return { route, match };
  }
  return null;
}

/**
 * Ready-to-paste URLs for the current scenes and cameras.
 * @param {object} state controller.getState()
 * @param {string} base e.g. "http://127.0.0.1:9000"
 * @param {string} token appended as ?token= when set
 */
function endpointCatalog(state, base, token = '') {
  const t = (url) => (token ? `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : url);
  const groups = [];
  groups.push({
    title: 'Scenes (all cameras move together)',
    items: state.scenes.map((s) => ({ label: s.name, method: 'GET', url: t(`${base}/api/scene/${encodeURIComponent(s.id)}`) })),
  });
  groups.push({
    title: 'Scene with custom timing',
    items: state.scenes.slice(0, 1).map((s) => ({
      label: `${s.name} in 8 s, gentle curve`,
      method: 'GET',
      url: t(`${base}/api/scene/${encodeURIComponent(s.id)}?duration=8&easing=easeInOutSine`),
    })),
  });
  const cams = state.cameras;
  const sample = cams[0];
  groups.push({
    title: 'Smooth-to-Point (explicit coordinates)',
    items: sample
      ? [
          { label: `${sample.name} to a point`, method: 'GET', url: t(`${base}/api/smooth?cam=${sample.id}&pan=0&tilt=0&zoom=4000&duration=5`) },
          {
            label: 'Several cameras to one framing, synchronized',
            method: 'POST',
            url: t(`${base}/api/smooth`),
            body: JSON.stringify({ durationMs: 5000, easing: 'easeInOutCubic', moves: cams.slice(0, 3).map((c, i) => ({ camera: c.id, pan: (i - 1) * 400, tilt: 60, zoom: 3000 })) }),
          },
        ]
      : [],
  });
  groups.push({
    title: 'iPad control page',
    items: [{ label: 'Open in Safari on the iPad (same network; Settings → API server → Whole network)', method: 'GET', url: t(`${base}/ipad`) }],
  });
  groups.push({
    title: 'Safety',
    items: [{ label: 'STOP all cameras', method: 'GET', url: t(`${base}/api/stop`) }, { label: 'Home all cameras', method: 'GET', url: t(`${base}/api/home`) }, { label: 'All person tracking off', method: 'GET', url: t(`${base}/api/track/off`) }],
  });
  for (const c of cams) {
    groups.push({
      title: `${c.name} (${c.id})`,
      items: [
        { label: 'Stop', method: 'GET', url: t(`${base}/api/camera/${c.id}/stop`) },
        { label: 'Home', method: 'GET', url: t(`${base}/api/camera/${c.id}/home`) },
        { label: 'Recall camera preset 1', method: 'GET', url: t(`${base}/api/camera/${c.id}/preset/1`) },
        { label: 'Jog left while held (press)', method: 'GET', url: t(`${base}/api/camera/${c.id}/jog?pan=-1&speed=0.4&ttl=3000`) },
        { label: 'Jog stop (release)', method: 'GET', url: t(`${base}/api/camera/${c.id}/jog/stop`) },
        { label: 'Person tracking on/off (toggle)', method: 'GET', url: t(`${base}/api/camera/${c.id}/track`) },
        { label: 'Person tracking on, medium shot', method: 'GET', url: t(`${base}/api/camera/${c.id}/track/on?framing=medium`) },
        { label: 'Person tracking off', method: 'GET', url: t(`${base}/api/camera/${c.id}/track/off`) },
        { label: 'Smooth path (1st press: save the end · then: travel there)', method: 'GET', url: t(`${base}/api/camera/${c.id}/path`) },
        { label: 'Smooth path: save the end again', method: 'GET', url: t(`${base}/api/camera/${c.id}/path/save`) },
        { label: 'After Black on/off', method: 'GET', url: t(`${base}/api/camera/${c.id}/afterblack`) },
        { label: 'After Black: save the full position', method: 'GET', url: t(`${base}/api/camera/${c.id}/afterblack/full/save`) },
      ],
    });
  }
  groups.push({
    title: 'Transition used by scene buttons',
    items: [{ label: 'Set 3 s, cinematic curve', method: 'GET', url: t(`${base}/api/transition?duration=3&easing=easeInOutCubic`) }],
  });
  return groups;
}

module.exports = { ROUTES, REMOTE_ACTIONS, matchRoute, endpointCatalog };
