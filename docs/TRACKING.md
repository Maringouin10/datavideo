# Person tracking

The camera follows a person it sees in its own RTSP video.

## How it works
1. ffmpeg decodes the camera stream and also sends a small 416x416 picture (about 8 per second) to a detector.
2. The detector is **YOLOX-nano** (Apache-2.0) running on onnxruntime-web (WebAssembly) in a worker thread, so it never slows the camera motion loop.
3. A tracker gives each person a stable ID. Click a person in the video to **lock** on them; otherwise the largest/most central person is followed.
4. The position of the person in the picture is turned into a world angle (using the camera pose at the moment the picture was taken, so video latency is compensated), then a PD-style controller drives pan/tilt (and zoom for the framing preset).
5. If the person is lost for `lostTimeoutMs`, the camera zooms out to find them again.

## Using it
- Open **Settings → Tracking** once and click **Download** (about 19 MB). The `.dmg` / installers already contain these files; the in-app Update button does not.
- On a camera tile: **👤 Track** toggles following, the select picks the framing (`keep`, close-up, medium, wide…).
- Any manual action on that camera (joystick, scene, preset, Smooth-to-Point, Stop) stops tracking on it.
- **Safety:** if the video picture freezes while the head is moving, tracking stops by itself after 3 s; a travel/time limit stops a runaway.
- **Test mode:** simulated cameras show walking people, so you can try the whole thing without hardware.

## Stream Deck / API
| Endpoint | Effect |
|---|---|
| `GET /api/camera/:cam/track` | toggle |
| `GET /api/camera/:cam/track/on` / `/track/off` | on / off |
| `GET /api/camera/:cam/track/framing/:framing` | change framing |
| `GET /api/camera/:cam/track/lock/:id` | lock a person |
| `GET /api/track/off` | stop tracking on every camera |

## Tuning (`tracking` in config.json, per camera override allowed)
| Key | Default | Meaning |
|---|---|---|
| `detectFps` | 8 | detections per second |
| `minScore` | 0.45 | detection confidence |
| `videoLatencyMs` | 300 | delay between the camera moving and the picture showing it. **Measure and adjust.** |
| `responseSeconds` | 0.6 | how fast it closes the gap (smaller = more reactive, more overshoot) |
| `leadSeconds` | 0.25 | how far ahead of a walking person it aims |
| `deadbandPct` | 4 | ignore movement inside this part of the picture |
| `maxPanDegPerSec` / `maxTiltDegPerSec` | 30 / 15 | speed limits |
| `aimY` | 0.42 | vertical aim point (0 = top, 1 = bottom of the picture) |
| `lostTimeoutMs` | 1500 | wait before zooming out |
| `autoZoomOut` | true | zoom out when the person is lost |

`motion.fovWideDeg` (60) and `motion.fovTeleDeg` (3.2) describe the lens; wrong values make the head over- or undershoot.

## Honest limits
Developed and tested with simulated cameras, a fake VISCA camera and real photos for the detector. **Not yet tested on a real PTC-145T/PTC-140**: field of view, video latency and speeds are estimates and will probably need tuning.
