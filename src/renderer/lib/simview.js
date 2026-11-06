// "What a simulated camera would see": a drawn TV studio rendered from the camera's pan, tilt
// and zoom. Used in test mode so moves (and Smooth-to-Point's synchronisation) can be judged by
// eye without real cameras.
//
// The studio is described in angles seen from the camera position (azimuth = pan, elevation =
// tilt, degrees); the view is a window of horizontal field-of-view `fov` centred on the
// camera's direction. FOV follows a 20x zoom: ~60 deg wide end to ~3 deg tele end.

const WIDE_FOV = 60;
const TELE_FOV = 3.2;

/** Horizontal field of view in degrees for a zoom fraction 0 (wide) .. 1 (tele). */
export const fovFor = (zoomFrac) => WIDE_FOV * Math.pow(TELE_FOV / WIDE_FOV, Math.min(1, Math.max(0, zoomFrac)));

// [azimuth, elevation, width, height] in degrees, drawn back to front
const SCENE = {
  wallPanels: Array.from({ length: 24 }, (_, i) => [-180 + i * 15 + 7.5, 14, 13.4, 30]),
  screens: [[-34, 16, 16, 9.5], [0, 19, 22, 12.5], [34, 16, 16, 9.5]],
  lights: Array.from({ length: 13 }, (_, i) => [-72 + i * 12, 38, 3, 2]),
  desk: [0, -9, 56, 9],
};

/**
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} W @param {number} H  canvas size in pixels
 * @param {{pan:number, tilt:number, zoom:number}} view  pan/tilt in degrees, zoom 0..1
 * @param {number} t  time in seconds (screens animate)
 * @param {Array<{az:number,el:number,heightDeg:number,widthDeg:number,color:string,skin:string,name:string}>} people  where everybody is now
 */
