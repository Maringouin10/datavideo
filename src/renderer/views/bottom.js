// Bottom panel tabs: Smooth-to-Point builder, Stream Deck URLs, Log.

import { h, s, call, toast, fmtSeconds } from '../lib/dom.js';

// ------------------------------------------------------------------------------------------
// Easing curves (same formulas as the main process, for the preview only)
const CURVES = {
  linear: (u) => u,
  easeInOutSine: (u) => -(Math.cos(Math.PI * u) - 1) / 2,
  easeInOutQuad: (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2),
  easeInOutCubic: (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2),
  easeInOutQuart: (u) => (u < 0.5 ? 8 * u ** 4 : 1 - Math.pow(-2 * u + 2, 4) / 2),
  smootherstep: (u) => u * u * u * (u * (u * 6 - 15) + 10),
  easeOutCubic: (u) => 1 - Math.pow(1 - u, 3),
  easeInCubic: (u) => u * u * u,
};

function createSmooth(app) {
  const W = 320;
  const H = 150;
  const PAD = 18;
  const curve = s('svg', { class: 'curve', viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Easing curve preview' },
    s('defs', {}, s('linearGradient', { id: 'grad', x1: '0', x2: '1' }, s('stop', { offset: '0', 'stop-color': '#6366f1' }), s('stop', { offset: '1', 'stop-color': '#22d3ee' }))),
    s('line', { class: 'guide', x1: PAD, y1: H - PAD, x2: W - PAD, y2: H - PAD }),
    s('line', { class: 'guide', x1: PAD, y1: PAD, x2: PAD, y2: H - PAD }),
    s('text', { x: W - PAD, y: H - 4, 'text-anchor': 'end' }, 'time →'),
    s('text', { x: 4, y: PAD - 6 }, 'progress (every axis)'));
  const line = s('path', { class: 'line' });
  const marker = s('circle', { class: 'marker', r: 5 });
  curve.append(line, marker);
  const px = (u) => PAD + u * (W - 2 * PAD);
  const py = (v) => H - PAD - v * (H - 2 * PAD);

  const rows = h('div', { class: 'targets' });
  const info = h('div', { class: 'note' });
  const inputs = new Map(); // camId -> {check, pan, tilt, zoom}
  let key = '';
  let drawn = '';

  const run = h('button', {
    class: 'btn primary',
    text: '▶ Run Smooth-to-Point',
    on: {
      click: async () => {
        const moves = [];
        for (const [camera, f] of inputs) {
          if (!f.check.checked) continue;
          const m = { camera };
          for (const a of ['pan', 'tilt', 'zoom']) if (f[a].value !== '') m[a] = Number(f[a].value);
          moves.push(m);
        }
        if (!moves.length) return toast('Tick at least one camera', 'warn');
        const r = await call('smoothTo', { moves });
        if (r) {
          info.className = r.extended ? 'note warn' : 'note';
          info.textContent = r.extended
            ? `Lengthened to ${fmtSeconds(r.durationMs)} – ${r.limitedBy} cannot move that far in ${fmtSeconds(r.requestedMs)}.`
            : `Moving ${moves.length} camera(s) in ${fmtSeconds(r.durationMs)}, all axes in step.`;
          const warn = r.cameras.flatMap((c) => c.warnings.map((w) => `${c.camera}: ${w}`));
          if (warn.length) toast(warn.join(' · '), 'warn', 7000);
        }
        return undefined;
      },
    },
  });

  const el = h('div', { class: 'smooth' },
    h('div', {},
      h('p', { class: 'note' }, 'Pan, tilt and zoom of every ticked camera start together, follow the same easing curve and arrive at the same instant. Values are raw VISCA units – “Use current” copies the live position.'),
      rows,
      h('div', { class: 'row', style: { display: 'flex', gap: '10px', marginTop: '12px', alignItems: 'center' } }, run, info)),
    h('div', {}, curve, h('p', { class: 'note', text: 'Duration and curve come from the Transition controls above.' })));

  function build(state) {
    rows.replaceChildren(h('div', { class: 'h', text: 'Camera' }), h('div', { class: 'h', text: 'Pan' }), h('div', { class: 'h', text: 'Tilt' }), h('div', { class: 'h', text: 'Zoom' }), h('div'));
    inputs.clear();
    state.cameras.forEach((c, i) => {
      const f = {
        check: h('input', { type: 'checkbox', checked: i === 0 }),
        pan: h('input', { class: 'input', type: 'number', step: '1', min: c.limits.pan[0], max: c.limits.pan[1] }),
        tilt: h('input', { class: 'input', type: 'number', step: '1', min: c.limits.tilt[0], max: c.limits.tilt[1] }),
        zoom: h('input', { class: 'input', type: 'number', step: '1', min: c.limits.zoom[0], max: c.limits.zoom[1] }),
      };
      inputs.set(c.id, f);
      const copy = () => {
        const cam = app.state.cameras.find((x) => x.id === c.id);
        if (!cam?.position) return toast(`${c.name} has not reported a position`, 'warn');
        for (const a of ['pan', 'tilt', 'zoom']) f[a].value = cam.position[a];
        return undefined;
      };
      rows.append(h('label', { class: 'inline' }, f.check, c.name), f.pan, f.tilt, f.zoom, h('button', { class: 'btn small', text: 'Use current', on: { click: copy } }));
    });
  }

  return {
    el,
    focus(cameraId) {
      for (const [id, f] of inputs) f.check.checked = id === cameraId;
      const f = inputs.get(cameraId);
      const cam = app.state.cameras.find((x) => x.id === cameraId);
      if (f && cam?.position) for (const a of ['pan', 'tilt', 'zoom']) f[a].value = cam.position[a];
      f?.pan.focus();
    },
    update(state) {
      const k = state.cameras.map((c) => c.id).join();
      if (k !== key) {
        key = k;
        build(state);
      }
      const name = state.transition.easing;
      if (name !== drawn) {
        drawn = name;
        const fn = CURVES[name] || CURVES.linear;
        let d = '';
        for (let i = 0; i <= 80; i++) d += `${i ? 'L' : 'M'}${px(i / 80).toFixed(1)},${py(fn(i / 80)).toFixed(1)}`;
        line.setAttribute('d', d);
      }
      const m = state.motion;
      const fn = CURVES[name] || CURVES.linear;
      const u = m.running ? Math.min(1, m.elapsedMs / m.durationMs) : 0;
      marker.setAttribute('cx', px(u));
      marker.setAttribute('cy', py(m.running ? m.progress : fn(0)));
      marker.style.opacity = m.running ? '1' : '0.35';
    },
  };
}

// ------------------------------------------------------------------------------------------

function createStreamDeck() {
  const list = h('div', { class: 'endpoints' });
  const head = h('p', { class: 'note' });
  let lastKey = '';
  const el = h('div', {},
    head,
    h('p', { class: 'note' }, 'Bitfocus Companion: add the “Generic HTTP Requests” connection, set Base URL to the address above, then give each button a GET action with the path shown. Native Stream Deck: use any “web request / API” plugin with the full URL. Full guide: docs/STREAMDECK.md.'),
    list);

  async function refresh() {
    const r = await call('getEndpoints', {}, { quiet: true });
    if (!r) return;
    head.replaceChildren(r.baseUrl ? h('span', {}, 'API server: ', h('code', { text: r.baseUrl }), ' · WebSocket: ', h('code', { text: `${r.baseUrl.replace('http', 'ws')}/ws` })) : h('span', { class: 'warn', text: 'The API server is not running – check Settings → API server.' }));
    list.replaceChildren(...r.groups.filter((g) => g.items.length).map((g) => h('div', { class: 'ep-group' },
      h('h4', { text: g.title }),
      ...g.items.map((i) => h('div', { class: 'ep', title: i.body ? `JSON body: ${i.body}` : i.url },
        h('span', { class: `method ${i.method === 'POST' ? 'post' : ''}`, text: i.method }),
        h('span', { class: 'label', text: i.label }),
        h('code', { text: r.baseUrl && i.url.startsWith(r.baseUrl) ? i.url.slice(r.baseUrl.length) : i.url }),
        h('button', {
          class: 'btn small',
          text: 'Copy',
          on: { click: async () => (await call('copyText', { text: i.body ? `${i.url}\n${i.body}` : i.url })) && toast('Copied', 'ok', 1200) },
        }),
        i.method === 'GET'
          ? h('button', { class: 'btn small', text: 'Test', title: 'Run it now (same as pressing the key)', on: { click: () => fetchTest(i.url) } })
          : null)))));
  }

  // The renderer may not open network connections (CSP), so "Test" runs the equivalent action.
  async function fetchTest(url) {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean); // api, scene, id ...
    const q = Object.fromEntries(u.searchParams);
    if (parts[1] === 'scene') return call('recallScene', { id: decodeURIComponent(parts[2]), duration: q.duration, easing: q.easing });
    if (parts[1] === 'smooth') return call('smoothTo', { moves: [{ camera: q.cam, pan: q.pan, tilt: q.tilt, zoom: q.zoom }], duration: q.duration, easing: q.easing });
    if (parts[1] === 'stop') return call('stop', {});
    if (parts[1] === 'home') return call('home', {});
    if (parts[1] === 'transition') return call('setTransition', { durationMs: Number(q.duration) * 1000, easing: q.easing });
    if (parts[1] === 'camera') {
      const camera = parts[2];
      if (parts[3] === 'stop' || parts[4] === 'stop') return call('stop', { camera });
      if (parts[3] === 'home') return call('home', { camera });
      if (parts[3] === 'preset') return call('recallPreset', { camera, preset: Number(parts[4]) });
      if (parts[3] === 'jog') return call('jog', { camera, pan: q.pan, tilt: q.tilt, zoom: q.zoom, speed: q.speed, ttlMs: 800 });
    }
    return toast('Use this one from Companion / Stream Deck', 'warn');
  }

  return {
    el,
    update(state) {
      const k = JSON.stringify([state.scenes.map((x) => x.id), state.cameras.map((x) => x.id), state.server]);
      if (k !== lastKey) {
        lastKey = k;
        refresh();
      }
    },
  };
}

