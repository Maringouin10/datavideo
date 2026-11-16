# config.json reference

Only write the keys you want to change; everything else uses the defaults below. Problems never crash the app. They are shown in a banner and the Log tab, and the bad value is replaced by its default.

## `cameras` (list)

| Key | Default | Meaning |
|---|---|---|
| `id` | `cam1`, `cam2`, … | Short unique id, used in scenes and API URLs |
| `name` | `Cam 1` | Display name (also accepted in API URLs) |
| `ip` | – | Camera IP address (required unless `simulate`) |
| `protocol` | `visca-udp` | `visca-udp` (Sony VISCA over IP header), `visca-udp-raw`, `visca-tcp` |
| `port` | 52381 / 1259 / 5678 | Depends on `protocol`; use **Settings → Detect** to find it |
| `viscaAddress` | `1` | VISCA camera address (1 for IP control) |
| `enabled` | `true` | `false` keeps the camera in the file but ignores it |
| `simulate` | `false` | Use the built-in simulator instead of a real camera |
| `videoUrl` | `""` | RTSP address of the camera's video, e.g. `rtsp://192.168.1.101:554/…` |
| `videoUser`, `videoPassword` | `""` | Login for the video stream (inserted into the address automatically) |
| `limits` | `{"pan":[-2448,2448],"tilt":[-432,1296],"zoom":[0,16384]}` | Raw position range; targets are clamped to it |
| `motion` | – | Per-camera overrides of the global `motion` section |

## `scenes` (list)

| Key | Meaning |
|---|---|
| `id` | Unique id used in `/api/scene/{id}` (derived from the name if missing) |
| `name` | Button label |
| `color` | `#rrggbb` accent colour |
| `durationMs` | Optional own duration (0 = instant cut) |
| `easing` | Optional own curve |
| `cameras` | `{ "cam1": { "pan": 0, "tilt": 60, "zoom": 3000 }, "cam2": { "preset": 4 } }`. Omitted axes are not moved, `preset` recalls the camera's own memory instead, and cameras not listed are not touched. |

## `smooth`

| Key | Default | Meaning |
|---|---|---|
| `defaultDurationMs` | 4000 | Transition duration when nothing else is specified |
| `defaultEasing` | `easeInOutCubic` | `linear`, `easeInOutSine`, `easeInOutQuad`, `easeInOutCubic`, `easeInOutQuart`, `smootherstep`, `easeOutCubic`, `easeInCubic` |
| `tickHz` | 20 | Updates per second sent to each moving camera (2–60) |
| `lookaheadMs` | 150 | How far ahead on the path the pan/tilt head is aimed |
| `zoomLookaheadMs` | 60 | Same for the zoom (it reacts faster than the head) |
| `speedHeadroom` | 1.25 | Speed margin on top of what the path needs |
| `autoExtendDuration` | true | Lengthen moves the heads cannot physically follow |
| `finalRepeatMs` | 150 | Interval of the closed-loop landing passes |

## `motion` (all cameras; override per camera)

| Key | Default | Meaning |
|---|---|---|
| `panUnitsPerDegree`, `tiltUnitsPerDegree` | 14.4 | Raw units per degree (display and speed maths) |
| `panMaxDegPerSec`, `tiltMaxDegPerSec` | 60, 30 | Head speed limits (PTC-145 datasheet) |
| `panSpeedIndexMax`, `tiltSpeedIndexMax` | 24, 20 | Highest VISCA speed index |
| `speedExponent` | 1.5 | Shape of the index → speed curve: speed = max · (index / maxIndex)^exponent |
| `panSpeedTableDegPerSec`, `tiltSpeedTableDegPerSec` | null | Measured °/s for each index (overrides the curve) |
| `zoomMaxUnitsPerSec` | 6000 | Zoom speed limit used for duration planning |
| `fallbackPanSpeedIndex`, `fallbackTiltSpeedIndex` | 10, 8 | Speed used when a camera's position is unknown |

## `server` (Stream Deck / Companion API)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | true | Run the API server |
| `host` | `127.0.0.1` | `0.0.0.0` to accept other computers (Companion elsewhere) |
| `port` | 9000 | TCP port |
| `token` | `""` | When set, required on every request |
| `allowedHosts` | `[]` | Extra hostnames accepted in the `Host` header |

## `update`

| Key | Default | Meaning |
|---|---|---|
| `repo` | `maringouin10/datavideo` | GitHub repository to update from |
| `channel` | `release` | `release` (latest GitHub Release) or `main` (package.json on `branch`) |
| `branch` | `main` | Branch for the `main` channel and the fallback |
| `fallbackToBranch` | true | Use the branch if the repository has no releases |
| `token` | `""` | GitHub token, only needed for private repositories |
| `apiBase` | `https://api.github.com` | For GitHub Enterprise: `https://<host>/api/v3` |

## `video`

| Key | Default | Meaning |
|---|---|---|
| `enabled` | true | Show live video for cameras that have a `videoUrl` |
| `ffmpegPath` | `""` | Use this ffmpeg instead of the bundled / Homebrew one |
| `fps` | 15 | Pictures per second in the preview (1–30) |
| `width` | 960 | Preview width in pixels |

## `tracking`
Person-following settings (`enabled`, `detectFps`, `minScore`, `videoLatencyMs`, `responseSeconds`, `leadSeconds`, `deadbandPct`, `maxPanDegPerSec`, `maxTiltDegPerSec`, `aimY`, `lostTimeoutMs`, `autoZoomOut`, `framing`). See [TRACKING.md](TRACKING.md).

## `ipad`, `smoothPaths`, `afterBlack`

iPad mode (see [IPAD.md](IPAD.md)). Saved by the app; you rarely edit them by hand.

| Key | Default | Meaning |
|---|---|---|
| `ipad.pathDurationMs` | 5000 | Duration of the smooth-path buttons |
| `ipad.pathEasing` | easeInOutCubic | Their curve |
| `smoothPaths` | `{}` | `{"cam1": {"pan":…, "tilt":…, "zoom":…}}`: end point of each camera's smooth path |
| `afterBlack.positions` | `{}` | Same shape: each camera's full shot for After Black |
| `afterBlack.*` | | Light detection and framing settings – table in [IPAD.md](IPAD.md#tuning-afterblack-in-configjson) |

## `testMode`

`true` replaces every camera by a simulator (the **🧪 Test mode** button sets it). Nothing is sent to real cameras.

## `polling`

| Key | Default | Meaning |
|---|---|---|
| `intervalMs` | 300 | How often idle cameras are asked for their position |

## Environment variables

| Variable | Effect |
|---|---|
| `PTZ_CONFIG` | Path of the config.json to use |
| `PTZ_USER_DATA` | Folder for settings and downloaded updates (portable setups) |
| `PTZ_SIMULATE=1` | Same as `--simulate`: every camera is simulated |
| `PTZ_NO_OVERLAY=1` | Ignore downloaded updates and run the installed code |
| `PTZ_SCAN_HOSTS` | Comma-separated addresses for **Find cameras** to scan instead of the local network |
| `PTZ_FFMPEG` | Path of the ffmpeg to use |
| `GITHUB_TOKEN` | Used when `update.token` is empty |
