// PTZ Director – the app's own window in a browser (iPad, another computer): served at /app/.
//
// The page is src/renderer, unchanged. In Electron, preload.js gives it `window.ptz`; here this
// script provides the same object over the network:
//   invoke(action, params)  -> WebSocket /ws  (only the actions the server allows remotely)
//   on(cb)                  <- pushed state / notices / person boxes
//   onFrame(cb)             <- live video, GET /api/video/<camera> ([4-byte length][JPEG] ...)
// Plain script, loaded before the page's modules. Text never goes through innerHTML.
'use strict';

(() => {
  const token = new URLSearchParams(location.search).get('token') || '';
  const withToken = (url) => (token ? `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : url);

  const listeners = new Set();
  const frameListeners = new Set();
  const boxListeners = new Set();
  const emit = (msg) => {
    for (const fn of listeners) fn(msg);
  };

  // ---------------------------------------------------------------- WebSocket
  let ws = null;
  let nextId = 1;
  let retryMs = 500;
  const pending = new Map();
  const queue = [];

  function connect() {
    ws = new WebSocket(withToken(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`));
    ws.onopen = () => {
      retryMs = 500;
      document.documentElement.classList.remove('ptz-offline');
      while (queue.length) ws.send(queue.shift());
    };
    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.event === 'state') {
        syncVideo(msg.data);
        emit({ type: 'state', data: msg.data });
      } else if (msg.event === 'boxes') {
        for (const fn of boxListeners) fn(msg.data);
      } else if (msg.event === 'notice') {
        emit({ type: 'notice', data: msg.data });
      } else if (pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.result);
        else p.reject(new Error(msg.error || 'error'));
      }
    };
    ws.onclose = () => {
      for (const p of pending.values()) p.reject(new Error('connection to the app lost'));
      pending.clear();
      document.documentElement.classList.add('ptz-offline');
      setTimeout(connect, retryMs);
      retryMs = Math.min(5000, retryMs * 2);
    };
  }

  function send(action, params) {
    const id = nextId++;
    const text = JSON.stringify({ id, action, params: params ?? {} });
    if (ws && ws.readyState === 1) ws.send(text);
    else queue.push(text);
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  }

  // ---------------------------------------------------------------- live video
  const streams = new Map(); // camera id -> {abort, stopped}
  const notWanted = new Set(); // cameras whose video is switched off on this screen (📺)
  let lastState = null;

  function syncVideo(state) {
    lastState = state;
    if (!frameListeners.size) return;
    const wanted = new Set(
      (state.cameras || []).filter((c) => c.enabled && !c.simulate && state.video?.streams?.[c.id] && !notWanted.has(c.id)).map((c) => c.id),
    );
    for (const [id, st] of streams) {
      if (!wanted.has(id)) {
        st.stopped = true;
        st.abort.abort();
        streams.delete(id);
      }
    }
    for (const id of wanted) if (!streams.has(id)) openStream(id);
  }

  function openStream(id) {
    const st = { abort: new AbortController(), stopped: false };
    streams.set(id, st);
    (async () => {
      try {
        const res = await fetch(withToken(`/api/video/${encodeURIComponent(id)}`), { signal: st.abort.signal, cache: 'no-store' });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.getReader();
        let buf = new Uint8Array(0);
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const joined = new Uint8Array(buf.length + value.length);
          joined.set(buf);
          joined.set(value, buf.length);
          buf = joined;
          while (buf.length >= 4) {
            const len = ((buf[0] << 24) >>> 0) + (buf[1] << 16) + (buf[2] << 8) + buf[3];
            if (buf.length < 4 + len) break;
            const jpeg = buf.slice(4, 4 + len);
            buf = buf.slice(4 + len);
            for (const fn of frameListeners) fn(id, jpeg);
          }
        }
      } catch {
        /* aborted, or the stream dropped: reopened below */
      }
      if (!st.stopped) {
        streams.delete(id);
        setTimeout(() => {
          if (!streams.has(id) && !st.stopped) openStream(id);
        }, 1500);
      }
    })();
  }

  // ---------------------------------------------------------------- helpers the app window has locally
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(() => true);
    // plain http on the local network: no clipboard API, use the old way
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    if (!ok) throw new Error('copy is not available in this browser');
    return true;
  }

  async function endpoints() {
    const res = await fetch(withToken('/api/endpoints'), { cache: 'no-store' });
    const body = await res.json();
    if (!body.ok) throw new Error(body.error || `HTTP ${res.status}`);
    return { baseUrl: location.origin, groups: body.groups };
  }

  const LOCAL = {
    copyText: (p) => copyText(String(p?.text ?? '')),
    getEndpoints: () => endpoints(),
    openExternal: (p) => {
      const url = String(p?.url || '');
      if (!/^https:\/\/github\.com\//.test(url)) throw new Error('only GitHub links can be opened');
      window.open(url, '_blank', 'noopener');
      return true;
    },
  };

  window.ptz = {
    web: true,
    token,
    invoke: async (action, params) => (LOCAL[action] ? LOCAL[action](params) : send(String(action), params)),
    on: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    onFrame: (cb) => {
      frameListeners.add(cb);
      return () => frameListeners.delete(cb);
    },
    /** 📺 toggle: stop downloading a camera's picture (saves the Wi-Fi), or start again. */
    setVideoWanted: (id, on) => {
      if (on) notWanted.delete(id);
      else notWanted.add(id);
      if (lastState) syncVideo(lastState);
    },
    onBoxes: (cb) => {
      boxListeners.add(cb);
      return () => boxListeners.delete(cb);
    },
  };

  // keep the iPad awake while the page is open (iPadOS 16.4+)
  let wake = null;
  const keepAwake = async () => {
    try {
      if (document.visibilityState === 'visible' && 'wakeLock' in navigator && !wake) {
        wake = await navigator.wakeLock.request('screen');
        wake.addEventListener('release', () => (wake = null));
      }
    } catch {
      /* not supported / refused */
    }
  };
  document.addEventListener('visibilitychange', keepAwake);
  keepAwake();

  try {
    for (const id of JSON.parse(localStorage.getItem('ptz-video-off') || '[]')) notWanted.add(id);
  } catch {
    /* storage unavailable */
  }

  connect();
})();
