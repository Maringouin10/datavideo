# iPad mode

A touch control page served by PTZ Director itself: open it in Safari on an iPad (or on this computer) and press buttons, like a Stream Deck.

- **Scenes** – every scene, with the move's progress, and a big **STOP**.
- **Smooth path** – one button per camera: a smooth move to an end point you set by pointing the camera.
- **After Black** – one button per camera: during a blackout the camera goes to its full shot, and as soon as the light is back it frames everybody on stage, then switches itself off.
- **🎛 Control** – the app's own window on the iPad: live video, joystick, zoom rocker, person tracking, scenes and *Save to scene*, all on one screen. Same page as on the computer, so it looks and works the same.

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

1. Point the camera at the **end** of the move (joystick, scene, remote…) and **tap** its button: the end point is saved (it stays saved, also after a restart).
2. Move the camera to the **start**.
3. **Tap** the button: the camera travels smoothly (Smooth-to-Point: pan, tilt and zoom start and arrive together) from where it is to the end point.

Every later tap travels again from wherever the camera is. **Hold** the button (0.7 s) to save a new end point; **Clear end** forgets it. The duration (2–20 s) and the curve are chosen at the top of the page and remembered. A move that is faster than the head can physically go is lengthened automatically.

## After Black (one button per camera)

Once, before the show: frame each camera's **full shot** (the whole stage) and press **📷 Save full**. Replacing a saved full position needs a **hold**, so it cannot be overwritten by accident during the show.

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
