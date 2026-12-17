# Smooth-to-Point

## The problem

A VISCA camera understands "move pan/tilt to X at speed N" and "move zoom to Z". Sent as-is, every axis runs at its own speed. A diagonal pan finishes its tilt early, the zoom races ahead or lags behind, and the picture drifts, zooms, then stops abruptly. With several cameras in a scene, each camera also finishes at a different time.

## The idea

Treat `(pan, tilt, zoom)` as **one point** and move it along the straight line from start to target, driven by **one** eased progress value:

```
s(t)     = ease(t / T)                         0 → 1
axis(t)  = start_axis + (end_axis − start_axis) · s(t)     for pan, tilt and zoom
```

Every axis uses the same `s(t)`, so they all start at `t = 0`, accelerate and decelerate together, and arrive at `t = T`. A scene uses one `T` and one curve for all its cameras, so the whole scene lands together too. (`src/main/motion/trajectory.js`)

## Driving a real head along the path

The camera cannot be handed a curve, so the engine steers it `tickHz` times per second (default 20) per camera (`src/main/motion/engine.js`). There are three ways to do it – `smooth.driveMode`, also in Settings → Smooth-to-Point:

### Speed mode (`velocity`, the default since 1.10)

Each tick every axis gets a **speed**, not a position: VISCA *Pan-tiltDrive* (direction + speed index) and *Zoom variable* (direction + speed 0–7). The camera holds that speed until the next value, so it never brakes between ticks – the cause of the jerks ("à-coups") seen with the position mode on real heads, which re-plan and often slow down on every new "go to".

- **Feed-forward:** the speed of the curve `velocityLeadMs` (80 ms) from now, which covers the command delay and the head's acceleration.
- **Feedback:** the measured lag (≈10 position readings per second) is closed over ~0.35 s, plus an integral that learns a steady lag (the camera's real speeds differing from the speed model).
- **No overshoot:** the speed is capped so the remaining distance still takes at least 0.3 s – the head never passes the target and comes back. An axis never reverses during the curve.
- **Slow ends of the curve:** an axis starts once the curve needs half of its slowest speed, and once it rolls it never stops before the target: it keeps its slowest speed (a little ahead of the curve if the camera cannot go slower) and stops only when ~0.15 s of travel remains. Stop-and-go at the slow start/end of an S-curve was the jerk seen on real heads, whose slowest speed is often faster than the speed model. While held at that speed and ahead, the integral does not wind up. On a very slow, short move an axis may therefore arrive before the others: the camera cannot go slower than its index 1.
- **Dead-man:** a speed order is a standing order. Without a new value within 0.5 s (frozen app) the camera stops by itself.
- **Landing** as below: the last millimetres are an exact closed-loop "go to".

Limits: VISCA has 24 pan / 20 tilt speeds and only **8 zoom speeds**, so the speed changes in small steps; at the slow ends the zoom may finish up to ~0.2 s before pan and tilt. If a camera's zoom looks better by position, use `velocity-pt` (pan/tilt by speed, zoom by position).

### Position mode (`position`, the older way)

1. **Look ahead.** Command the position the path will reach `lookaheadMs` (150 ms) from now. The target is always slightly ahead, so the head never slows down between updates and the motion stays continuous instead of becoming a staircase.
2. **Per-axis speed.** For pan and tilt, pick the VISCA speed index that matches the speed the curve needs *right now* on that axis. On a diagonal move pan and tilt get different indexes, which is what keeps them in step. Speeds are rounded up and multiplied by `speedHeadroom` (1.25).
3. **Closed loop.** While moving, each camera is asked for its position about 10 times per second. If the head is behind the path, its speed is raised (and lowered if it is ahead), correcting the lag over about 0.4 s. This absorbs the difference between the assumed speed curve and the real camera.
4. **Landing.** At the end of the curve the engine reads the real position and closes the remaining gap at an appropriate speed. It repeats until the camera reports it has stopped on target. The move is reported as finished only then.

Zoom has no speed parameter in VISCA's direct mode, so the zoom target simply follows the same look-ahead path.

**Physically impossible moves.** An eased curve's fastest moment is faster than its average (×3 for the cubic S-curve). If a requested duration would need a head to go faster than its limit (PTC-145: 60 °/s pan, 30 °/s tilt), the whole move is lengthened so everyone stays in sync. The app shows a message such as "Lengthened to 6.2 s – cam2.pan cannot go faster". Turn this off with `smooth.autoExtendDuration: false`.

**Interrupting a move.** Pressing another scene while moving re-targets from where the path is *now*, so the cameras do not jump back.

## Measured

`node tools/sync-report.js` drives three simulated heads to different targets (9 axes in total). The simulator has inertia, speed limits, and a speed curve that deliberately differs from the controller's model.

| method | worst gap between axes during the move | spread of arrival times (97 % of travel) |
|---|---|---|
| ordinary "go to" commands, same speed index | 83 % of travel | 2.65 s |
| Smooth-to-Point, 4 s, cubic | 8 % | 0.06 s |

The automated tests (`test/smooth.test.js`) assert these properties on every run. They also cover a head 30 % slower than modelled and with a very different speed curve.

## Tuning on real cameras (`config.json`)

| Symptom | Try |
|---|---|
| Path jerks (à-coups) | `smooth.driveMode: "velocity"` (default). Zoom stepping: `"velocity-pt"` |
| Speed mode: heads lag a bit at the end | raise `smooth.velocityLeadMs` (e.g. 150) |
| Very slow moves arrive early on one axis | the camera's slowest speed is the limit: lengthen less, or use a faster easing (`easeInOutSine`) |
| Log shows "command buffer full" | lower `smooth.tickHz` (e.g. 10) and raise `smooth.lookaheadMs` (e.g. 250) |
| Motion slightly stepped at very slow speeds | raise `smooth.lookaheadMs` |
| Heads lag behind and land late | raise `smooth.speedHeadroom` (1.5), or lower `motion.speedExponent` |
| Moves get lengthened more than necessary | raise `motion.panMaxDegPerSec` / `tiltMaxDegPerSec` / `zoomMaxUnitsPerSec` to your camera's real limits |
| Degree read-out wrong | fix `motion.panUnitsPerDegree` / `tiltUnitsPerDegree` |

If you measure a camera's real speed for each VISCA index, put the values (°/s, index 1 first) in `motion.panSpeedTableDegPerSec` / `tiltSpeedTableDegPerSec`. They are then used instead of the model.
