// One card per camera: live position, joystick, home/stop, quick "save into scene".

import { h, s, call, toast } from '../lib/dom.js';

const JOG_REFRESH_MS = 250; // the main process stops the camera if no refresh arrives within ttlMs
const JOG_TTL_MS = 700;

function degrees(raw, perDeg) {
  return raw === undefined || raw === null ? '—' : `${(raw / perDeg).toFixed(1)}°`;
}

function createCard(cam, app) {
  const pad = s('svg', { class: 'pad', viewBox: '0 0 200 120', preserveAspectRatio: 'none', role: 'img', 'aria-label': `${cam.name} pan/tilt position` });
  for (let i = 1; i < 8; i++) pad.append(s('line', { class: 'grid', x1: i * 25, y1: 0, x2: i * 25, y2: 120 }));
  for (let i = 1; i < 6; i++) pad.append(s('line', { class: 'grid', x1: 0, y1: i * 20, x2: 200, y2: i * 20 }));
  const axisX = s('line', { class: 'axis', x1: 0, x2: 200 });
  const axisY = s('line', { class: 'axis', y1: 0, y2: 120 });
  const path = s('line', { class: 'path' });
  const target = s('circle', { class: 'target', r: 6 });
  const here = s('circle', { class: 'here', r: 4.5 });
  pad.append(axisX, axisY, path, target, here);

  const zoomFill = h('div', { class: 'fill' });
  const zoomTick = h('div', { class: 'tick' });
  const zoombar = h('div', { class: 'zoombar', title: 'Zoom (wide at the bottom)' }, zoomFill, zoomTick);

  const val = { pan: h('b'), tilt: h('b'), zoom: h('b') };
  const raw = { pan: h('small'), tilt: h('small'), zoom: h('small') };
  const readout = h('div', { class: 'readout' },
    h('div', {}, h('span', { text: 'Pan' }), val.pan, raw.pan),
    h('div', {}, h('span', { text: 'Tilt' }), val.tilt, raw.tilt),
    h('div', {}, h('span', { text: 'Zoom' }), val.zoom, raw.zoom));

  // ---- joystick ----
  const speed = h('input', { type: 'range', min: '0.05', max: '1', step: '0.05', value: '0.4', 'aria-label': 'Jog speed' });
  let jogTimer = null;
  const startJog = (btn, dir) => {
    btn.classList.add('held');
    const send = () => call('jog', { camera: cam.id, ...dir, speed: Number(speed.value), ttlMs: JOG_TTL_MS }, { quiet: true });
    send();
    clearInterval(jogTimer);
    jogTimer = setInterval(send, JOG_REFRESH_MS);
  };
  const endJog = (btn) => {
    if (!jogTimer) return;
    btn.classList.remove('held');
    clearInterval(jogTimer);
    jogTimer = null;
    call('stop', { camera: cam.id }, { quiet: true });
  };
  const jogButton = (label, dir, title) => {
    const b = h('button', { class: 'btn', text: label, title, 'aria-label': title });
    b.addEventListener('pointerdown', (e) => {
      b.setPointerCapture(e.pointerId);
      startJog(b, dir);
    });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, () => endJog(b));
    return b;
  };
  const dpad = h('div', { class: 'dpad' },
    jogButton('↖', { pan: -1, tilt: 1 }, 'Up left'), jogButton('↑', { tilt: 1 }, 'Tilt up'), jogButton('↗', { pan: 1, tilt: 1 }, 'Up right'),
    jogButton('←', { pan: -1 }, 'Pan left'),
    h('button', { class: 'btn', text: '⌂', title: 'Home', on: { click: () => call('home', { camera: cam.id }) } }),
    jogButton('→', { pan: 1 }, 'Pan right'),
    jogButton('↙', { pan: -1, tilt: -1 }, 'Down left'), jogButton('↓', { tilt: -1 }, 'Tilt down'), jogButton('↘', { pan: 1, tilt: -1 }, 'Down right'));
  const zoomBtns = h('div', { class: 'zoom-btns' }, jogButton('T +', { zoom: 1 }, 'Zoom in (tele)'), jogButton('W −', { zoom: -1 }, 'Zoom out (wide)'));

  const sceneSelect = h('select', { class: 'input', 'aria-label': 'Scene to save into' });
  const saveBtn = h('button', {
    class: 'btn small',
    text: 'Save to scene',
    title: 'Store this camera\'s current position into the chosen scene',
    on: {
      click: async () => {
        if (!sceneSelect.value) return;
        const r = await call('saveScene', { id: sceneSelect.value, cameras: [cam.id] });
        if (r?.saved[cam.id]) toast(`${cam.name} saved into “${sceneSelect.selectedOptions[0].textContent}”`, 'ok');
      },
    },
  });

  const name = h('div', { class: 'cam-name' });
  const addr = h('div', { class: 'cam-addr' });
  const dot = h('span', { class: 'dot' });
  const badges = h('div', { class: 'row' });
  const error = h('div', { class: 'cam-error' });

  const el = h('section', { class: 'panel cam' },
    h('div', { class: 'cam-head' }, dot, h('div', {}, name, addr), h('div', { class: 'spacer' }), badges),
    h('div', { class: 'cam-body' }, pad, zoombar, readout),
    h('div', { class: 'cam-controls' }, dpad, zoomBtns,
      h('div', { class: 'cam-side' },
        h('label', { class: 'field' }, h('span', { text: 'Joystick speed' }), speed),
        h('div', { class: 'row' },
          h('button', { class: 'btn small danger', text: '■ Stop', on: { click: () => call('stop', { camera: cam.id }) } }),
          h('button', { class: 'btn small', text: '→ Smooth-to-Point…', on: { click: () => app.focusSmooth(cam.id) } })))),
    error,
    h('div', { class: 'cam-foot' }, sceneSelect, saveBtn));

  let sceneKey = '';
  function update(c, state) {
    name.textContent = c.name;
    addr.textContent = c.simulate ? 'simulated camera' : `${c.ip || 'no IP'} · ${c.protocol}:${c.port}`;
    dot.className = `dot ${!c.enabled ? '' : c.online ? (c.simulate ? 'sim' : 'ok') : 'bad'}`;
    el.classList.toggle('offline', !c.online);
    badges.replaceChildren(
      ...(c.simulate ? [h('span', { class: 'badge sim', text: 'sim' })] : []),
      ...(c.moving ? [h('span', { class: 'badge moving', text: 'moving' })] : []),
      ...(c.jogging ? [h('span', { class: 'badge moving', text: 'jog' })] : []),
      ...(!c.enabled ? [h('span', { class: 'badge', text: 'disabled' })] : []),
    );
    error.textContent = !c.online && c.enabled ? `Not responding${c.error ? `: ${c.error}` : ''}` : '';

    const L = c.limits;
    const x = (p) => ((p - L.pan[0]) / (L.pan[1] - L.pan[0])) * 200;
    const y = (t) => 120 - ((t - L.tilt[0]) / (L.tilt[1] - L.tilt[0])) * 120;
    axisX.setAttribute('y1', y(0));
    axisX.setAttribute('y2', y(0));
    axisY.setAttribute('x1', x(0));
    axisY.setAttribute('x2', x(0));
    const p = c.position;
    here.style.display = p ? '' : 'none';
    if (p) {
      here.setAttribute('cx', x(p.pan));
      here.setAttribute('cy', y(p.tilt));
    }
    const tgt = c.target; // destination of the running Smooth-to-Point move
    target.style.display = tgt ? '' : 'none';
    path.style.display = tgt && p ? '' : 'none';
    if (tgt) {
      target.setAttribute('cx', x(tgt.pan));
      target.setAttribute('cy', y(tgt.tilt));
      if (p) {
        path.setAttribute('x1', x(p.pan));
        path.setAttribute('y1', y(p.tilt));
        path.setAttribute('x2', x(tgt.pan));
        path.setAttribute('y2', y(tgt.tilt));
      }
    }
    const zf = p ? (p.zoom - L.zoom[0]) / (L.zoom[1] - L.zoom[0]) : 0;
    zoomFill.style.height = `${(zf * 100).toFixed(1)}%`;
    zoomTick.style.display = tgt ? '' : 'none';
    if (tgt) zoomTick.style.bottom = `${(((tgt.zoom - L.zoom[0]) / (L.zoom[1] - L.zoom[0])) * 100).toFixed(1)}%`;

    val.pan.textContent = degrees(p?.pan, c.unitsPerDegree.pan);
    val.tilt.textContent = degrees(p?.tilt, c.unitsPerDegree.tilt);
    val.zoom.textContent = p ? `${Math.round(zf * 100)}%` : '—';
    raw.pan.textContent = p ? String(p.pan) : '';
    raw.tilt.textContent = p ? String(p.tilt) : '';
    raw.zoom.textContent = p ? String(p.zoom) : '';

    const key = JSON.stringify(state.scenes.map((sc) => [sc.id, sc.name]));
    if (key !== sceneKey) {
      sceneKey = key;
      const keep = sceneSelect.value;
      sceneSelect.replaceChildren(...state.scenes.map((sc) => h('option', { value: sc.id, text: sc.name })));
      if (keep) sceneSelect.value = keep;
    }
    saveBtn.disabled = !state.scenes.length || !c.online;
  }

  return { el, update };
}

export function createCameras(root, app) {
  const cards = new Map();
  let key = '';
  return {
    update(state) {
      const k = state.cameras.map((c) => c.id).join(',');
      if (k !== key) {
        key = k;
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
