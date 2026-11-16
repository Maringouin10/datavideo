# Stream Deck and Bitfocus Companion

PTZ Director runs a small control server while it is open:

- HTTP: `http://127.0.0.1:9000` (port and listening address in **Settings → API server**)
- WebSocket: `ws://127.0.0.1:9000/ws`

Every action works with a plain **GET** request, so any tool that can "open a URL in the background" can drive the cameras. The **Stream Deck / API** tab in the app lists the exact URL for each of your scenes and cameras. You can also open `http://127.0.0.1:9000/` in a browser for the same list.

## Option A – Bitfocus Companion (recommended)

1. In Companion, add a connection of type **Generic: HTTP Requests**.
2. Set **Base URL** to `http://127.0.0.1:9000`. If Companion runs on another computer, use this computer's IP, and set **Settings → API server → Listen on** to *Whole network* in PTZ Director.
3. Create a button → **Press** action → *HTTP Requests: GET* → URL `/api/scene/full`.
4. Repeat for each scene, and add a STOP button with `/api/stop`.

**Joystick-style buttons** (move while held):

- *Press*: `GET /api/camera/cam1/jog?pan=-1&speed=0.4&ttl=3000`
- *Release*: `GET /api/camera/cam1/jog/stop`

`ttl` is a dead-man timer in milliseconds: if the release is lost, the camera stops by itself.

**Live feedback**: the WebSocket at `/ws` pushes the full state (`{"event":"state","data":{...}}`) whenever something changes. It includes `activeSceneId`, `motion.running` and `motion.progress`, which you can use to light up the active scene's button.

## Option B – Elgato Stream Deck app

The Elgato app has no built-in "send HTTP request" action. Install an HTTP-request plugin from the Stream Deck store (search for "API" or "web request"), then paste the full URL, e.g. `http://127.0.0.1:9000/api/scene/full`, with method GET.

(The built-in *Website* action opens a browser tab, which works but is clumsy.)

## Every endpoint

All responses are JSON: `{"ok":true,"result":…}` or `{"ok":false,"error":"…"}` with a matching HTTP status (400 bad input, 401 token, 403 not allowed, 404 unknown scene/camera).

| Method & path | Does |
|---|---|
| `GET /api/scene/{scene}` | Recall a scene: all its cameras move together. `{scene}` = id, name, or number (1 = first). |
| `GET /api/scene/{scene}?duration=8&easing=easeInOutSine` | Same, with explicit timing (`duration` in seconds, or `durationMs`). |
| `GET /api/scene/{scene}/save` | Store the cameras' current positions into the scene (`?cam=cam1,cam2` to limit). |
| `GET /api/smooth?cam=cam1&pan=0&tilt=60&zoom=4000&duration=5` | Smooth-to-Point to coordinates. `cam` may list several: `cam=cam1,cam3`. Any of pan/tilt/zoom may be omitted. |
| `POST /api/smooth` | Body `{"durationMs":5000,"easing":"easeInOutCubic","moves":[{"camera":"cam1","pan":0,"tilt":60,"zoom":3000},{"camera":"cam2","pan":-400}]}` |
| `GET /api/stop` (`?cam=cam2`) | Stop all (or some) cameras immediately. |
| `GET /api/home` (`?cam=cam2`) | Send cameras to their home position. |
| `GET /api/camera/{cam}/stop` / `…/home` | Per camera. `{cam}` = id, name, or number. |
| `GET /api/camera/{cam}/preset/{n}` | Recall the camera's own memory preset `n` (0–254). |
| `GET /api/camera/{cam}/preset/{n}/store` | Store the camera's memory preset `n`. |
| `GET /api/camera/{cam}/jog?pan=1&tilt=0&zoom=0&speed=0.5&ttl=1000` | Joystick move. pan/tilt/zoom are −1…1 (fractions give proportionally slower speeds); speed 0–1 is the maximum. |
| `GET /api/camera/{cam}/jog/stop` | End the joystick move. |
| `GET /api/transition?duration=3&easing=easeInOutCubic` | Set the default transition used by scene buttons. |
| `GET /api/status` | Full state: cameras, positions, scenes, motion. |
| `GET /api/endpoints` | The URL catalogue shown in the app. |
| `POST /api/action/{name}` | Generic: any remote-allowed action with a JSON body (see below). |

Add `&wait=1` to a scene or smooth request to get the reply only when the move has finished (useful in Companion step sequences).

Easing names: `linear`, `easeInOutSine`, `easeInOutQuad`, `easeInOutCubic`, `easeInOutQuart`, `smootherstep`, `easeOutCubic`, `easeInCubic`.

## Tracking endpoints
`/api/camera/:cam/track`, `/track/on`, `/track/off`, `/track/framing/:framing`, `/track/lock/:id`, and `/api/track/off` (all cameras). See [TRACKING.md](TRACKING.md).

## iPad mode endpoints
`/api/camera/:cam/path`, `/path/save`, `/path/clear`, `/api/path/timing`, `/api/camera/:cam/afterblack` (`/on`, `/off`, `/full/save`), `/api/afterblack/off`, `/api/sim/lights/:on|off`. See [IPAD.md](IPAD.md). The iPad page itself is at `/ipad`.

## WebSocket

```json
→ {"id": 1, "action": "recallScene", "params": {"id": "full", "durationMs": 4000}}
← {"id": 1, "ok": true, "result": {"scene": "full", "durationMs": 4000, ...}}
← {"event": "state", "data": { ... }}
```

Remote actions: `getState`, `recallScene`, `smoothTo`, `stop`, `home`, `jog`, `recallPreset`, `storePreset`, `setTransition`, `saveScene`, `createScene`, `getLog`, the tracking actions, and the iPad-mode actions `pathPress`, `pathSave`, `pathClear`, `setPathTiming`, `afterBlackSaveFull`, `afterBlackArm`, `afterBlackCancel`, `afterBlackToggle`, `simLights`. Settings and updates can only be changed in the app itself.

## Security

- The server listens on `127.0.0.1` (this computer only) unless you choose *Whole network*.
- Set an **access token** in Settings when the network is shared. Then send it as `Authorization: Bearer <token>`, `X-API-Key: <token>`, or `?token=<token>` (the app's URL list includes it automatically).
- Requests whose `Host` header is not an IP address, `localhost`, or a `.local` name are refused. This stops web pages from reaching the server through DNS rebinding. Add other hostnames to `server.allowedHosts` in `config.json`.
- No CORS headers are sent, so other web pages cannot read the responses.
