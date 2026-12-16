// One card per camera: live video (RTSP via ffmpeg, or the simulated studio in test mode),
// analog joystick + zoom rocker, position mini-map, quick "save into scene".

import { h, s, call, toast } from '../lib/dom.js';
import { createJoystick, createRocker } from '../lib/joystick.js';
import { drawSimView, fovFor, simPeopleAt } from '../lib/simview.js';

const JOG_TTL_MS = 700; // dead-man: the camera stops if the UI stops refreshing for this long

// Video on/off per camera, remembered on this device (the iPad and the computer each keep their own).
// Off: this screen neither shows nor (in a browser) downloads the picture. The computer's ffmpeg keeps
// running, because person tracking and After Black need the pictures.
const VIDEO_OFF_KEY = 'ptz-video-off';
const videoOff = new Set((() => {
  try {
    return JSON.parse(localStorage.getItem(VIDEO_OFF_KEY) || '[]');
  } catch {
    return [];
  }
})());
function setVideoOn(id, on) {
  if (on) videoOff.delete(id);
  else videoOff.add(id);
  try {
    localStorage.setItem(VIDEO_OFF_KEY, JSON.stringify([...videoOff]));
  } catch {
    /* storage unavailable */
  }
  window.ptz.setVideoWanted?.(id, on); // browser version: open / close the network stream
}

const deg = (raw, perDeg) => raw / perDeg;
const fmtDeg = (raw, perDeg) => (raw === undefined || raw === null ? '—' : `${deg(raw, perDeg).toFixed(1)}°`);

