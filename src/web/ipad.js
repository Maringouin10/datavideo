// PTZ Director – iPad SHOW page.
//
// Served by the app's own server (http://<computer>:9000/ipad) and driven entirely through the
// WebSocket /ws: the same actions as the app and the Stream Deck, and the same live state.
//
// Built for a live show, with the PTZ console and the vision mixer in the other hands:
//   SHOW   one screen, nothing to scroll; scenes as huge tiles, three big buttons per camera
//          (PATH, AFTER BLACK, TRACK), a huge STOP. Every button acts on the first tap; nothing
//          in SHOW mode saves or overwrites anything.
//   SETUP  entered by HOLDING the SETUP button: everything that saves (path end, After Black full
//          shot, tracking framing, path duration).
// Plain script, no build step, no dependency. Text always goes through textContent.
'use strict';

(() => {
  const token = new URLSearchParams(location.search).get('token') || '';
  const HOLD_MS = 700;
  const DURATIONS = [3, 5, 8, 12, 20];
  const FRAMINGS = [
    ['keep', 'Zoom actuel'],
    ['wide', 'Large'],
    ['medium', 'Moyen'],
    ['close', 'Serré'],
  ];
  const FRAMING_LABEL = Object.fromEntries(FRAMINGS);

  // ---------------------------------------------------------------- helpers
  const $ = (id) => document.getElementById(id);
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return el;
  }
  function toast(text, kind = 'info', ms = 2600) {
    const el = h('div', { class: `toast ${kind}`, text });
    $('toasts').append(el);
    setTimeout(() => el.remove(), ms);
  }
  const setText = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
  };
  const sec = (ms) => `${(ms / 1000).toFixed(ms % 1000 ? 1 : 0)} s`;
  const store = {
    get(k, d) {
      try {
        return localStorage.getItem(k) ?? d;
      } catch {
        return d;
      }
    },
    set(k, v) {
      try {
        localStorage.setItem(k, v);
      } catch {
        /* private mode */
      }
    },
  };

  /**
   * Tap = onTap (on release), hold = onHold (if given). The button lights up the instant it is
   * touched, so the hand knows it was taken. Works with fingers and a mouse.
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
      setTimeout(() => el.classList.remove('hit'), 120);
      if (!cancelled && !fired) onTap?.();
    };
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      active = true;
      fired = false;
      el.classList.add('hit');
      if (onHold) {
        el.classList.add('holding');
        timer = setTimeout(() => {
          fired = true;
          el.classList.remove('holding');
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
  let connected = false;

  function connect() {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws${token ? `?token=${encodeURIComponent(token)}` : ''}`;
    ws = new WebSocket(url);
    ws.onopen = () => {
      retryMs = 500;
      connected = true;
      $('offline').hidden = true;
      if (state) render(state);
    };
    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.event === 'state') return render(msg.data);
      if (msg.event === 'notice') return toast(msg.data.text, msg.data.level === 'warn' ? 'warn' : 'info', 5000);
      const p = pending.get(msg.id);
      if (!p) return undefined;
      pending.delete(msg.id);
      return msg.ok ? p.resolve(msg.result) : p.reject(new Error(msg.error || 'erreur'));
    };
    ws.onclose = () => {
      for (const p of pending.values()) p.reject(new Error('connexion perdue'));
      pending.clear();
      connected = false;
      // the show page must never look alive while it is not: full red screen
      $('offline').hidden = false;
      setText($('offline-why'), token || location.hostname === '127.0.0.1' || location.hostname === 'localhost'
        ? "L'iPad ne joint pas l'app sur l'ordinateur (app fermée ? Wi-Fi ?). Nouvel essai automatique…"
        : "L'iPad ne joint pas l'app (app fermée ? Wi-Fi ? lien sans ?token=… ?). Nouvel essai automatique…");
      setTimeout(connect, retryMs);
      retryMs = Math.min(3000, retryMs * 2);
    };
  }

  /** Run an app action. Errors become a red toast and resolve to undefined. */
  function call(action, params = {}) {
    if (!ws || ws.readyState !== 1) {
      toast('Pas connecté à l\'app', 'error');
      return Promise.resolve(undefined);
    }
    const id = nextId++;
    ws.send(JSON.stringify({ id, action, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject })).catch((e) => {
      toast(e.message, 'error', 5000);
      return undefined;
    });
  }

  // ---------------------------------------------------------------- SHOW / SETUP
  let setup = false;
  const modeBtn = $('mode');
  function setMode(on) {
    setup = on;
    document.body.classList.toggle('setup', on);
    document.body.classList.toggle('show', !on);
    $('setupbar').hidden = !on;
    setText(modeBtn.querySelector('.lbl'), on ? '✓ TERMINÉ' : '⚙ SETUP');
    modeBtn.title = on ? 'Revenir au mode spectacle' : 'Maintenir pour passer en réglages';
    if (state) render(state);
  }
  // entering SETUP needs a hold (no accidental switch mid-show); leaving it is a tap
  pressable(modeBtn, {
    onTap: () => (setup ? setMode(false) : toast('Maintiens SETUP pour les réglages', 'warn', 1800)),
    onHold: () => setMode(!setup),
  });

  pressable($('stop'), { onTap: () => call('stop', {}).then((r) => r && toast('STOP – toutes les caméras', 'ok', 1400)) });
  $('lights').addEventListener('click', () => call('simLights', {}));
  $('control').href = `/app/${location.search}`;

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

  // ---------------------------------------------------------------- status line
  function renderStatus(st) {
    const m = st.motion;
    const scene = m.running && st.scenes.find((s) => s.id === m.sceneId);
    const parts = [h('span', { class: 'pill ok', text: 'EN LIGNE' })];
    if (st.testMode?.on) parts.push(h('span', { class: 'pill test', text: 'TEST (simulé)' }));
    if (m.running) parts.push(h('span', { class: 'moving', text: `→ ${scene ? scene.name : 'mouvement'} ${Math.round(m.progress * 100)} %` }));
    $('status').replaceChildren(...parts);
    const lights = $('lights');
    lights.hidden = !st.simWorld;
    if (st.simWorld) {
      setText(lights, st.simWorld.lights ? '💡' : '💡 OFF');
      lights.title = st.simWorld.lights ? 'Test : éteindre le studio simulé (répéter After Black)' : 'Test : rallumer le studio simulé';
    }
  }

  // ---------------------------------------------------------------- scenes
  /** Columns so that the tiles fill the area with a pleasant landscape shape, all visible. */
  function sceneColumns(n, w, hgt) {
    let best = 1;
    let bestScore = Infinity;
    for (let cols = 1; cols <= Math.max(1, n); cols++) {
      const rows = Math.ceil(n / cols);
      const tw = w / cols;
      const th = hgt / rows;
      const score = Math.abs(Math.log(tw / th / 1.7)) + (rows * cols - n) * 0.15;
      if (score < bestScore) {
        bestScore = score;
        best = cols;
      }
    }
    return best;
  }

  function layoutScenes(n) {
    const el = $('scenes');
    const r = el.getBoundingClientRect();
    const cols = sceneColumns(n, r.width || 800, r.height || 500);
    el.style.setProperty('--cols', String(cols));
    el.classList.toggle('many', (r.height || 500) / Math.ceil(n / cols) < 100);
  }

  function renderScenes(st) {
    const box = $('scenes');
    if (!st.scenes.length) {
      box.style.setProperty('--cols', '1');
      box.replaceChildren(h('div', { class: 'empty', text: 'Aucune scène – crée-les dans l\'app sur l\'ordinateur.' }));
      return;
    }
    if (box.querySelector('.empty')) box.replaceChildren();
    layoutScenes(st.scenes.length);
    keyed(box, st.scenes, (s) => s.id, () => {
      const el = h('button', { class: 'scene' }, h('span', { class: 'num' }), h('span', { class: 'name' }), h('span', { class: 'meta' }), h('span', { class: 'bar' }));
      pressable(el, { onTap: () => call('recallScene', { id: el.dataset.key }) });
      return el;
    }, (el, s) => {
      el.style.setProperty('--c', s.color || '#38bdf8');
      setText(el.querySelector('.num'), String(st.scenes.indexOf(s) + 1));
      setText(el.querySelector('.name'), s.name);
      const running = st.motion.running && st.motion.sceneId === s.id;
      el.classList.toggle('active', st.activeSceneId === s.id || running);
      setText(el.querySelector('.meta'), running ? `en route… ${Math.round(st.motion.progress * 100)} %` : s.durationMs !== undefined ? sec(s.durationMs) : '');
      el.querySelector('.bar').style.width = running ? `${Math.round(st.motion.progress * 100)}%` : '0';
    });
  }

  // ---------------------------------------------------------------- cameras (SHOW)
  const framingFor = (c) => (c.tracking?.on && c.tracking.framing) || store.get(`ptz-framing-${c.id}`, 'medium');

  function act(cls, title) {
    return h('button', { class: `act ${cls}` }, h('span', { class: 'fill' }), h('span', { class: 't', text: title }), h('span', { class: 's' }), h('span', { class: 'bar' }));
  }

  function createShowCard() {
    const path = act('path', '▶ PATH');
    const ab = act('ab', 'AFTER BLACK');
    const track = act('track', 'TRACK');
    const card = h('div', { class: 'cam' },
      h('div', { class: 'cam-head' }, h('span', { class: 'dot' }), h('span', { class: 'name' }), h('span', { class: 'warn' })),
      h('div', { class: 'acts' }, path, ab, track));
    const cam = () => card.dataset.key.split(':')[1];
    const camState = () => state?.cameras.find((c) => c.id === cam());
    pressable(path, {
      onTap: async () => {
        const c = camState();
        if (!c?.pathEnd) return toast('Fin du PATH pas réglée → maintiens SETUP', 'warn');
        return call('pathPress', { camera: cam() });
      },
    });
    pressable(ab, {
      onTap: () => {
        const c = camState();
        if (!c?.afterBlack?.on && !c?.afterBlack?.full) return toast('Plan large pas réglé → maintiens SETUP', 'warn');
        return call('afterBlackToggle', { camera: cam() });
      },
    });
    pressable(track, {
      onTap: () => {
        const c = camState();
        if (!c) return undefined;
        return c.tracking?.on ? call('stopTracking', { camera: c.id }) : call('startTracking', { camera: c.id, framing: framingFor(c) });
      },
    });
    return card;
  }

  function updateShowCard(card, c, st) {
    card.classList.toggle('off', !c.enabled);
    card.querySelector('.dot').classList.toggle('ok', c.online);
    setText(card.querySelector('.name'), c.name);
    setText(card.querySelector('.warn'), !c.enabled ? 'désactivée' : !c.online ? 'NE RÉPOND PAS' : '');
    const [path, ab, track] = card.querySelectorAll('.acts > .act');

    // ▶ PATH
    const has = !!c.pathEnd;
    const moving = c.moving && st.motion.running && st.motion.cameras?.includes(c.id) && !st.motion.sceneId;
    path.classList.toggle('unset', !has);
    path.classList.toggle('on', !!moving);
    setText(path.querySelector('.s'), !has ? 'fin pas réglée' : moving ? 'en route…' : `vers la fin · ${sec(st.ipad.pathDurationMs)}`);
    path.querySelector('.bar').style.width = moving ? `${Math.round(st.motion.progress * 100)}%` : '0';

    // AFTER BLACK
    const a = c.afterBlack || { on: false };
    ab.classList.toggle('unset', !a.on && !a.full);
    ab.classList.toggle('on', !!a.on);
    ab.classList.toggle('pulse', !!a.on);
    let sub;
    if (a.on) sub = `${a.label || 'armé'}${a.phase === 'framing' && a.people ? ` · ${a.people} pers.` : ''} · toucher = annuler`;
    else sub = a.full ? 'prêt' : 'plan large pas réglé';
    setText(ab.querySelector('.s'), sub);

    // TRACK
    const t = c.tracking || { on: false };
    const setupNeeded = !c.simulate && st.trackingSetup && st.trackingSetup.enabled !== false && !st.trackingSetup.ready;
    track.classList.toggle('on', !!t.on);
    track.classList.toggle('search', !!t.on && t.status !== 'tracking' && t.status !== 'lost');
    track.classList.toggle('lost', !!t.on && t.status === 'lost');
    track.classList.toggle('unset', !t.on && setupNeeded);
    setText(track.querySelector('.t'), t.on ? 'TRACK ●' : 'TRACK');
    setText(track.querySelector('.s'), setupNeeded && !t.on
      ? 'détecteur à installer (ordinateur)'
      : !t.on ? FRAMING_LABEL[framingFor(c)] || '' : t.status === 'tracking' ? `suit ✓ · ${FRAMING_LABEL[t.framing] || ''}` : t.status === 'lost' ? 'perdu – attend' : 'cherche…');
  }

  // ---------------------------------------------------------------- cameras (SETUP)
  function createSetupCard() {
    const saveEnd = act('', '📍 FIN PATH ICI');
    const clearEnd = h('button', { class: 'btn clear', text: '✕ Effacer fin PATH' });
    const saveFull = act('', '📷 PLAN LARGE ICI');
    const frames = h('div', { class: 'frames' }, ...FRAMINGS.map(([id, label]) => h('button', { class: 'chip', 'data-f': id, text: label })));
    const card = h('div', { class: 'cam' },
      h('div', { class: 'cam-head' }, h('span', { class: 'dot' }), h('span', { class: 'name' }), h('span', { class: 'warn' }), clearEnd),
      h('div', { class: 'setup-acts' }, saveEnd, saveFull, h('div', { class: 'frames-lbl', text: 'Cadrage du TRACK' }), frames));
    const cam = () => card.dataset.key.split(':')[1];
    pressable(saveEnd, { onTap: () => call('pathSave', { camera: cam() }).then((r) => r && toast('Fin du PATH enregistrée', 'ok')) });
    pressable(clearEnd, { onTap: () => call('pathClear', { camera: cam() }) });
    pressable(saveFull, { onTap: () => call('afterBlackSaveFull', { camera: cam() }).then((r) => r && toast('Plan large enregistré', 'ok')) });
    for (const chip of frames.children) {
      pressable(chip, {
        onTap: () => {
          store.set(`ptz-framing-${cam()}`, chip.dataset.f);
          const c = state?.cameras.find((x) => x.id === cam());
          if (c?.tracking?.on) call('setTrackingFraming', { camera: cam(), framing: chip.dataset.f });
          if (state) render(state);
        },
      });
    }
    return card;
  }

  function updateSetupCard(card, c) {
    card.classList.toggle('off', !c.enabled);
    card.querySelector('.dot').classList.toggle('ok', c.online);
    setText(card.querySelector('.name'), c.name);
    setText(card.querySelector('.warn'), !c.online ? 'NE RÉPOND PAS' : '');
    const [saveEnd, saveFull] = card.querySelectorAll('.setup-acts > .act');
    setText(saveEnd.querySelector('.s'), c.pathEnd ? 'réglée ✓' : 'pas encore réglée');
    setText(saveFull.querySelector('.s'), c.afterBlack?.full ? 'réglé ✓' : 'pas encore réglé');
    card.querySelector('.btn.clear').hidden = !c.pathEnd;
    const f = framingFor(c);
    for (const chip of card.querySelectorAll('.frames .chip')) chip.classList.toggle('on', chip.dataset.f === f);
  }

  function renderCams(st) {
    $('cams').hidden = !st.cameras.length;
    document.querySelector('.stage').classList.toggle('no-cams', !st.cameras.length);
    const mode = setup ? 'setup' : 'show';
    keyed($('cams'), st.cameras, (c) => `${mode}:${c.id}`, () => (setup ? createSetupCard() : createShowCard()), (card, c) => (setup ? updateSetupCard(card, c) : updateShowCard(card, c, st)));
  }

  // ----- setup bar: path duration and curve
  let timingBuilt = false;
  function renderTiming(st) {
    const durations = $('path-durations');
    const easing = $('path-easing');
    if (!timingBuilt) {
      timingBuilt = true;
      durations.replaceChildren(...DURATIONS.map((d) => {
        const b = h('button', { class: 'chip', 'data-s': String(d), text: `${d} s` });
        pressable(b, { onTap: () => call('setPathTiming', { duration: d }) });
        return b;
      }));
      easing.replaceChildren(...st.easings.map((e) => h('option', { value: e.id, text: e.label })));
      easing.addEventListener('change', () => call('setPathTiming', { easing: easing.value }));
    }
    const s = st.ipad.pathDurationMs / 1000;
    for (const c of durations.children) c.classList.toggle('on', Number(c.dataset.s) === s);
    if (document.activeElement !== easing) easing.value = st.ipad.pathEasing;
  }

  function render(st) {
    state = st;
    renderStatus(st);
    renderScenes(st);
    renderCams(st);
    renderTiming(st);
  }
  window.addEventListener('resize', () => state && layoutScenes(state.scenes.length));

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

  setMode(false);
  connect();
  window.ptzIpad = { get state() { return state; }, call, get connected() { return connected; }, setMode };
})();
