// Small DOM helpers. Text always goes through textContent – never innerHTML – so names coming
// from config.json can not inject markup into the UI.

const SVG_NS = 'http://www.w3.org/2000/svg';

function apply(el, props) {
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'text') el.textContent = v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'style') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && !(el instanceof SVGElement)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/** h('button', {class:'btn', on:{click}}, 'Label') */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  apply(el, props);
  append(el, children);
  return el;
}

export function s(tag, props, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  apply(el, props);
  append(el, children);
  return el;
}

export function toast(message, kind = 'info', ms = 3800) {
  const el = h('div', { class: `toast ${kind}`, text: message, role: 'status' });
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

/** Call a main-process action; errors become a red toast and resolve to undefined. */
export async function call(action, params, { quiet = false } = {}) {
  try {
    return await window.ptz.invoke(action, params);
  } catch (e) {
    if (!quiet) toast(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error', 6000);
    return undefined;
  }
}

/**
 * Modal dialog. `body` is a node; actions: [{label, kind, onClick(close) -> keep open if returns false}]
 */
export function modal({ title, body, actions = [], wide = false, onClose }) {
  const root = document.getElementById('modal-root');
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
    onClose?.();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  };
  const foot = h('div', { class: 'modal-foot' });
  for (const a of actions) {
    if (a.spacer) {
      foot.append(h('div', { class: 'spacer' }));
      continue;
    }
    foot.append(
      h('button', {
        class: `btn ${a.kind || ''}`,
        text: a.label,
        disabled: a.disabled,
        on: {
          click: async () => {
            const keep = await a.onClick?.(close);
            if (keep !== false && !a.keepOpen) close();
          },
        },
      }),
    );
  }
  const dialog = h('div', { class: `modal ${wide ? 'wide' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    h('div', { class: 'modal-head' }, title, h('div', { class: 'spacer' }), h('button', { class: 'btn ghost icon-only', text: '✕', 'aria-label': 'Close', on: { click: close } })),
    h('div', { class: 'modal-body' }, body),
    actions.length ? foot : null);
  const backdrop = h('div', { class: 'modal-backdrop', on: { mousedown: (e) => e.target === backdrop && close() } }, dialog);
  root.append(backdrop);
  document.addEventListener('keydown', onKey);
  dialog.querySelector('input, select, button.primary')?.focus();
  return { close, dialog };
}

export const fmtSeconds = (ms) => `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const SCENE_COLORS = ['#38bdf8', '#a78bfa', '#34d399', '#f472b6', '#fbbf24', '#f87171', '#818cf8', '#2dd4bf'];
