// Modal dialogs: scene editor, settings, update.

import { h, call, toast, modal, SCENE_COLORS } from '../lib/dom.js';

const num = (v) => (v === '' || v === null || v === undefined ? undefined : Number(v));

// ------------------------------------------------------------------------------------------
// Scene editor
// ------------------------------------------------------------------------------------------

export function openSceneEditor(app, sceneId) {
  const state = app.state;
  const scene = state.scenes.find((x) => x.id === sceneId);
  if (!scene) return;

  const name = h('input', { class: 'input', value: scene.name });
  let color = scene.color || SCENE_COLORS[0];
  const swatches = h('div', { class: 'swatches' });
  const paint = () => {
    swatches.replaceChildren(...SCENE_COLORS.map((c) => h('button', {
      class: `swatch ${c === color ? 'on' : ''}`,
      style: { background: c },
      'aria-label': `Colour ${c}`,
      on: { click: () => { color = c; paint(); } },
    })));
  };
  paint();
  const duration = h('input', { class: 'input', type: 'number', min: '0', max: '120', step: '0.5', placeholder: 'global', value: scene.durationMs !== undefined ? scene.durationMs / 1000 : '' });
  const easing = h('select', { class: 'input' }, h('option', { value: '', text: 'Use the global curve' }), ...state.easings.map((e) => h('option', { value: e.id, text: e.label })));
  easing.value = scene.easing || '';

  const rows = state.cameras.map((c) => {
    const t = scene.cameras[c.id] || {};
    const f = {
      id: c.id,
      on: h('input', { type: 'checkbox', checked: !!scene.cameras[c.id] }),
      pan: h('input', { class: 'input', type: 'number', value: t.pan ?? '' }),
      tilt: h('input', { class: 'input', type: 'number', value: t.tilt ?? '' }),
      zoom: h('input', { class: 'input', type: 'number', value: t.zoom ?? '' }),
      preset: h('input', { class: 'input', type: 'number', min: '0', max: '254', placeholder: '—', value: t.preset ?? '' }),
    };
    f.capture = h('button', {
      class: 'btn small',
      text: '📷 Capture',
      title: 'Copy this camera\'s live position',
      on: {
        click: () => {
          const live = app.state.cameras.find((x) => x.id === c.id)?.position;
          if (!live) return toast(`${c.name} has not reported a position`, 'warn');
          f.on.checked = true;
          for (const a of ['pan', 'tilt', 'zoom']) f[a].value = live[a];
          return undefined;
        },
      },
    });
    f.row = h('tr', {}, h('td', {}, h('label', { class: 'inline' }, f.on, c.name)), h('td', {}, f.pan), h('td', {}, f.tilt), h('td', {}, f.zoom), h('td', {}, f.preset), h('td', {}, f.capture));
    return f;
  });

  const body = h('div', {},
    h('div', { class: 'grid2' },
      h('label', { class: 'field' }, h('span', { text: 'Name' }), name),
      h('div', { class: 'field' }, h('span', { text: 'Colour' }), swatches),
      h('label', { class: 'field' }, h('span', { text: 'Own duration in seconds (empty = global)' }), duration),
      h('label', { class: 'field' }, h('span', { text: 'Own easing curve' }), easing)),
    h('table', {},
      h('thead', {}, h('tr', {}, ...['Camera', 'Pan', 'Tilt', 'Zoom', 'Preset', ''].map((t) => h('th', { text: t })))),
      h('tbody', {}, ...rows.map((r) => r.row))),
    h('p', { class: 'note', text: 'Values are raw VISCA units. A camera with only a preset number recalls that camera memory instead of moving smoothly. Unticked cameras are not touched by this scene.' }));

  modal({
    title: `Edit scene – ${scene.name}`,
    wide: true,
    body,
    actions: [
      { label: 'Delete', kind: 'danger', onClick: async () => { if (await call('deleteScene', { id: scene.id })) toast(`Deleted “${scene.name}”`, 'ok'); } },
      { label: '◀', title: 'Move left', onClick: () => call('moveScene', { id: scene.id, delta: -1 }) },
      { label: '▶', onClick: () => call('moveScene', { id: scene.id, delta: 1 }) },
      { spacer: true },
      { label: 'Cancel' },
      {
        label: 'Save',
        kind: 'primary',
        onClick: async () => {
          const cameras = {};
          for (const r of rows) {
            if (!r.on.checked) continue;
            const e = {};
            for (const k of ['pan', 'tilt', 'zoom', 'preset']) if (num(r[k].value) !== undefined) e[k] = num(r[k].value);
            if (Object.keys(e).length) cameras[r.id] = e;
          }
          const ok = await call('updateScene', {
            id: scene.id,
            name: name.value,
            color,
            durationMs: duration.value === '' ? null : Number(duration.value) * 1000,
            easing: easing.value,
            cameras,
          });
          if (!ok) return false;
          toast('Scene saved to config.json', 'ok');
          return true;
        },
      },
    ],
  });
}