// ------------------------------------------------------------------------------------------

function createLog() {
  const box = h('div', { class: 'log' });
  const verbose = h('input', { type: 'checkbox', on: { change: () => call('setVerbose', { verbose: verbose.checked }) } });
  const el = h('div', {},
    h('div', { class: 'row', style: { display: 'flex', gap: '12px', marginBottom: '8px', alignItems: 'center' } },
      h('label', { class: 'inline', title: 'Also log every VISCA message (very chatty while moving)' }, verbose, 'Show VISCA traffic'),
      h('button', { class: 'btn small', text: 'Copy log', on: { click: () => call('copyText', { text: [...box.children].map((n) => n.textContent).join('\n') }).then((ok) => ok && toast('Log copied', 'ok', 1200)) } }),
      h('button', { class: 'btn small', text: 'Clear', on: { click: () => box.replaceChildren() } })),
    box);
  const add = (e) => {
    const stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 4;
    box.append(h('div', { class: `log-line ${e.level}` },
      h('span', { class: 'ts', text: new Date(e.ts).toLocaleTimeString() }),
      h('span', { class: 'lvl', text: e.level }),
      h('span', { class: 'scope', text: e.scope }),
      h('span', { text: e.msg })));
    while (box.children.length > 500) box.firstChild.remove();
    if (stick) box.scrollTop = box.scrollHeight;
  };
  call('getLog', { limit: 200 }, { quiet: true }).then((entries) => entries?.forEach(add));
  return { el, add, update: (state) => { verbose.checked = state.verbose; } };
}

