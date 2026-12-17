# iPad mode (SHOW page)

A touch page served by PTZ Director itself, built for the show: the PTZ console and the vision mixer are in your hands, the iPad sits in front of you. Open it in Safari on the iPad (or on this computer).

**SHOW mode** – one screen, nothing to scroll, nothing to read twice, every button acts on the first tap, nothing is saved or overwritten:

- **Scenes** – every scene as a huge tile; they share the whole area however many there are. The running scene fills with its colour and shows its progress.
- **Per camera, three big buttons**
  - **▶ PATH** – smooth move to the end point set in SETUP (blue while moving).
  - **AFTER BLACK** – arm it in the black: full shot, then everybody framed when the light is back (violet and pulsing while armed; tap again = cancel).
  - **TRACK** – follow a person (green = following, yellow = looking, red = lost; tap again = off).
  - While a camera is in TRACK, **its live picture replaces the scene tiles**, with a box on each person: **touch a person** and the camera follows them (green box = followed). **AUTO** goes back to the most visible person. **▦ Scènes** shows the scenes again (the **📹 VIDÉO TRACK** button at the top brings the picture back); stopping TRACK brings the scenes back. Several cameras in TRACK: one button each to choose the picture. A real camera needs its RTSP address in the app to show a picture (without it, AUTO still works).
  - A dashed, grey button is not set up yet (its line says what is missing).
- **STOP** – huge, always top right.
- **PAS CONNECTÉ** – if the iPad loses the app, the whole screen turns red until it is back (automatic retry).