// ------------------------------------------------------------------------------------------
// Settings
// ------------------------------------------------------------------------------------------

export function openSettings(app, startTab = 'Cameras') {
  const st = app.state;
  const raw = st.settings;
  const body = h('div');
  const tabs = h('div', { class: 'subtabs' });
  const pages = {};

  // ---- cameras ----
  const camRows = h('tbody');
  const protocolSelect = (value) => h('select', { class: 'input' }, ...st.protocols.map((p) => h('option', { value: p.id, text: p.label, selected: p.id === value })));
  const addRow = (c) => {
    const f = {
      id: c.id,
      name: h('input', { class: 'input', value: c.name || '' }),
      ip: h('input', { class: 'input', value: c.ip || '', placeholder: '192.168.1.101' }),
      protocol: protocolSelect(c.protocol || 'visca-udp'),
      port: h('input', { class: 'input', type: 'number', value: c.port || '' }),
      enabled: h('input', { type: 'checkbox', checked: c.enabled !== false }),
      simulate: h('input', { type: 'checkbox', checked: !!c.simulate }),
      videoUrl: h('input', { class: 'input mono', value: c.videoUrl || '', placeholder: 'rtsp://192.168.1.101:554/…  (or press “Find path”)' }),
      videoUser: h('input', { class: 'input', value: c.videoUser || '', placeholder: 'user', autocomplete: 'off', 'aria-label': 'Video user name' }),
      videoPassword: h('input', { class: 'input', type: 'password', value: c.videoPassword || '', placeholder: 'password', autocomplete: 'new-password', 'aria-label': 'Video password' }),
    };
    f.protocol.addEventListener('change', () => {
      f.port.value = st.protocols.find((p) => p.id === f.protocol.value).defaultPort;
    });
    const detect = h('button', {
      class: 'btn small',
      text: 'Detect',
      title: 'Try the usual VISCA-over-IP ports and protocols on this IP',
      on: {
        click: async () => {
          if (!f.ip.value) return toast('Enter the camera IP first', 'warn');
          detect.disabled = true;
          detect.textContent = '…';
          const r = await call('probeCamera', { ip: f.ip.value });
          detect.disabled = false;
          detect.textContent = 'Detect';
          if (!r) return undefined;
          if (!r.found) return toast(`No VISCA answer from ${f.ip.value}. Check that VISCA over IP is enabled in the camera's web page.`, 'error', 8000);
          f.protocol.value = r.found.protocol;
          f.port.value = r.found.port;
          return toast(`${f.ip.value} answers ${r.found.protocol} on port ${r.found.port}`, 'ok', 6000);
        },
      },
    });
    const tr = h('tr', {},
      h('td', {}, f.name), h('td', {}, f.ip), h('td', {}, f.protocol), h('td', {}, f.port),
      h('td', {}, f.enabled), h('td', {}, f.simulate), h('td', {}, detect),
      h('td', {}, h('button', { class: 'btn small ghost', text: '✕', title: 'Remove camera', on: { click: () => { tr.remove(); camFields.delete(f); } } })));
    const preview = h('img', { class: 'video-test', alt: '', hidden: true });
    const login = () => ({ user: f.videoUser.value.trim(), password: f.videoPassword.value, camera: f.id });
    const busy = (btn, on, label) => {
      btn.disabled = on;
      btn.textContent = on ? '…' : label;
    };
    const showPicture = (r) => {
      preview.src = r.image;
      preview.hidden = false;
    };
    const testVideo = h('button', {
      class: 'btn small',
      text: '▶ Test',
      title: 'Grab one picture from this address with this login',
      on: {
        click: async () => {
          if (!f.videoUrl.value.trim()) return toast('Enter the RTSP address, or press “Find path”', 'warn');
          busy(testVideo, true, '▶ Test');
          const r = await call('testVideo', { url: f.videoUrl.value.trim(), ...login() });
          busy(testVideo, false, '▶ Test');
          if (!r) return undefined;
          if (!r.ok) {
            preview.hidden = true;
            return toast(`No picture: ${r.error}`, 'error', 9000);
          }
          showPicture(r);
          return toast(`Video OK (${r.ms} ms to the first picture)`, 'ok');
        },
      },
    });
    const findPath = h('button', {
      class: 'btn small',
      text: '🔎 Find path',
      title: 'Try the usual RTSP addresses on this camera IP with this login',
      on: {
        click: async () => {
          if (!f.ip.value.trim()) return toast('Enter the camera IP first', 'warn');
          busy(findPath, true, '🔎 Find path');
          toast('Trying the usual RTSP paths… (up to a minute)', 'info', 5000);
          const r = await call('findVideoPath', { ip: f.ip.value.trim(), ...login() });
          busy(findPath, false, '🔎 Find path');
          if (!r) return undefined;
          if (!r.ok) return toast(r.error, 'error', 10000);
          f.videoUrl.value = r.url;
          showPicture(r);
          return toast(`Found: ${r.url} – press Save to keep it`, 'ok', 8000);
        },
      },
    });
    const videoRow = h('tr', { class: 'video-row' },
      h('td', { class: 'note', text: '↳ Video' }),
      h('td', { colSpan: 3 }, f.videoUrl),
      h('td', {}, h('div', { class: 'login' }, f.videoUser, f.videoPassword)),
      h('td', { colSpan: 2 }, h('div', { class: 'row', style: { display: 'flex', gap: '6px' } }, testVideo, findPath)),
      h('td', {}, preview));
    tr.querySelector('button.ghost').addEventListener('click', () => videoRow.remove());
    camFields.add(f);
    camRows.append(tr, videoRow);
  };
  const camFields = new Set();
  st.cameraSettings.forEach(addRow);
  // ---- network scan ----
  const scanBox = h('div', { class: 'scan', hidden: true });
  const nextId = () => {
    const ids = new Set([...camFields].map((f) => f.id));
    let n = 1;
    while (ids.has(`cam${n}`)) n++;
    return n;
  };
  async function scan() {
    scanBox.hidden = false;
    scanBox.replaceChildren(h('div', { class: 'note', text: 'Scanning the local network (ONVIF + VISCA on every address)… about 3 seconds.' }));
    const r = await call('findCameras');
    if (!r) {
      scanBox.hidden = true;
      return;
    }
    const where = r.networks.length ? `Scanned ${r.scanned} addresses on ${r.networks.join(', ')}.` : 'No local network found – is this computer connected?';
    if (!r.cameras.length) {
      scanBox.replaceChildren(h('div', { class: 'note warn' }, `No camera answered. ${where} Check that the cameras are powered, on the same network as this computer, and that VISCA over IP / ONVIF are enabled in their web page.`));
      return;
    }
    const picks = r.cameras.map((c) => ({ c, box: h('input', { type: 'checkbox', checked: !c.configured && !!c.visca }) }));
    const rows = picks.map(({ c, box }) => h('tr', {},
      h('td', {}, box),
      h('td', { class: 'mono', text: c.ip }),
      h('td', { text: [c.name, c.model && c.model !== c.name ? c.model : null].filter(Boolean).join(' · ') || '—' }),
      h('td', { text: c.visca ? `${c.visca.protocol} : ${c.visca.port}` : 'ONVIF only – press Detect after adding' }),
      h('td', { class: 'mono', text: c.videoUrl ? c.videoUrl.replace(/^rtsp:\/\/[^/]+/, '') : '' }),
      h('td', { class: 'note', text: c.configured ? 'already in the list' : '' })));
    const add = h('button', {
      class: 'btn small primary',
      text: 'Add selected',
      on: {
        click: () => {
          const chosen = picks.filter((p) => p.box.checked).map((p) => p.c);
          const found = new Set(r.cameras.map((c) => c.ip));
          // rows whose address did not answer (e.g. the example IPs) are reused first
          const reusable = [...camFields].filter((f) => !found.has(f.ip.value.trim()));
          let reused = 0;
          for (const c of chosen) {
            let f = reusable.shift();
            if (f) reused++;
            else {
              const n = nextId();
              addRow({ id: `cam${n}`, name: `Cam ${n}`, protocol: 'visca-udp', port: 52381 });
              f = [...camFields].at(-1);
            }
            f.ip.value = c.ip;
            if (c.name && /^Cam \d+$/.test(f.name.value)) f.name.value = c.name;
            if (c.visca) {
              f.protocol.value = c.visca.protocol;
              f.port.value = c.visca.port;
            }
            if (c.videoUrl && !f.videoUrl.value.trim()) f.videoUrl.value = c.videoUrl;
          }
          scanBox.hidden = true;
          toast(`${chosen.length} camera(s) filled in${reused ? ` (${reused} replacing addresses that did not answer)` : ''} – press Save`, 'ok', 7000);
        },
      },
    });
    scanBox.replaceChildren(
      h('div', { class: 'note' }, `Found ${r.cameras.length} camera(s). ${where}`),
      h('table', {}, h('thead', {}, h('tr', {}, ...['', 'IP', 'Name / model', 'Control', 'Video', ''].map((t) => h('th', { text: t })))), h('tbody', {}, ...rows)),
      h('div', { class: 'row', style: { display: 'flex', gap: '8px', marginTop: '8px' } }, add, h('button', { class: 'btn small ghost', text: 'Close', on: { click: () => (scanBox.hidden = true) } })));
  }

  pages.Cameras = h('div', {},
    scanBox,
    h('table', {}, h('thead', {}, h('tr', {}, ...['Name', 'IP address', 'Protocol', 'Port', 'On', 'Sim', '', ''].map((t) => h('th', { text: t })))), camRows),
    h('div', { class: 'row', style: { display: 'flex', gap: '8px', marginTop: '10px' } },
      h('button', { class: 'btn small primary', text: '🔍 Find cameras', title: 'Scan the local network for PTZ cameras', on: { click: () => scan() } }),
      h('button', { class: 'btn small', text: '+ Add camera', on: { click: () => {
        const ids = new Set([...camFields].map((f) => f.id));
        let n = camFields.size + 1;
        while (ids.has(`cam${n}`)) n++;
        addRow({ id: `cam${n}`, name: `Cam ${n}`, protocol: 'visca-udp', port: 52381 });
      } } })),
    h('p', { class: 'note' }, 'Datavideo does not publish which VISCA-over-IP port the PTC-145T firmware uses – press “Detect” to find it. Video: copy the RTSP address shown in the camera’s web page (streaming settings), including user:password@ if it asks for a login. “Sim” replaces the camera with a built-in simulator.'),
    st.simulateAll ? h('p', { class: 'note warn', text: 'Test mode is on: every camera is simulated right now, whatever is ticked here.' }) : null);

  // ---- API server ----
  const srv = {
    enabled: h('input', { type: 'checkbox', checked: raw.server.enabled }),
    host: h('select', { class: 'input' }, h('option', { value: '127.0.0.1', text: 'This computer only (127.0.0.1)' }), h('option', { value: '0.0.0.0', text: 'Whole network (0.0.0.0) – Companion on another machine' })),
    port: h('input', { class: 'input', type: 'number', value: raw.server.port }),
    token: h('input', { class: 'input', value: raw.server.token, placeholder: 'optional' }),
  };
  srv.host.value = raw.server.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
  pages['API server'] = h('div', { class: 'grid2' },
    h('label', { class: 'inline' }, srv.enabled, 'Enable the Stream Deck / Companion API'),
    h('div'),
    h('label', { class: 'field' }, h('span', { text: 'Listen on' }), srv.host),
    h('label', { class: 'field' }, h('span', { text: 'Port' }), srv.port),
    h('label', { class: 'field' }, h('span', { text: 'Access token (required in every request when set)' }), srv.token),
    h('p', { class: 'note', text: 'Opening the API to the whole network lets any device on it move the cameras – set a token if the network is shared.' }));

  // ---- updates ----
  const upd = {
    repo: h('input', { class: 'input', value: raw.update.repo }),
    channel: h('select', { class: 'input' }, h('option', { value: 'release', text: 'Latest GitHub release (recommended)' }), h('option', { value: 'main', text: 'Latest code on a branch' })),
    branch: h('input', { class: 'input', value: raw.update.branch }),
    token: h('input', { class: 'input', value: raw.update.token, placeholder: 'only for private repositories' }),
  };
  upd.channel.value = raw.update.channel;
  pages.Updates = h('div', { class: 'grid2' },
    h('label', { class: 'field' }, h('span', { text: 'GitHub repository (owner/name)' }), upd.repo),
    h('label', { class: 'field' }, h('span', { text: 'Update from' }), upd.channel),
    h('label', { class: 'field' }, h('span', { text: 'Branch' }), upd.branch),
    h('label', { class: 'field' }, h('span', { text: 'GitHub token' }), upd.token));

  // ---- motion ----
  const sm = raw.smooth;
  const mot = {
    tickHz: h('input', { class: 'input', type: 'number', min: '2', max: '60', value: sm.tickHz }),
    lookaheadMs: h('input', { class: 'input', type: 'number', min: '0', max: '1000', value: sm.lookaheadMs }),
    speedHeadroom: h('input', { class: 'input', type: 'number', step: '0.05', min: '1', max: '4', value: sm.speedHeadroom }),
    autoExtendDuration: h('input', { type: 'checkbox', checked: sm.autoExtendDuration }),
    driveMode: h('select', { class: 'input' },
      ...[
        ['velocity', 'Speed – pan, tilt and zoom (smoothest, recommended)'],
        ['velocity-pt', 'Speed for pan / tilt, zoom by position'],
        ['position', 'Position – a new “go to” every tick (older way)'],
      ].map(([v, label]) => h('option', { value: v, text: label, selected: (sm.driveMode || 'velocity') === v }))),
  };
  pages['Smooth-to-Point'] = h('div', { class: 'grid2' },
    h('label', { class: 'field' }, h('span', { text: 'How the cameras are driven along the path' }), mot.driveMode),
    h('label', { class: 'field' }, h('span', { text: 'Updates per second sent to each camera (tickHz)' }), mot.tickHz),
    h('label', { class: 'field' }, h('span', { text: 'Look-ahead on the path, ms' }), mot.lookaheadMs),
    h('label', { class: 'field' }, h('span', { text: 'Speed headroom (×)' }), mot.speedHeadroom),
    h('label', { class: 'inline' }, mot.autoExtendDuration, 'Lengthen moves the heads cannot physically follow'),
    h('p', { class: 'note', text: 'Speed mode drives each head like a joystick that speeds up and slows down along the curve, then lands exactly on the target – no braking between updates. If a camera still jerks, try the other modes. Look-ahead and headroom only apply to the position mode. If the log shows “command buffer full”, lower the update rate.' }));

  // ---- person tracking ----
  const tkCfg = raw.tracking;
  const setup = st.trackingSetup || {};
  const trk = {
    enabled: h('input', { type: 'checkbox', checked: tkCfg.enabled }),
    model: h('select', { class: 'input' }, h('option', { value: 'nano', text: 'Fast (nano, 3.7 MB, ~70 ms)' }), h('option', { value: 'tiny', text: 'Accurate (tiny, 20 MB, ~250 ms)' })),
    detectFps: h('input', { class: 'input', type: 'number', min: '1', max: '15', value: tkCfg.detectFps }),
    minScore: h('input', { class: 'input', type: 'number', min: '0.1', max: '0.95', step: '0.05', value: tkCfg.minScore }),
    responseSeconds: h('input', { class: 'input', type: 'number', min: '0.2', max: '3', step: '0.1', value: tkCfg.responseSeconds }),
    maxPanDegPerSec: h('input', { class: 'input', type: 'number', min: '2', max: '120', value: tkCfg.maxPanDegPerSec }),
    deadbandPct: h('input', { class: 'input', type: 'number', min: '0', max: '20', step: '0.5', value: tkCfg.deadbandPct }),
    videoLatencyMs: h('input', { class: 'input', type: 'number', min: '0', max: '3000', step: '50', value: tkCfg.videoLatencyMs }),
    aimY: h('input', { class: 'input', type: 'number', min: '0.2', max: '0.8', step: '0.02', value: tkCfg.aimY }),
    autoZoomOut: h('input', { type: 'checkbox', checked: tkCfg.autoZoomOut }),
  };
  trk.model.value = tkCfg.model;
  const detectorLine = h('div', { class: 'note' });
  const downloadBtn = h('button', { class: 'btn small primary', text: '⬇ Download detector files' });
  const downloadBar = h('div', { class: 'bar', hidden: true }, h('div'));
  const renderDetector = (sp) => {
    const d = sp?.detector || {};
    detectorLine.className = `note${sp?.ready && d.state === 'error' ? ' warn' : ''}`;
    detectorLine.textContent = !sp ? '' : !sp.enabled ? 'Tracking is switched off.' : sp.ready
      ? d.state === 'ready' ? `Detector ready – ${sp.model} model, ${d.fps || 0} pictures/s, ${d.ms || 0} ms each.` : d.state === 'error' ? `Detector error: ${d.error}` : 'Detector starting…'
      : `Detector files are not installed (${(sp.downloadBytes / 1e6).toFixed(0)} MB to download). The .dmg / installers already include them.`;
    downloadBtn.hidden = !sp || sp.ready || sp.downloading;
    downloadBar.hidden = !sp?.downloading;
    downloadBar.firstChild.style.width = `${Math.round((sp?.progress || 0) * 100)}%`;
    if (sp?.downloadError) detectorLine.textContent += ` Last download failed: ${sp.downloadError}`;
  };
  renderDetector(setup);
  downloadBtn.addEventListener('click', async () => {
    downloadBtn.disabled = true;
    await call('downloadDetector');
    downloadBtn.disabled = false;
  });
  const stopWatching = app.onStateChange?.((state) => renderDetector(state.trackingSetup));
  pages.Tracking = h('div', {},
    detectorLine, downloadBar, h('div', { class: 'row', style: { display: 'flex', gap: '8px', margin: '6px 0 12px' } }, downloadBtn),
    h('div', { class: 'grid2' },
      h('label', { class: 'inline' }, trk.enabled, 'Enable person tracking'),
      h('label', { class: 'inline' }, trk.autoZoomOut, 'Zoom out when the person is lost'),
      h('label', { class: 'field' }, h('span', { text: 'Detector' }), trk.model),
      h('label', { class: 'field' }, h('span', { text: 'Pictures analysed per second' }), trk.detectFps),
      h('label', { class: 'field' }, h('span', { text: 'Minimum confidence (0.1–0.95)' }), trk.minScore),
      h('label', { class: 'field' }, h('span', { text: 'Smoothness: seconds to close the gap (higher = calmer)' }), trk.responseSeconds),
      h('label', { class: 'field' }, h('span', { text: 'Fastest pan while tracking (°/s)' }), trk.maxPanDegPerSec),
      h('label', { class: 'field' }, h('span', { text: 'Dead zone (% of the picture)' }), trk.deadbandPct),
      h('label', { class: 'field' }, h('span', { text: 'Video delay, ms (raise if the camera overshoots)' }), trk.videoLatencyMs),
      h('label', { class: 'field' }, h('span', { text: 'Where the person sits (0 top … 1 bottom)' }), trk.aimY)),
    h('p', { class: 'note', text: 'Everything is analysed on this computer; no picture leaves it. The camera needs its video address (Cameras tab) because tracking watches the picture.' }));

  const show = (name) => {
    for (const b of tabs.children) b.classList.toggle('on', b.textContent === name);
    body.replaceChildren(tabs, pages[name], h('p', { class: 'note' }, 'Saved to ', h('code', { text: st.configFile })));
  };
  for (const name of Object.keys(pages)) tabs.append(h('button', { class: 'btn small', text: name, on: { click: () => show(name) } }));
  show(startTab in pages ? startTab : 'Cameras');

  modal({
    title: 'Settings',
    wide: true,
    onClose: () => stopWatching?.(),
    body,
    actions: [
      ...(window.ptz.web ? [] : [{ label: 'Show config.json', onClick: () => call('openConfigFolder'), keepOpen: true }]),
      { label: 'Reload from disk', onClick: async () => { const r = await call('reloadConfig'); if (r) toast(r.warnings.length ? `Reloaded with ${r.warnings.length} warning(s) – see Log` : 'config.json reloaded', r.warnings.length ? 'warn' : 'ok'); } },
      { spacer: true },
      { label: 'Cancel' },
      {
        label: 'Save',
        kind: 'primary',
        onClick: async () => {
          const cameras = [...camFields].map((f) => ({
            id: f.id, name: f.name.value, ip: f.ip.value.trim(), protocol: f.protocol.value, port: num(f.port.value), enabled: f.enabled.checked, simulate: f.simulate.checked, videoUrl: f.videoUrl.value.trim(), videoUser: f.videoUser.value.trim(), videoPassword: f.videoPassword.value,
          }));
          const a = await call('updateCameras', { cameras });
          if (!a) return false;
          const b = await call('updateSettings', {
            server: { enabled: srv.enabled.checked, host: srv.host.value, port: num(srv.port.value), token: srv.token.value },
            update: { repo: upd.repo.value.trim(), channel: upd.channel.value, branch: upd.branch.value.trim(), token: upd.token.value },
            smooth: { driveMode: mot.driveMode.value, tickHz: num(mot.tickHz.value), lookaheadMs: num(mot.lookaheadMs.value), speedHeadroom: num(mot.speedHeadroom.value), autoExtendDuration: mot.autoExtendDuration.checked },
            tracking: {
              enabled: trk.enabled.checked, model: trk.model.value, detectFps: num(trk.detectFps.value), minScore: num(trk.minScore.value),
              responseSeconds: num(trk.responseSeconds.value), maxPanDegPerSec: num(trk.maxPanDegPerSec.value), deadbandPct: num(trk.deadbandPct.value),
              videoLatencyMs: num(trk.videoLatencyMs.value), aimY: num(trk.aimY.value), autoZoomOut: trk.autoZoomOut.checked,
            },
          });
          if (!b) return false;
          const warnings = b.warnings || [];
          toast(warnings.length ? `Saved. ${warnings[0]}` : 'Settings saved', warnings.length ? 'warn' : 'ok', 6000);
          return true;
        },
      },
    ],
  });
}

