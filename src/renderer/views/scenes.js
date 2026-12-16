// Scene buttons: one press moves every camera of the scene at once (Smooth-to-Point).

import { h, call, toast, fmtSeconds } from '../lib/dom.js';
import { openSceneEditor } from './dialogs.js';

export function createScenes(root, app) {
  let editMode = false;
  let gridKey = '';
  const tiles = new Map(); // scene id -> {el, progress, meta}

  // ---- transition controls (shared with Stream Deck: stored in the main process) ----
  const durValue = h('span', { class: 'value', text: '—' });
  const dur = h('input', { type: 'range', min: '0', max: '20', step: '0.5', 'aria-label': 'Transition duration in seconds' });
  const easing = h('select', { class: 'input', 'aria-label': 'Easing curve' });
  const sceneTiming = h('input', { type: 'checkbox' });
  let pending = null;
  const push = (patch) => {
    clearTimeout(pending);
    pending = setTimeout(() => call('setTransition', patch), 120);
  };
  dur.addEventListener('input', () => {
    durValue.textContent = Number(dur.value) === 0 ? 'cut' : `${Number(dur.value).toFixed(1)} s`;
    push({ durationMs: Number(dur.value) * 1000 });
  });
  easing.addEventListener('change', () => call('setTransition', { easing: easing.value }));
  sceneTiming.addEventListener('change', () => call('setTransition', { useSceneTiming: sceneTiming.checked }));

  const editBtn = h('button', {
    class: 'btn small local-only',
    text: '✎ Edit scenes',
    on: {
      click: () => {
        editMode = !editMode;
        root.classList.toggle('edit-mode', editMode);
        editBtn.classList.toggle('primary', editMode);
        editBtn.textContent = editMode ? '✓ Done editing' : '✎ Edit scenes';
      },
    },
  });
  const stopBtn = h('button', { class: 'btn stop', text: '■ STOP', title: 'Stop every camera (Esc)', on: { click: () => app.stopAll() } });

  const grid = h('div', { class: 'scene-grid' });
  root.append(
    h('div', { class: 'panel-head' },
      h('div', { class: 'panel-title', text: 'Scenes' }),
      h('div', { class: 'transition' },
        h('label', { class: 'inline' }, 'Transition', dur, durValue),
        easing,
        h('label', { class: 'inline', title: 'Scenes that define their own duration/easing in config.json use it' }, sceneTiming, 'Use per-scene timing')),
      h('div', { class: 'spacer' }),
      editBtn,
      stopBtn),
    grid,
  );

  function buildGrid(state) {
    grid.replaceChildren();
    tiles.clear();
    if (!state.scenes.length) {
      grid.append(h('div', { class: 'empty' }, 'No scenes yet. Click “Edit scenes”, then “+ New scene” to store the current camera positions.'));
    }
    state.scenes.forEach((scene, i) => {
      const progress = h('div', { class: 'progress' });
      const meta = h('div', { class: 'meta' });
      const tools = h('div', { class: 'edit-tools' },
        h('button', {
          class: 'btn small',
          text: '📷 Save positions',
          title: 'Store where the cameras are NOW into this scene',
          on: {
            click: async (e) => {
              e.stopPropagation();
              const r = await call('saveScene', { id: scene.id });
              if (r) toast(`“${scene.name}” updated from ${Object.keys(r.saved).length} camera(s)${r.missing.length ? ` – no answer from ${r.missing.join(', ')}` : ''}`, r.missing.length ? 'warn' : 'ok');
            },
          },
        }),
        h('button', { class: 'btn small', text: '✎', title: 'Edit', on: { click: (e) => { e.stopPropagation(); openSceneEditor(app, scene.id); } } }));
      const el = h('button', {
        class: 'scene',
        on: { click: () => (editMode ? openSceneEditor(app, scene.id) : app.recallScene(scene.id)) },
      },
      i < 9 ? h('span', { class: 'key', text: String(i + 1) }) : null,
      h('div', { class: 'name', text: scene.name }),
      meta,
      tools,
      progress);
      el.style.setProperty('--c', scene.color || '#6366f1');
      tiles.set(scene.id, { el, progress, meta });
      grid.append(el);
    });
    grid.append(h('button', {
      class: 'scene add',
      on: {
        click: async () => {
          const name = `Scene ${state.scenes.length + 1}`;
          const r = await call('createScene', { name });
          if (r) {
            toast(`Created “${name}” from the current camera positions`, 'ok');
            setTimeout(() => openSceneEditor(app, r.scene), 150);
          }
        },
      },
    }, h('div', { class: 'name', text: '+ New scene' }), h('div', { class: 'meta', text: 'from current camera positions' })));
  }

  function update(state) {
    const key = JSON.stringify(state.scenes.map((s) => [s.id, s.name, s.color]));
    if (key !== gridKey) {
      gridKey = key;
      buildGrid(state);
    }
    const t = state.transition;
    if (document.activeElement !== dur) {
      dur.value = String(t.durationMs / 1000);
      durValue.textContent = t.durationMs === 0 ? 'cut' : `${(t.durationMs / 1000).toFixed(1)} s`;
    }
    if (!easing.options.length) for (const e of state.easings) easing.append(h('option', { value: e.id, text: e.label }));
    if (document.activeElement !== easing) easing.value = t.easing;
    sceneTiming.checked = t.useSceneTiming;

    const m = state.motion;
    for (const scene of state.scenes) {
      const tile = tiles.get(scene.id);
      if (!tile) continue;
      const count = Object.keys(scene.cameras).length;
      const timing = t.useSceneTiming && (scene.durationMs !== undefined || scene.easing)
        ? `${scene.durationMs !== undefined ? fmtSeconds(scene.durationMs) : fmtSeconds(t.durationMs)}${scene.easing ? ' · own curve' : ''}`
        : fmtSeconds(t.durationMs);
      tile.meta.textContent = `${count} camera${count === 1 ? '' : 's'} · ${timing}`;
      const running = m.running && m.sceneId === scene.id;
      tile.el.classList.toggle('active', state.activeSceneId === scene.id);
      tile.progress.style.width = running ? `${(m.progress * 100).toFixed(1)}%` : '0';
    }
  }

  return { update };
}