**SETUP mode** – **hold ⚙ SETUP** (0.7 s; a tap does nothing, so it cannot be opened by accident). The top bar turns orange. Here: **📍 FIN PATH ICI** (save the path end where the camera is now), **📷 PLAN LARGE ICI** (After Black full shot), **✕ Effacer fin PATH**, the **TRACK framing** (current zoom / wide / medium / close), the path **duration and curve**, and, in the strip under the top bar, **🎛 Vidéo & joystick** (the app's window: video and joystick) and – on a headless server (`server.remoteSettings`) – **⚙ Réglages complets** (every setting: cameras, IP, RTSP, tracking, updates). **✓ TERMINÉ** returns to SHOW.

The page is in French (labels read in a glance); the app on the computer stays in English.

## Control page (the app's window on the iPad)

Address: the iPad address with `/app/` instead of `/ipad` (e.g. `http://192.168.1.20:9000/app/`), or the **🎛 Control** button on the iPad page (**📱 iPad pages** goes back). The **📱 iPad** dialog in the app lists both.

- It is the app's own page, served by the app: everything goes through the same WebSocket as the iPad page, and the live video comes from the computer (its ffmpeg) over the network (`/api/video/<camera>`, ~15 pictures per second).
- Settings, updates, test mode and scene editing stay on the computer (those buttons are hidden on the iPad).
- **📺 Video on / off** on each camera: turns the picture off *on this screen only* (remembered per device). On the iPad the picture is then not downloaded at all (saves the Wi-Fi). The computer keeps reading the camera, because tracking and After Black need the pictures.
- With one camera, the page fits the screen without scrolling (landscape: picture left, tools right; portrait: tools under the picture). The panel at the bottom (Smooth-to-Point, Stream Deck, Log) opens from its tabs.

## Opening it

1. In the app, click **📱 iPad** (top right).
2. If it says the server only accepts this computer, click **Allow the iPad (listen on the whole network)**. (It is the same as Settings → API server → Listen on → *Whole network*.)
3. On the iPad (same Wi-Fi / network), open one of the addresses shown, e.g. `http://192.168.1.20:9000/ipad`. In Safari: **Share → Add to Home Screen** for a full-screen app icon.
4. **Open on this computer** opens the same page in a window of the app (handy on a touch screen or a second monitor).

On a shared network, set an **access token** (Settings → API server). The addresses shown in the app then include `?token=…`; without the right token the page shows *offline*. The page keeps the iPad's screen awake while it is open (iPadOS 16.4 or newer).

## Smooth path (one button per camera)

1. In SETUP: point the camera at the **end** of the move (PTZ console, joystick, scene…) and tap **📍 FIN PATH ICI**: the end point is saved (it stays saved, also after a restart).
2. During the show: move the camera to the **start** with the console.
3. Tap **▶ PATH**: the camera travels smoothly (Smooth-to-Point: pan, tilt and zoom start and arrive together) from where it is to the end point.

Every later tap travels again from wherever the camera is. The duration (3–20 s) and the curve are chosen in SETUP and remembered. A move that is faster than the head can physically go is lengthened automatically.

## After Black (one button per camera)

Once, before the show, in SETUP: frame each camera's **full shot** (the whole stage) and tap **📷 PLAN LARGE ICI**. Saving only exists in SETUP, so it cannot be overwritten by accident during the show.

During the show:

1. Blackout → tap **AFTER BLACK** on the cameras you want. Each one goes to its full shot (nobody sees it in the dark).
2. The app watches the brightness of each camera's picture. When it rises clearly above the darkest level seen since you armed it, the light is back.
3. After a short pause (auto-exposure), the person detector looks at a few pictures and finds everybody.
4. One smooth move frames **the whole group**, close but with room around them, then the mode switches itself off.

Details:

- Armed while the stage is still lit: it first waits for the black, then for the light.
- Nobody found within 5 s of the light: it stays on the full shot and switches off.
- No light after 5 minutes: it switches off.
- Tap the button again to cancel. Any manual action on that camera (joystick, scene, STOP, tracking…) also cancels it.
- Real cameras need the person detector (Settings → Tracking → Download) and the camera's video address, as for person tracking.
- **Test mode**: the page and the app show **💡 Lights off / Lights on**, which switches the simulated studio lights so you can rehearse the whole thing without cameras.

### Tuning (`afterBlack` in config.json)

| Key | Default | Meaning |
|---|---|---|
| `darkLevel` | 0.1 | mean picture brightness (0 = black … 1 = white) under which it counts as "black" |
| `lightRise` | 0.08 | the light is back when brightness rises this much above the darkest level seen |
| `lightFrames` | 3 | … in this many pictures in a row |
| `settleMs` | 700 | wait after the light before looking for people (auto-exposure) |
| `detectTimeoutMs` | 5000 | give up if nobody is found |
| `armTimeoutMs` | 300000 | switch off if the light does not come back |
| `toFullMs` | 1500 | duration of the move to the full shot |
| `frameDurationMs` / `frameEasing` | 2500 / easeInOutCubic | the framing move |
| `marginPct` | 12 | free space around the group, on each side, in % of the picture ("with room") |
| `headroomPct` | 4 | the group sits this much below the centre (room above the heads) |
| `maxZoomFrac` | 0.8 | never zoom in further than this (0 = wide … 1 = full tele): "close, but not too close" |
| `minPersonHeight` | 0.04 | ignore people smaller than this part of the picture (far away, false alarms) |

The framing uses `motion.fovWideDeg` / `motion.fovTeleDeg` (the lens' field of view): if the group ends up too tight or too loose, check those first, then `marginPct`.

## Stream Deck / API

Every iPad button is also a URL (see [STREAMDECK.md](STREAMDECK.md)):

| Endpoint | Effect |
|---|---|
| `GET /api/camera/:cam/path` | smooth-path button (1st press saves the end, then travels there; `?duration=5` overrides) |
| `GET /api/camera/:cam/path/save` / `/path/clear` | save a new end / forget it |
| `GET /api/path/timing?duration=5&easing=easeInOutSine` | duration and curve of the smooth-path buttons |
| `GET /api/camera/:cam/afterblack` | After Black on/off |
| `GET /api/camera/:cam/afterblack/on` / `/off` | arm / cancel |
| `GET /api/camera/:cam/afterblack/full/save` | save the camera's current position as its full shot |
| `GET /api/afterblack/off` | cancel After Black on every camera |
| `GET /api/sim/lights/off` / `/on` | test mode only: simulated studio lights |

## Honest limits

Developed and tested with simulated cameras (test mode, automated tests and the page in a browser emulating an iPad). **Not yet tested on a real PTC-145T / PTC-140 or on a real stage blackout**: the brightness thresholds, the lens field of view and the video latency are estimates, and will probably need tuning on site.
