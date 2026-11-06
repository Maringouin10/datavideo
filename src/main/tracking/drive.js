'use strict';

/**
 * Speeds in degrees per second -> VISCA drive parameters (direction + speed index), using the
 * camera's speed model so the head really moves at the commanded speed.
 */

/**
 * @param {{panDegPerSec:number,tiltDegPerSec:number,zoomDir:number,zoomLevel:number}} v
 * @param {{pan:object, tilt:object}} models  speed models from the Camera
 * @param {{pan:number, tilt:number}} unitsPerDegree
 * @returns {{panDir:number,panSpeed:number,tiltDir:number,tiltSpeed:number,zoomDir:number,zoomSpeed:number}}
 */
function velocityToDrive(v, models, unitsPerDegree) {
  const axis = (degPerSec, model, upd) => {
    const idx = model.indexNearest(Math.abs(degPerSec) * upd);
    return idx === 0 ? { dir: 0, speed: 1 } : { dir: Math.sign(degPerSec), speed: idx };
  };
  const pan = axis(v.panDegPerSec, models.pan, unitsPerDegree.pan);
  const tilt = axis(v.tiltDegPerSec, models.tilt, unitsPerDegree.tilt);
  return {
    panDir: pan.dir,
    panSpeed: pan.speed,
    tiltDir: tilt.dir,
    tiltSpeed: tilt.speed,
    zoomDir: v.zoomDir || 0,
    zoomSpeed: v.zoomDir ? Math.min(7, Math.max(1, v.zoomLevel || 1)) : 0,
  };
}

module.exports = { velocityToDrive };