// ------------------------------------------------------------------------------------------

export function createBottom(root, app) {
  const views = { smooth: createSmooth(app), streamdeck: createStreamDeck(), log: createLog() };
  const labels = { smooth: 'Smooth-to-Point', streamdeck: 'Stream Deck / API', log: 'Log' };
  const body = h('div', { class: 'tab-body' });
  const tabs = h('div', { class: 'tabs', role: 'tablist' });
  let current = 'smooth';
  // Folding (only has an effect in the one-screen layout, .layout.fit): the tabs stay visible,
  // the content opens on demand so the camera keeps the room. Remembered between launches.
  const stored = (() => {
    try {
      return localStorage.getItem('ptz-bottom-open');
    } catch {
      return null;
    }
  })();
  let open = stored === '1';
  const fold = h('button', { class: 'tab fold', title: 'Show / hide this panel', 'aria-label': 'Show or hide this panel' });
  const setOpen = (on) => {
    open = on;
    root.classList.toggle('collapsed', !open);
    fold.textContent = open ? '▾ Hide' : '▴ Show';
    try {
      localStorage.setItem('ptz-bottom-open', open ? '1' : '0');
    } catch {
      /* storage unavailable */
    }
  };
  fold.addEventListener('click', () => setOpen(!open));
  const show = (name, { toggle = false } = {}) => {
    if (toggle && name === current) return setOpen(!open);
    current = name;
    for (const b of tabs.children) b.classList.toggle('active', b.dataset.tab === name);
    body.replaceChildren(views[name].el);
    if (toggle) setOpen(true);
    return undefined;
  };
  for (const name of Object.keys(views)) {
    tabs.append(h('button', { class: 'tab', role: 'tab', dataset: { tab: name }, text: labels[name], on: { click: () => show(name, { toggle: true }) } }));
  }
  tabs.append(h('span', { class: 'spacer' }), fold);
  root.append(tabs, body);
  show(current);
  setOpen(open);
  return {
    log: views.log,
    focusSmooth(id) {
      show('smooth');
      setOpen(true);
      views.smooth.focus(id);
      root.scrollIntoView({ behavior: 'smooth', block: 'end' });
    },
    update(state) {
      for (const v of Object.values(views)) v.update(state);
    },
  };
}
