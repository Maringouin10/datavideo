// On-screen analog controls: a round thumbstick (pan/tilt) and a vertical rocker (zoom).
//
// Both report values in -1..+1 while held and spring back to 0 when released. The value is
// re-sent every REFRESH_MS while held: the main process stops the camera by itself if these
// refreshes stop arriving (dead-man switch), e.g. when the window loses the mouse.

import { h } from './dom.js';

const REFRESH_MS = 120;
const DEADZONE = 0.08;

/** Softer response near the centre for fine framing, full speed at the edge. */
const curve = (v) => Math.sign(v) * Math.pow(Math.abs(v), 1.6);

function holdLoop(send) {
  let timer = null;
  let current = null;
  return {
    set(values) {
      current = values;
      send(current);
      if (!timer) timer = setInterval(() => current && send(current), REFRESH_MS);
    },
    release() {
      clearInterval(timer);
      timer = null;
      current = null;
    },
  };
}

/**
 * @param {{onMove:(v:{pan:number,tilt:number})=>void, onRelease:()=>void, label:string}} p
 */
export function createJoystick({ onMove, onRelease, label }) {
  const knob = h('div', { class: 'stick-knob' });
  const base = h('div', { class: 'stick', role: 'slider', tabindex: '0', 'aria-label': label, title: 'Drag to pan / tilt – the further, the faster' },
    h('div', { class: 'stick-ring' }), h('div', { class: 'stick-cross' }), knob);
  const loop = holdLoop((v) => onMove(v));
  let active = null;

  const move = (e) => {
    const r = base.getBoundingClientRect();
    const radius = r.width / 2 - 14;
    let dx = e.clientX - (r.left + r.width / 2);
    let dy = e.clientY - (r.top + r.height / 2);
    const len = Math.hypot(dx, dy);
    if (len > radius) {
      dx = (dx / len) * radius;
      dy = (dy / len) * radius;
    }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    let x = dx / radius;
    let y = -dy / radius;
    if (Math.hypot(x, y) < DEADZONE) x = y = 0;
    base.style.setProperty('--glow', String(Math.min(1, Math.hypot(x, y))));
    loop.set({ pan: Number(curve(x).toFixed(3)), tilt: Number(curve(y).toFixed(3)) });
  };
  const end = () => {
    if (active === null) return;
    active = null;
    base.classList.remove('active');
    knob.style.transform = '';
    base.style.setProperty('--glow', '0');
    loop.release();
    onRelease();
  };
  base.addEventListener('pointerdown', (e) => {
    active = e.pointerId;
    base.setPointerCapture(e.pointerId);
    base.classList.add('active');
    move(e);
  });
  base.addEventListener('pointermove', (e) => e.pointerId === active && move(e));
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) base.addEventListener(ev, end);

  // keyboard: arrows nudge while held
  const keys = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
  base.addEventListener('keydown', (e) => {
    const k = keys[e.key];
    if (!k) return;
    e.preventDefault();
    active = 'key';
    base.classList.add('active');
    loop.set({ pan: k[0] * 0.5, tilt: k[1] * 0.5 });
  });
  base.addEventListener('keyup', (e) => keys[e.key] && end());
  base.addEventListener('blur', end);
  return base;
}

/** Vertical spring-loaded rocker for zoom: up = tele (zoom in), down = wide. */
export function createRocker({ onMove, onRelease, label }) {
  const thumb = h('div', { class: 'rocker-thumb' });
  const track = h('div', { class: 'rocker', role: 'slider', 'aria-label': label, title: 'Drag up to zoom in, down to zoom out' },
    h('span', { class: 'rocker-t', text: 'T' }), h('span', { class: 'rocker-w', text: 'W' }), thumb);
  const loop = holdLoop((v) => onMove(v));
  let active = null;
  const move = (e) => {
    const r = track.getBoundingClientRect();
    const half = r.height / 2 - 16;
    const dy = Math.max(-half, Math.min(half, e.clientY - (r.top + r.height / 2)));
    thumb.style.transform = `translateY(${dy}px)`;
    let z = -dy / half;
    if (Math.abs(z) < DEADZONE) z = 0;
    loop.set({ zoom: Number(curve(z).toFixed(3)) });
  };
  const end = () => {
    if (active === null) return;
    active = null;
    track.classList.remove('active');
    thumb.style.transform = '';
    loop.release();
    onRelease();
  };
  track.addEventListener('pointerdown', (e) => {
    active = e.pointerId;
    track.setPointerCapture(e.pointerId);
    track.classList.add('active');
    move(e);
  });
  track.addEventListener('pointermove', (e) => e.pointerId === active && move(e));
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) track.addEventListener(ev, end);
  return track;
}