export function drawSimView(ctx, W, H, view, t = 0, people = []) {
  const fov = fovFor(view.zoom);
  const vfov = fov * (H / W);
  const ppd = W / fov; // pixels per degree
  const X = (az) => W / 2 + (((az - view.pan + 540) % 360) - 180) * ppd;
  const Y = (el) => H / 2 - (el - view.tilt) * ppd;
  const rect = (az, el, w, hgt) => [X(az - w / 2), Y(el + hgt / 2), w * ppd, hgt * ppd];

  // floor / wall gradient (horizon at elevation 0)
  const horizon = Y(0);
  const g = ctx.createLinearGradient(0, horizon - 40 * ppd, 0, horizon + 40 * ppd);
  g.addColorStop(0, '#0c1226');
  g.addColorStop(0.49, '#1b2547');
  g.addColorStop(0.5, '#141a2c');
  g.addColorStop(1, '#07090f');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // floor lines (perspective-ish)
  ctx.strokeStyle = 'rgba(120,140,200,0.10)';
  ctx.lineWidth = 1;
  for (let az = -180; az <= 180; az += 10) {
    ctx.beginPath();
    ctx.moveTo(X(az), horizon);
    ctx.lineTo(X(view.pan + (az - view.pan) * 2.2), H + 10);
    ctx.stroke();
  }

  for (const [az, el, w, hh] of SCENE.wallPanels) {
    const [x, y, ww, hgt] = rect(az, el, w, hh);
    if (x > W || x + ww < 0) continue;
    ctx.fillStyle = 'rgba(99,102,241,0.10)';
    ctx.fillRect(x, y, ww, hgt);
    ctx.strokeStyle = 'rgba(129,140,248,0.28)';
    ctx.strokeRect(x, y, ww, hgt);
  }
  for (const [az, el, w, hh] of SCENE.lights) {
    const [x, y, ww, hgt] = rect(az, el, w, hh);
    const glow = ctx.createRadialGradient(x + ww / 2, y + hgt / 2, 0, x + ww / 2, y + hgt / 2, ww * 2.2);
    glow.addColorStop(0, 'rgba(255,244,214,0.9)');
    glow.addColorStop(1, 'rgba(255,244,214,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(x - ww * 2, y - ww * 2, ww * 5, hgt + ww * 4);
  }
  // LED screens with a moving gradient
  SCENE.screens.forEach(([az, el, w, hh], i) => {
    const [x, y, ww, hgt] = rect(az, el, w, hh);
    const sg = ctx.createLinearGradient(x, y, x + ww, y + hgt);
    const p = (Math.sin(t * 0.6 + i) + 1) / 2;
    sg.addColorStop(0, i === 1 ? '#312e81' : '#0e7490');
    sg.addColorStop(p, i === 1 ? '#6366f1' : '#22d3ee');
    sg.addColorStop(1, '#0b1020');
    ctx.fillStyle = '#05070d';
    ctx.fillRect(x - 3, y - 3, ww + 6, hgt + 6);
    ctx.fillStyle = sg;
    ctx.fillRect(x, y, ww, hgt);
    if (i === 1) {
      ctx.fillStyle = 'rgba(255,255,255,0.85)';
      ctx.font = `700 ${Math.max(6, 2.6 * ppd)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.fillText('PTZ DIRECTOR', x + ww / 2, y + hgt / 2 + 0.9 * ppd);
    }
  });

  // people behind the desk: from the simulated studio (they walk; the main process uses the same positions)
  for (const p of people) {
    const cx = X(p.az);
    const bodyW = p.widthDeg * ppd;
    if (cx < -bodyW * 3 || cx > W + bodyW * 3) continue;
    const top = Y(p.el + p.heightDeg / 2); // top of the head
    const bottom = Y(p.el - p.heightDeg / 2); // hidden behind the desk
    const headR = p.heightDeg * 0.115 * ppd;
    const shoulderY = top + headR * 2.5;
    ctx.fillStyle = p.color; // torso: shoulders rounded
    ctx.beginPath();
    ctx.ellipse(cx, shoulderY + bodyW * 0.15, bodyW / 2, bodyW * 0.42, 0, Math.PI, 0);
    ctx.fill();
    ctx.fillRect(cx - bodyW / 2, shoulderY + bodyW * 0.15, bodyW, Math.max(0, bottom - shoulderY));
    ctx.fillStyle = p.skin; // neck + head
    ctx.fillRect(cx - headR * 0.35, top + headR * 1.7, headR * 0.7, headR * 1.0);
    ctx.beginPath();
    ctx.arc(cx, top + headR, headR, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#1f1a17'; // hair
    ctx.beginPath();
    ctx.arc(cx, top + headR * 0.85, headR * 1.03, Math.PI, 0);
    ctx.fill();
    ctx.fillStyle = 'rgba(2,6,23,0.75)'; // name strap
    ctx.font = `600 ${Math.max(6, 0.9 * ppd)}px system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText(p.name, cx, Y(-6.6));
  }

  // desk
  const [dx, dy, dw, dh] = rect(...SCENE.desk);
  const dg = ctx.createLinearGradient(0, dy, 0, dy + dh);
  dg.addColorStop(0, '#e2e8f0');
  dg.addColorStop(0.08, '#94a3b8');
  dg.addColorStop(0.1, '#1e293b');
  dg.addColorStop(1, '#0f172a');
  ctx.fillStyle = dg;
  ctx.fillRect(dx, dy, dw, dh);
  ctx.fillStyle = 'rgba(34,211,238,0.85)';
  ctx.fillRect(dx, dy + dh * 0.55, dw, Math.max(1, 0.25 * ppd));
}

/** Where each person is at time t (same formula as src/main/sim/world.js). */
export function simPeopleAt(world, tSec) {
  if (!world) return [];
  return world.people.map((p) => ({
    ...p,
    az: p.az0 + p.amp * Math.sin((2 * Math.PI * tSec) / p.period + p.phase),
    el: p.el,
  }));
}