// ------------------------------------------------------------------------------------------
// Update
// ------------------------------------------------------------------------------------------

export function openUpdate(app) {
  const msg = h('div', { class: 'note', text: 'Checking for updates…' });
  const bar = h('div', { class: 'bar' }, h('div'));
  const notes = h('div', { class: 'notes', hidden: true });
  const install = h('button', { class: 'btn primary', text: 'Install & restart', hidden: true });
  const page = h('button', { class: 'btn', text: 'Open release page', hidden: true });
  const revert = h('button', { class: 'btn ghost', text: 'Go back to installed version', hidden: true });
  let latest = null;

  const body = h('div', {}, msg, bar, notes,
    h('div', { class: 'row', style: { display: 'flex', gap: '8px' } }, install, page, h('div', { class: 'spacer', style: { flex: '1' } }), revert),
    h('p', { class: 'note', text: 'The download replaces the application code (your config.json is kept) and restarts the app. Cameras are stopped first, so avoid updating during a live show.' }));

  const render = (s) => {
    if (!s) return;
    msg.textContent = s.message || '';
    bar.firstChild.style.width = `${Math.round((s.phase === 'downloading' ? s.progress : s.phase === 'installing' || s.phase === 'restarting' ? 1 : 0) * 100)}%`;
    install.hidden = s.phase !== 'available';
    page.hidden = !(s.latest?.url && ['available', 'needs-installer', 'up-to-date'].includes(s.phase));
    revert.hidden = !s.runningUpdate;
    if (s.latest) {
      latest = s.latest;
      notes.hidden = !s.latest.notes;
      notes.textContent = s.latest.notes ? `${s.latest.version} (${s.latest.source})\n\n${s.latest.notes}` : '';
    }
  };
  install.addEventListener('click', async () => {
    install.disabled = true;
    await call('installUpdate');
    install.disabled = false;
  });
  page.addEventListener('click', () => latest && call('openExternal', { url: latest.url }));
  revert.addEventListener('click', () => call('revertUpdate'));

  const stop = app.onUpdateStatus(render);
  modal({ title: 'Update', body, onClose: stop });
  render(app.state.update);
  call('checkUpdate').then((r) => {
    if (r && !r.available) toast(`Up to date (${r.current})`, 'ok');
  });
}

