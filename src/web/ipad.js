// PTZ Director – iPad control page.
//
// Served by the app's own server (http://<computer>:9000/ipad) and driven entirely through the
// WebSocket /ws: the same actions as the app and the Stream Deck, and the same live state.
// Plain script, no build step, no dependency. Text always goes through textContent.
'use strict';

(() => {
  const token = new URLSearchParams(location.search).get('token') || '';
  const HOLD_MS = 700;
  const DURATIONS = [2, 3, 5, 8, 12, 20];

  // ---------------------------------------------------------------- helpers
  const $ = (id) => document.getElementById(id);
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return el;
  }
  function toast(text, kind = 'info', ms = 3500) {
    const el = h('div', { class: `toast ${kind}`, text });
    $('toasts').append(el);
    setTimeout(() => el.remove(), ms);
  }
  const setText = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
  };
  const fmtPos = (p) => (p ? `pan ${p.pan} · tilt ${p.tilt} · zoom ${p.zoom}` : '');

  /**
   * Tap = onTap, hold = onHold (if given). Uses pointer events so it works with fingers and a mouse;
   * the button shows a filling bar while held.
   */
  function pressable(el, { onTap, onHold }) {
    let timer = null;
    let fired = false;
    let active = false;
    const end = (cancelled) => {
      if (!active) return;
      active = false;
      clearTimeout(timer);
      el.classList.remove('holding');
      if (!cancelled && !fired) onTap?.();
    };
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      active = true;
      fired = false;
      if (onHold) {
        el.classList.add('holding');
        timer = setTimeout(() => {
          fired = true;
          el.classList.remove('holding');
          navigator.vibrate?.(30);
          onHold();
        }, HOLD_MS);
      }
    });
    el.addEventListener('pointerup', () => end(false));
    el.addEventListener('pointercancel', () => end(true));
    el.addEventListener('pointerleave', () => end(true));
    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // ---------------------------------------------------------------- connection
  let ws = null;
  let nextId = 1;
  const pending = new Map();
  let retryMs = 500;
  let state = null;

  function connect() {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`;
    setConn('connecting…', '');
    ws = new WebSocket(url);
    ws.onopen = () => {
      retryMs = 500;
      setConn('connected', 'ok');
      document.body.classList.remove('offline');
    };
    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.event === 'state') return render(msg.data);
      const p = pending.get(msg.id);
      if (!p) return undefined;
      pending.delete(msg.id);
      return msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error || 'error'));
    };
    ws.onclose = () => {
      for (const p of pending.values()) p.reject(new Error('connection lost'));
      pending.clear();
      document.body.classList.add('offline');
      setConn(token ? 'offline – retrying' : 'offline – retrying (token missing?)', 'bad');
      setTimeout(connect, retryMs);
      retryMs = Math.min(5000, retryMs * 2);
    };
  }
  function setConn(text, cls) {
    const el = $('conn');
    el.textContent = text;
    el.className = `conn ${cls}`;
  }

  /** Run an app action. Errors become a red toast and resolve to undefined. */
  function call(action, params = {}) {
    if (!ws || ws.readyState !== 1) {
      toast('Not connected to the app', 'error');
      return Promise.resolve(undefined);
    }
    const id = nextId++;
    ws.send(JSON.stringify({ id, action, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject })).catch((e) => {
      toast(e.message, 'error', 6000);
      return undefined;
    });
  }

  // ---------------------------------------------------------------- pages
  const PAGES = ['scenes', 'path', 'afterblack'];
  function showPage(name) {
    if (!PAGES.includes(name)) name = 'scenes';
    for (const p of PAGES) $(`page-${p}`).classList.toggle('on', p === name);
    for (const t of document.querySelectorAll('.tab')) t.classList.toggle('on', t.dataset.page === name);
    try {
      localStorage.setItem('ptz-ipad-page', name);
    } catch {
      /* private mode */
    }
    if (location.hash !== `#${name}`) history.replaceState(null, '', `${location.pathname}${location.search}#${name}`);
  }
  for (const t of document.querySelectorAll('.tab')) t.addEventListener('click', () => showPage(t.dataset.page));
  let start = location.hash.slice(1);
  if (!start) {
    try {
      start = localStorage.getItem('ptz-ipad-page') || 'scenes';
    } catch {
      start = 'scenes';
    }
  }
  showPage(start);

  $('control').href = `/app/${location.search}`;
  pressable($('stop'), { onTap: () => call('stop', {}).then((r) => r && toast('All cameras stopped', 'ok', 1500)) });
  $('lights').addEventListener('click', () => call('simLights', {}));

  /** Keep one DOM node per key and update it in place (a held button must survive state updates). */
  function keyed(container, items, key, create, update) {
    const existing = new Map([...container.children].map((el) => [el.dataset.key, el]));
    const wanted = items.map((item) => {
      const k = key(item);
      let el = existing.get(k);
      if (!el) {
        el = create(item);
        el.dataset.key = k;
      }
      update(el, item);
      return el;
    });
    const same = wanted.length === container.children.length && wanted.every((el, i) => container.children[i] === el);
    if (!same) container.replaceChildren(...wanted);
  }

  // ----- scenes
  function renderScenes(st) {
    $('scenes-empty').hidden = st.scenes.length > 0;
    keyed($('scenes'), st.scenes, (s) => s.id, (s) => {
      const el = h('button', { class: 'scene' }, h('span', { class: 'name' }), h('span', { class: 'meta' }), h('span', { class: 'progress' }));
      el.addEventListener('click', () => call('recallScene', { id: el.dataset.key }));
      return el;
    }, (el, s) => {
      el.style.setProperty('--c', s.color || '#38bdf8');
      setText(el.querySelector('.name'), s.name);
      const n = Object.keys(s.cameras).length;
      setText(el.querySelector('.meta'), `${n} camera${n === 1 ? '' : 's'}${s.durationMs !== undefined ? ` · ${(s.durationMs / 1000).toFixed(1)} s` : ''}`);
      const running = st.motion.running && st.motion.sceneId === s.id;
      el.classList.toggle('active', st.activeSceneId === s.id);
      el.querySelector('.progress').style.width = running ? `${Math.round(st.motion.progress * 100)}%` : '0';
    });
  }

  // ----- smooth path
  let timingBuilt = false;
  function renderPathTiming(st) {
    const durations = $('path-durations');
    const easing = $('path-easing');
    if (!timingBuilt) {
      timingBuilt = true;
      durations.replaceChildren(...DURATIONS.map((d) => h('button', { class: 'chip', 'data-s': String(d), text: `${d} s`, on: { click: () => call('setPathTiming', { duration: d }) } })));
      easing.replaceChildren(...st.easings.map((e) => h('option', { value: e.id, text: e.label })));
      easing.addEventListener('change', () => call('setPathTiming', { easing: easing.value }));
    }
    const sec = st.ipad.pathDurationMs / 1000;
    for (const c of durations.children) c.classList.toggle('on', Number(c.dataset.s) === sec);
    if (document.activeElement !== easing) easing.value = st.ipad.pathEasing;
  }

  function renderPaths(st) {
    renderPathTiming(st);
    keyed($('paths'), st.cameras, (c) => c.id, () => {
      const big = h('button', { class: 'big' }, h('span', { class: 'fill' }), h('span', { class: 'title' }), h('span', { class: 'sub' }), h('span', { class: 'bar' }));
      const clear = h('button', { class: 'btn subtle', text: 'Clear end' });
      const card = h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('span', { class: 'dot' }), h('span', { class: 'name' }), h('span', { class: 'small pos' })),
        big,
        h('div', { class: 'row' }, h('span', { class: 'small grow end' }), clear));
      const cam = () => card.dataset.key;
      pressable(big, {
        onTap: async () => {
          const r = await call('pathPress', { camera: cam() });
          if (r?.stage === 'saved') toast('End point saved – now move the camera to the start and press again', 'ok', 5000);
        },
        onHold: async () => {
          const r = await call('pathSave', { camera: cam() });
          if (r) toast('New end point saved', 'ok');
        },
      });
      clear.addEventListener('click', () => call('pathClear', { camera: cam() }));
      return card;
    }, (card, c) => {
      card.classList.toggle('off', !c.enabled);
      card.querySelector('.dot').classList.toggle('ok', c.online);
      setText(card.querySelector('.name'), c.name);
      setText(card.querySelector('.pos'), c.position ? fmtPos(c.position) : 'no position');
      const big = card.querySelector('.big');
      const has = !!c.pathEnd;
      const movingHere = c.moving && st.motion.running && st.motion.cameras?.includes(c.id);
      big.classList.toggle('ready', has);
      big.classList.toggle('empty-path', !has);
      big.classList.toggle('moving', !!movingHere);
      setText(big.querySelector('.title'), has ? (movingHere ? 'Moving…' : '▶ Smooth path') : '● Save end point');
      setText(big.querySelector('.sub'), has ? 'tap: travel to the end · hold: save a new end' : 'frame the END of the move, then tap');
      big.querySelector('.bar').style.width = movingHere ? `${Math.round(st.motion.progress * 100)}%` : '0';
      setText(card.querySelector('.end'), has ? `End: ${fmtPos(c.pathEnd)}` : 'No end point yet');
      card.querySelector('.btn.subtle').hidden = !has;
    });
  }

  // ----- After Black
  function renderAfterBlack(st) {
    keyed($('afterblack'), st.cameras, (c) => c.id, () => {
      const big = h('button', { class: 'big ab' }, h('span', { class: 'title' }), h('span', { class: 'sub' }));
      const save = h('button', { class: 'btn holdbtn' }, h('span', { class: 'fill' }), h('span', { class: 'lbl' }));
      const card = h('div', { class: 'card' },
        h('div', { class: 'card-head' }, h('span', { class: 'dot' }), h('span', { class: 'name' }), h('span', { class: 'small state' })),
        big,
        h('div', { class: 'meter', title: 'Picture brightness' }, h('span')),
        h('div', { class: 'row' }, h('span', { class: 'small grow full' }), save),
        h('div', { class: 'last' }));
      const cam = () => card.dataset.key;
      big.addEventListener('click', () => call('afterBlackToggle', { camera: cam() }));
      const doSave = async () => {
        const r = await call('afterBlackSaveFull', { camera: cam() });
        if (r) toast('Full position saved', 'ok');
      };
      // a full position that already exists is only replaced by a HOLD (no accidental overwrite mid-show)
      pressable(save, {
        onTap: () => {
          if (card.dataset.hasFull === '1') toast('Hold the button to replace the saved full position', 'warn');
          else doSave();
        },
        onHold: doSave,
      });
      return card;
    }, (card, c) => {
      const ab = c.afterBlack || { on: false };
      const hasFull = !!ab.full;
      card.dataset.hasFull = hasFull ? '1' : '0';
      card.classList.toggle('off', !c.enabled);
      card.querySelector('.dot').classList.toggle('ok', c.online);
      setText(card.querySelector('.name'), c.name);
      setText(card.querySelector('.state'), ab.on ? `armed ${Math.round(ab.sinceMs / 1000)} s` : '');
      const big = card.querySelector('.big');
      big.classList.toggle('armed', !!ab.on);
      big.classList.toggle('light', !!ab.on && (ab.phase === 'detecting' || ab.phase === 'framing'));
      big.classList.toggle('nofull', !hasFull && !ab.on);
      setText(big.querySelector('.title'), ab.on ? 'AFTER BLACK ●' : 'AFTER BLACK');
      let sub;
      if (ab.on) sub = `${ab.label}${ab.phase === 'framing' && ab.people ? ` ${ab.people} ${ab.people === 1 ? 'person' : 'people'}` : ''} · tap to cancel`;
      else sub = hasFull ? 'tap during the black' : 'save the full position first';
      setText(big.querySelector('.sub'), sub);
      const meter = card.querySelector('.meter');
      meter.hidden = !ab.on;
      if (ab.on) meter.firstChild.style.width = `${Math.round(Math.min(1, (ab.brightness ?? 0) / 0.6) * 100)}%`;
      setText(card.querySelector('.full'), hasFull ? `Full: ${fmtPos(ab.full)}` : 'No full position yet');
      setText(card.querySelector('.lbl'), hasFull ? '📷 Save full (hold)' : '📷 Save full');
      const last = card.querySelector('.last');
      const l = ab.last;
      last.className = `last ${l ? l.result : ''}`;
      setText(last, !ab.on && l ? `Last time: ${l.text} (${new Date(l.at).toLocaleTimeString()})` : '');
    });
  }

  function render(st) {
    state = st;
    const sim = !!st.simWorld;
    $('test').hidden = !st.testMode?.on;
    if (sim) setText($('lights'), st.simWorld.lights ? '💡 Lights off (simulate a black)' : '💡 Lights on');
    renderScenes(st);
    renderPaths(st);
    renderAfterBlack(st);
  }

  // keep the iPad awake while the page is open (iPadOS 16.4+)
  let wake = null;
  async function keepAwake() {
    try {
      if (document.visibilityState === 'visible' && 'wakeLock' in navigator && !wake) {
        wake = await navigator.wakeLock.request('screen');
        wake.addEventListener('release', () => (wake = null));
      }
    } catch {
      /* not supported / refused */
    }
  }
  document.addEventListener('visibilitychange', keepAwake);
  keepAwake();

  connect();
  window.ptzIpad = { get state() { return state; }, call };
})();