function createCard(cam, app) {
  // ---------------- video viewport ----------------
  const canvas = h('canvas', { class: 'video-canvas', width: 960, height: 540 });
  const ctx = canvas.getContext('2d');
  const tag = h('span', { class: 'vtag' });
  const fps = h('span', { class: 'vfps' });
  const hud = { pan: h('b'), tilt: h('b'), zoom: h('b') };
  const message = h('div', { class: 'video-msg' });
  // person boxes (drawn by us on top of the picture; click one to follow that person)
  const overlay = h('canvas', { class: 'video-overlay', width: 960, height: 540 });
  const octx = overlay.getContext('2d');
  let boxes = [];
  let trackStatus = 'off';
  const drawBoxes = () => {
    octx.clearRect(0, 0, overlay.width, overlay.height);
    if (trackStatus === 'off') return;
    const W = overlay.width;
    const H = overlay.height;
    for (const b of boxes) {
      const x = b.x * W;
      const y = b.y * H;
      const w = b.w * W;
      const hh = b.h * H;
      octx.lineWidth = b.target ? 4 : 2;
      octx.strokeStyle = b.target ? (b.visible ? '#22c55e' : '#f59e0b') : 'rgba(226,232,240,0.55)';
      octx.setLineDash(b.visible ? [] : [10, 8]);
      octx.strokeRect(x, y, w, hh);
      octx.setLineDash([]);
      const label = `${b.target ? '● ' : ''}#${b.id}`;
      octx.font = '600 22px system-ui, sans-serif';
      const tw = octx.measureText(label).width + 14;
      octx.fillStyle = b.target ? 'rgba(22,163,74,0.9)' : 'rgba(15,23,42,0.75)';
      octx.fillRect(x, Math.max(0, y - 30), tw, 28);
      octx.fillStyle = '#fff';
      octx.fillText(label, x + 7, Math.max(22, y - 8));
    }
  };
  overlay.addEventListener('click', (e) => {
    if (trackStatus === 'off') return;
    const r = overlay.getBoundingClientRect();
    const fx = (e.clientX - r.left) / r.width;
    const fy = (e.clientY - r.top) / r.height;
    const hit = boxes.filter((b) => fx >= b.x && fx <= b.x + b.w && fy >= b.y && fy <= b.y + b.h).sort((a, b) => a.w * a.h - b.w * b.h)[0];
    if (hit) call('lockTarget', { camera: cam.id, id: hit.id }).then((r2) => r2 && toast(`Following person #${hit.id}`, 'ok', 1800));
  });
  const progress = h('div', { class: 'video-progress' }, h('div'));
  const viewport = h('div', { class: 'video' },
    canvas,
    overlay,
    h('div', { class: 'video-cross' }),
    h('div', { class: 'video-top' }, tag, fps),
    message,
    h('div', { class: 'video-hud' },
      h('span', {}, 'P ', hud.pan), h('span', {}, 'T ', hud.tilt), h('span', {}, 'Z ', hud.zoom)),
    progress);

  // live frames: decode off the main thread, always keep only the newest
  let decoding = false;
  let pending = null;
  let lastFrameAt = 0;
  const paint = async (bytes) => {
    if (videoOff.has(cam.id)) return;
    if (decoding) {
      pending = bytes;
      return;
    }
    decoding = true;
    try {
      const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
        canvas.width = bmp.width;
        canvas.height = bmp.height;
      }
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      lastFrameAt = performance.now();
    } catch {
      /* a damaged frame: skip it */
    }
    decoding = false;
    if (pending) {
      const next = pending;
      pending = null;
      paint(next);
    }
  };

  // simulated view: animate smoothly towards the latest reported position
  let simTarget = null;
  let simShown = null;
  let simLoop = 0;
  let simWorld = null; // {tSec, people, receivedAt}
  const simFrame = (now) => {
    if (!simTarget) {
      simLoop = 0;
      return;
    }
    simShown = simShown || { ...simTarget };
    for (const k of ['pan', 'tilt', 'zoom']) simShown[k] += (simTarget[k] - simShown[k]) * 0.35;
    if (canvas.width !== 960) {
      canvas.width = 960;
      canvas.height = 540;
    }
    const people = simWorld ? simPeopleAt(simWorld, simWorld.tSec + (performance.now() - simWorld.receivedAt) / 1000) : [];
    drawSimView(ctx, canvas.width, canvas.height, simShown, now / 1000, simWorld?.lights === false ? [] : people);
    if (simWorld?.lights === false) {
      // test mode "lights off": a blackout (After Black rehearsal)
      ctx.fillStyle = 'rgba(0,0,0,0.93)';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    simLoop = requestAnimationFrame(simFrame);
  };

  // ---------------- controls ----------------
  const speed = h('input', { type: 'range', min: '0.1', max: '1', step: '0.05', value: '0.6', 'aria-label': 'Joystick maximum speed' });
  const stop = () => call('stop', { camera: cam.id }, { quiet: true });
  let stickPT = { pan: 0, tilt: 0 };
  let stickZ = 0;
  const sendJog = () => call('jog', { camera: cam.id, ...stickPT, zoom: stickZ, speed: Number(speed.value), ttlMs: JOG_TTL_MS }, { quiet: true });
  const releaseOne = () => (stickPT.pan || stickPT.tilt || stickZ ? sendJog() : stop());
  const stick = createJoystick({
    label: `${cam.name} pan and tilt`,
    onMove: (v) => {
      stickPT = v;
      sendJog();
    },
    onRelease: () => {
      stickPT = { pan: 0, tilt: 0 };
      releaseOne();
    },
  });
  const rocker = createRocker({
    label: `${cam.name} zoom`,
    onMove: (v) => {
      stickZ = v.zoom;
      sendJog();
    },
    onRelease: () => {
      stickZ = 0;
      releaseOne();
    },
  });

  // mini-map of the whole pan/tilt range
  const map = s('svg', { class: 'minimap', viewBox: '0 0 200 100', preserveAspectRatio: 'none', role: 'img', 'aria-label': `${cam.name} position in its range` });
  const mapAxisX = s('line', { class: 'axis', x1: 0, x2: 200 });
  const mapAxisY = s('line', { class: 'axis', y1: 0, y2: 100 });
  const mapView = s('rect', { class: 'fov' });
  const mapPath = s('line', { class: 'path' });
  const mapTarget = s('circle', { class: 'target', r: 5 });
  const mapHere = s('circle', { class: 'here', r: 3.6 });
  map.append(mapAxisX, mapAxisY, mapView, mapPath, mapTarget, mapHere);
  const zoomFill = h('div', { class: 'fill' });
  const zoomTick = h('div', { class: 'tick' });
  const zoombar = h('div', { class: 'zoombar mini', title: 'Zoom (wide at the bottom)' }, zoomFill, zoomTick);

  const sceneSelect = h('select', { class: 'input', 'aria-label': 'Scene to save into' });
  const saveBtn = h('button', {
    class: 'btn small',
    text: '📷 Save to scene',
    title: 'Store this camera\'s current position into the chosen scene',
    on: {
      click: async () => {
        if (!sceneSelect.value) return;
        const r = await call('saveScene', { id: sceneSelect.value, cameras: [cam.id] });
        if (r?.saved[cam.id]) toast(`${cam.name} saved into “${sceneSelect.selectedOptions[0].textContent}”`, 'ok');
      },
    },
  });

  // ---------------- person tracking ----------------
  const trackBtn = h('button', { class: 'btn small track-btn', text: '👤 Track', title: 'The camera follows a person it sees' });
  const framing = h('select', { class: 'input small', 'aria-label': 'Framing while tracking' },
    h('option', { value: 'keep', text: 'Keep zoom' }), h('option', { value: 'wide', text: 'Wide' }),
    h('option', { value: 'medium', text: 'Medium shot' }), h('option', { value: 'close', text: 'Close-up' }));
  const trackStatusEl = h('span', { class: 'track-status' });
  const unlock = h('button', { class: 'btn small ghost', text: 'Auto', title: 'Follow the most prominent person again', hidden: true, on: { click: () => call('lockTarget', { camera: cam.id, id: 'auto' }) } });
  const needFiles = h('button', { class: 'btn small local-only', text: '⬇ Detector needed', hidden: true, on: { click: () => app.openSettings('Tracking') } });
  let trackingOn = false;
  trackBtn.addEventListener('click', async () => {
    const r = trackingOn ? await call('stopTracking', { camera: cam.id }) : await call('startTracking', { camera: cam.id, framing: framing.value });
    if (r && !trackingOn) toast('Tracking: click a person in the picture to follow someone else', 'info', 3500);
  });
  framing.addEventListener('change', () => call('setTrackingFraming', { camera: cam.id, framing: framing.value }));
  const trackBar = h('div', { class: 'track-bar' }, trackBtn, framing, trackStatusEl, unlock, needFiles);

  let lastState = null;
  let lastCam = cam;
  const videoBtn = h('button', {
    class: 'btn small video-toggle',
    on: {
      click: () => {
        setVideoOn(cam.id, videoOff.has(cam.id));
        if (lastState) update(lastCam, lastState);
      },
    },
  });

  const name = h('div', { class: 'cam-name' });
  const addr = h('div', { class: 'cam-addr' });
  const dot = h('span', { class: 'dot' });
  const badges = h('div', { class: 'badges' });
  const error = h('div', { class: 'cam-error' });

  const el = h('section', { class: 'panel cam' },
    h('div', { class: 'cam-head' }, dot, h('div', { class: 'cam-title' }, name, addr), badges,
      videoBtn,
      h('button', { class: 'btn icon-only ghost', text: '⌂', title: 'Home', 'aria-label': 'Home', on: { click: () => call('home', { camera: cam.id }) } }),
      h('button', { class: 'btn icon-only danger', text: '■', title: 'Stop this camera', 'aria-label': 'Stop', on: { click: stop } })),
    // picture on one side, every tool on the other (side by side when it is the only camera)
    h('div', { class: 'cam-body' },
      h('div', { class: 'cam-main' }, viewport),
      h('div', { class: 'cam-tools' },
        trackBar,
        error,
        h('div', { class: 'cam-controls' },
          stick,
          rocker,
          h('div', { class: 'cam-side' },
            h('div', { class: 'map-row' }, map, zoombar),
            h('label', { class: 'field' }, h('span', { text: 'Joystick max speed' }), speed),
            h('button', { class: 'btn small', text: '→ Smooth-to-Point…', on: { click: () => app.focusSmooth(cam.id) } }))),
        h('div', { class: 'cam-foot' }, sceneSelect, saveBtn))));

  let sceneKey = '';
  function update(c, state) {
    lastState = state;
    lastCam = c;
    const showVideo = !videoOff.has(c.id);
    videoBtn.classList.toggle('off', !showVideo);
    videoBtn.textContent = showVideo ? '📺 Video on' : '📺 Video off';
    videoBtn.setAttribute('aria-pressed', String(showVideo));
    videoBtn.title = showVideo ? 'Video on – click to turn the picture off on this screen' : 'Video off – click to show the picture again';
    videoBtn.setAttribute('aria-label', videoBtn.title);
    el.classList.toggle('video-off', !showVideo);
    name.textContent = c.name;
    addr.textContent = c.simulate ? 'simulated camera' : `${c.ip || 'no IP'} · ${c.protocol}:${c.port}`;
    dot.className = `dot ${!c.enabled ? '' : c.online ? (c.simulate ? 'sim' : 'ok') : 'bad'}`;
    el.classList.toggle('offline', !c.online);
    el.classList.toggle('moving', c.moving);
    badges.replaceChildren(
      ...(c.moving ? [h('span', { class: 'badge moving', text: 'moving' })] : []),
      ...(c.jogging ? [h('span', { class: 'badge moving', text: 'joystick' })] : []),
      ...(!c.enabled ? [h('span', { class: 'badge', text: 'disabled' })] : []),
    );
    error.textContent = !c.online && c.enabled ? `No answer from the camera${c.error ? `: ${c.error}` : ''}` : '';

    const p = c.position;
    const L = c.limits;
    const zf = p ? (p.zoom - L.zoom[0]) / (L.zoom[1] - L.zoom[0]) : 0;
    hud.pan.textContent = p ? fmtDeg(p.pan, c.unitsPerDegree.pan) : '—';
    hud.tilt.textContent = p ? fmtDeg(p.tilt, c.unitsPerDegree.tilt) : '—';
    hud.zoom.textContent = p ? `${Math.round(zf * 100)}%` : '—';

    // ---- person tracking ----
    const tk = c.tracking || { on: false };
    const setup = state.trackingSetup || {};
    trackingOn = !!tk.on;
    trackStatus = tk.on ? tk.status || 'searching' : 'off';
    trackBtn.classList.toggle('on', trackingOn);
    trackBtn.textContent = trackingOn ? '👤 Tracking' : '👤 Track';
    if (document.activeElement !== framing) framing.value = tk.on ? tk.framing : framing.value;
    const missing = !c.simulate && setup.enabled !== false && !setup.ready;
    needFiles.hidden = !missing || trackingOn;
    trackBtn.disabled = !c.enabled;
    trackStatusEl.className = `track-status ${trackStatus}`;
    trackStatusEl.textContent = !tk.on ? '' : trackStatus === 'tracking' ? (tk.locked ? 'following the chosen person' : 'following') : trackStatus === 'lost' ? 'lost – waiting' : 'looking for a person…';
    unlock.hidden = !(tk.on && tk.locked);
    if (!tk.on && boxes.length) {
      boxes = [];
      drawBoxes();
    }
    if (state.simWorld) simWorld = { ...state.simWorld, receivedAt: performance.now() };

    // ---- video source ----
    const v = state.video?.streams?.[c.id];
    if (!showVideo) {
      simTarget = null;
      tag.textContent = 'VIDEO OFF';
      tag.className = 'vtag';
      fps.textContent = '';
      message.hidden = false;
      message.textContent = 'Video off on this screen – press “📺 Video off” to show it again';
      ctx.fillStyle = '#05070d';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    } else if (c.simulate) {
      tag.textContent = 'SIM';
      tag.className = 'vtag sim';
      fps.textContent = '';
      message.hidden = true;
      if (p) {
        simTarget = { pan: deg(p.pan, c.unitsPerDegree.pan), tilt: deg(p.tilt, c.unitsPerDegree.tilt), zoom: zf };
        if (!simLoop) simLoop = requestAnimationFrame(simFrame);
      }
    } else {
      simTarget = null;
      const live = v?.state === 'live' && performance.now() - lastFrameAt < 3000;
      tag.textContent = live ? 'LIVE' : 'NO VIDEO';
      tag.className = `vtag ${live ? 'live' : ''}`;
      fps.textContent = live && v.fps ? `${v.fps} fps` : '';
      message.hidden = live;
      if (!live) {
        message.textContent = !c.videoUrl
          ? 'No video address. Add the camera\'s RTSP URL in Settings → Cameras.'
          : !state.video?.available
            ? 'ffmpeg not found – live video needs it (it is included in the .dmg; or: brew install ffmpeg).'
            : v?.state === 'error'
              ? `Video: ${v.error} – retrying…`
              : 'Connecting to the video stream…';
        if (performance.now() - lastFrameAt > 3000) {
          ctx.fillStyle = '#05070d';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
      }
    }

    // ---- progress bar of a running move ----
    const m = state.motion;
    progress.hidden = !(c.moving && m.running);
    if (c.moving && m.running) progress.firstChild.style.width = `${(m.progress * 100).toFixed(1)}%`;

    // ---- mini-map ----
    const x = (pan) => ((pan - L.pan[0]) / (L.pan[1] - L.pan[0])) * 200;
    const y = (tilt) => 100 - ((tilt - L.tilt[0]) / (L.tilt[1] - L.tilt[0])) * 100;
    mapAxisX.setAttribute('y1', y(0));
    mapAxisX.setAttribute('y2', y(0));
    mapAxisY.setAttribute('x1', x(0));
    mapAxisY.setAttribute('x2', x(0));
    mapHere.style.display = p ? '' : 'none';
    mapView.style.display = p ? '' : 'none';
    if (p) {
      mapHere.setAttribute('cx', x(p.pan));
      mapHere.setAttribute('cy', y(p.tilt));
      // the field of view as a box, so the map shows how tight the shot is
      const fovUnits = fovFor(zf) * c.unitsPerDegree.pan;
      const w = (fovUnits / (L.pan[1] - L.pan[0])) * 200;
      const hgt = ((fovUnits * 9) / 16 / (L.tilt[1] - L.tilt[0])) * 100;
      mapView.setAttribute('x', x(p.pan) - w / 2);
      mapView.setAttribute('y', y(p.tilt) - hgt / 2);
      mapView.setAttribute('width', w);
      mapView.setAttribute('height', hgt);
    }
    const tgt = c.target;
    mapTarget.style.display = tgt ? '' : 'none';
    mapPath.style.display = tgt && p ? '' : 'none';
    if (tgt) {
      mapTarget.setAttribute('cx', x(tgt.pan));
      mapTarget.setAttribute('cy', y(tgt.tilt));
      if (p) {
        mapPath.setAttribute('x1', x(p.pan));
        mapPath.setAttribute('y1', y(p.tilt));
        mapPath.setAttribute('x2', x(tgt.pan));
        mapPath.setAttribute('y2', y(tgt.tilt));
      }
    }
    zoomFill.style.height = `${(zf * 100).toFixed(1)}%`;
    zoomTick.style.display = tgt ? '' : 'none';
    if (tgt) zoomTick.style.bottom = `${(((tgt.zoom - L.zoom[0]) / (L.zoom[1] - L.zoom[0])) * 100).toFixed(1)}%`;

    const key = JSON.stringify(state.scenes.map((sc) => [sc.id, sc.name]));
    if (key !== sceneKey) {
      sceneKey = key;
      const keep = sceneSelect.value;
      sceneSelect.replaceChildren(...state.scenes.map((sc) => h('option', { value: sc.id, text: sc.name })));
      if (keep) sceneSelect.value = keep;
    }
    saveBtn.disabled = !state.scenes.length || !c.online;
  }

  return {
    el,
    update,
    frame: paint,
    boxes(b) {
      boxes = b.boxes || [];
      trackStatus = b.status || 'off';
      drawBoxes();
    },
  };
}

export function createCameras(root, app) {
  const cards = new Map();
  let key = '';
  window.ptz.onFrame?.((id, bytes) => cards.get(id)?.frame(bytes));
  window.ptz.onBoxes?.((b) => cards.get(b.camera)?.boxes(b));
  return {
    update(state) {
      const k = state.cameras.map((c) => c.id).join(',');
      if (k !== key) {
        key = k;
        // one camera: the whole window is one screen (no scrolling), see .layout.fit in styles.css
        root.classList.toggle('single', state.cameras.length === 1);
        root.parentElement?.classList.toggle('fit', state.cameras.length === 1);
        root.replaceChildren();
        cards.clear();
        if (!state.cameras.length) {
          root.append(h('div', { class: 'panel empty' }, 'No cameras configured. Open Settings to add your PTC-145T cameras.'));
        }
        for (const c of state.cameras) {
          const card = createCard(c, app);
          cards.set(c.id, card);
          root.append(card.el);
        }
      }
      for (const c of state.cameras) cards.get(c.id)?.update(c, state);
    },
  };
}