// ------------------------------------------------------------------------------------------
// iPad mode
// ------------------------------------------------------------------------------------------

export async function openIpad(app) {
  const links = await call('getIpadLinks', {});
  if (!links) return;
  const body = h('div', { class: 'ipad-dialog' });
  const row = (url) => h('div', { class: 'endpoint' },
    h('code', { class: 'grow', text: url }),
    h('button', { class: 'btn small', text: 'Copy', on: { click: () => call('copyText', { text: url }).then((r) => r && toast('Copied', 'ok', 1200)) } }));
  body.append(h('p', { text: 'The iPad mode is a web page served by this app: the scenes, one smooth-path button per camera, and After Black. The full control page is this same window (live video, joystick, zoom, tracking). Open them in Safari on the iPad (then Share → Add to Home Screen), or on this computer.' }));
  if (!links.listening) {
    body.append(h('p', { class: 'note warn', text: 'The API server is not running – switch it on in Settings → API server.' }));
  } else if (!links.lanAccess) {
    body.append(
      h('p', { class: 'note warn', text: 'The server only accepts this computer (127.0.0.1): the iPad cannot reach it yet.' }),
      h('button', {
        class: 'btn primary',
        text: 'Allow the iPad (listen on the whole network)',
        on: {
          click: async () => {
            const r = await call('updateSettings', { server: { host: '0.0.0.0' } });
            if (r) {
              toast('The server now accepts the local network', 'ok');
              setTimeout(() => openIpad(app), 600); // the server restarts: show the new addresses
              document.querySelector('.modal-backdrop')?.remove();
            }
          },
        },
      }),
    );
  } else {
    body.append(
      h('h4', { text: 'On the iPad (same Wi-Fi / network), open:' }), ...links.urls.map(row),
      h('h4', { text: 'This window on the iPad (video, joystick, scenes, tracking), open:' }),
      ...links.urls.map((u) => row(u.replace('/ipad', '/app/'))),
    );
    if (!links.tokenRequired) body.append(h('p', { class: 'note', text: 'Tip: on a shared network, set an access token in Settings → API server; these links then include it.' }));
  }
  modal({
    title: '📱 iPad mode',
    body,
    wide: true,
    actions: [
      { label: 'Open on this computer', kind: 'primary', disabled: !links.listening, onClick: () => call('openIpadWindow', {}) },
      { spacer: true },
      { label: 'Close' },
    ],
  });
}
