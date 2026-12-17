# PTZ Director

Multi-camera control panel for **Datavideo PTC-145T** PTZ cameras (VISCA over IP), for macOS, Windows and Linux.

- **Scenes** – one button moves *every* camera of a scene at once ("Full View", "Wide Shot", "Host Focus", …).
- **Smooth-to-Point** – pan, tilt and zoom start together, follow one easing curve and arrive at the same instant, on every camera of the scene.
- **Stream Deck / Bitfocus Companion** – built-in HTTP + WebSocket server; every scene and every Smooth-to-Point move is one URL.
- **Update button** – checks a GitHub repository (latest release or the `main` branch), downloads the new version, installs it and restarts.
- **Live video** from each camera's RTSP stream, right in its card (ffmpeg is bundled with the installers).
- **Analog on-screen joystick** and zoom rocker per camera: the further you push, the faster it moves.
- **iPad SHOW page**: one screen made for a live show (huge scene tiles, PATH / AFTER BLACK / TRACK per camera – in TRACK the live picture replaces the scenes, touch a person to follow them –, huge STOP, red screen if the connection drops; saving only in a separate SETUP mode), served by the app to Safari on the iPad – and **🎛 Control**, the app's own window on the iPad (live video, joystick, zoom, tracking).
- **One camera = one screen**: with a single camera everything fits without scrolling (picture left, tools right). **📺 Video on/off** per camera and per screen.
- **After Black**: armed during a blackout, the camera goes to its full shot and, as soon as the light is back, frames everybody on stage, then switches itself off.
- **Test mode**: every camera is simulated, with a drawn studio view that moves like the real shot.
- Dark UI, "save current positions into a scene", Stream Deck URL list, settings with camera auto-detect.

![Scene recall in progress: all three cameras heading to their targets](docs/screenshot.png)

---

## One-command install (Windows or Linux)

No Git, no admin rights needed (Linux asks for `sudo` once, for system libraries). The script installs Node.js if needed, downloads the latest code from this repository, installs everything (Electron, ffmpeg for live video, the person detector), creates shortcuts and starts the app. Run it again at any time to update: your `config.json` (cameras, scenes) is kept.

**Windows 10/11** – open *PowerShell* (Start menu → type `powershell`) and paste:

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/Maringouin10/datavideo/main/install/install-windows.ps1 | iex"
```

Installs into `%LOCALAPPDATA%\PTZ Director\app`. Shortcuts: Desktop and Start menu (*PTZ Director*, *PTZ Director (simulation)*, *Mettre à jour PTZ Director*). Accept the Windows Firewall prompt on first start (private network) so the cameras and the Stream Deck can reach the app.

**Linux (Ubuntu 22.04 / 24.04, Debian, Mint…)** – open a terminal and paste (as your normal user, not root):

```bash
wget -qO- https://raw.githubusercontent.com/Maringouin10/datavideo/main/install/install-linux.sh | bash
```

Installs into `~/.local/share/ptz-director/app`. Starts from the application menu, the desktop icon or the `ptz-director` command (`ptz-director --simulate` for test mode); `ptz-director-update` re-runs the installer.

**Ubuntu Server (no screen)** – the same command. The installer sees there is no desktop (or force it with `PTZ_SERVER=1`) and then:
- runs the app on a virtual screen (Xvfb) as the systemd service `ptz-director`: it starts at boot and restarts by itself (also after an in-app update);
- makes the API listen on the network (`server.host` `0.0.0.0`) **without a token** (meant for a closed network / VLAN; run the installer with `PTZ_TOKEN=1` to require one) and opens ports 9000 and 5900 if `ufw` is on;
- turns on `server.remoteSettings`: the browser version of the app gets **every setting** (cameras, IP, RTSP, tracking, detector, updates, test mode) – the iPad is the server's only screen. On the iPad: hold **⚙ SETUP** → **⚙ Réglages complets**. Only the update source (`update.repo`, `update.token`) stays editable in config.json alone;
- prints the links at the end: **iPad** `http://<server>:9000/ipad`, the full app `http://<server>:9000/app/`, and as a fallback the app's window over **screen sharing** (Mac: Finder → Go → Connect to Server… `vnc://<server>:5900`, password in `~/.local/share/ptz-director/vnc-password.txt`).

Without a token, browser pages from other web sites still cannot use the WebSocket (same-origin check).

Status and log: `sudo systemctl status ptz-director`, `journalctl -u ptz-director -f`. Give the server a fixed IP (or a DHCP reservation) so the iPad link keeps working.

## Quick start (run from source)

You need **Node.js 20 or newer** (<https://nodejs.org>, the LTS installer is fine) and Git.

```bash
git clone https://github.com/maringouin10/datavideo.git
```

```bash
cd datavideo
```

```bash
npm install
```

```bash
npm start
```

No cameras at hand? Click **🧪 Test mode** (top right): every camera is replaced by a simulator that moves like a real head, and a banner reminds you that nothing is sent to the real cameras. The setting is remembered; click again (or **Back to real cameras**) to leave it. From a terminal, `npm run start:sim` starts directly in test mode.

Commands are identical on macOS (Terminal) and Windows (PowerShell or Command Prompt).

### First steps

1. **Settings → Cameras → 🔍 Find cameras**: scans the local network (ONVIF discovery + a VISCA query to every address of your /24 network, ~3 s), lists the PTZ cameras with their control protocol already detected; tick them and **Add selected**. Datavideo cameras are then asked for their own settings (model, VISCA port, RTSP stream names), so control **and** video are filled in automatically. Or enter an IP address yourself and press **Detect**. Detect tries the usual VISCA-over-IP variants (UDP 52381 with Sony header, TCP 5678, UDP 1259, port 5002) and fills in the one that answers. Make sure *VISCA over IP* is enabled in the camera's web page.
2. Point the cameras with the joystick on each card (or the camera remote).
3. **Edit scenes → 📷 Save positions** on a scene stores where every camera is now. **+ New scene** creates one from the current positions.
4. Click a scene (or press its number key **1–9**). **Esc** stops every camera.

## Live video (RTSP)

Each camera card shows the camera's picture. In **Settings → Cameras**, paste the camera's **RTSP address** under *Video* and press **▶ Test video**. The address is shown in the camera's web page (streaming / RTSP settings), typically `rtsp://<ip>:554/…`. If the camera asks for a login, type it in the **User** / **Password** fields next to the address (Datavideo cameras often ship with `admin` / `admin`). Don't know the address? Enter the login and press **🔎 Find path**: the app tries the usual RTSP paths and fills in the one that gives a picture. Errors are explained ("wrong username or password", "no stream at this path", …).

How it works: Chromium cannot play RTSP, so the app runs **ffmpeg** in the background, one per camera, turning the stream into ~15 images per second (latency typically 150–400 ms). That's fine for framing, but it doesn't replace a broadcast monitor. A stream that drops reconnects by itself.

- The **.dmg / installers include ffmpeg**. Running from source, install it (`brew install ffmpeg` on macOS) or set `video.ffmpegPath`.
- If you updated an older installed app with the **Update** button, it has no bundled ffmpeg: install ffmpeg with Homebrew, or install the new `.dmg` once.
- The bundled ffmpeg comes from the [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) project. It is GPL-licensed; its licence ships next to it (`Resources/ffmpeg/ffmpeg-LICENSE.txt`). If you distribute the app outside your own organisation, check that this suits you.
- Video settings: `video.fps` (15), `video.width` (960 px), `video.enabled`.

## Build installers

Installers are built with electron-builder. Build each platform on that platform:

| Platform | Command | Output (in `dist/`) |
|---|---|---|
| macOS (Intel + Apple Silicon) | `npm run fetch-ffmpeg -- darwin-arm64 darwin-x64` then `npm run dist:mac` | `.dmg` and `.zip` |
| Windows (x64) | `npm run fetch-ffmpeg -- win32-x64` then `npm run dist:win` | NSIS installer `.exe` and a portable `.exe` |

You don't need to do this for the Mac: every push to `main` builds the `.dmg` on GitHub (*Actions → Build macOS app → Artifacts*), including ffmpeg.

The builds are **not code-signed** (that needs an Apple Developer ID / a Windows code-signing certificate):

- **macOS**: the first time, right-click the app → *Open* → *Open*. If macOS says the app "is damaged", run `xattr -cr "/Applications/PTZ Director.app"` once.
- **Windows**: SmartScreen shows "Windows protected your PC" → *More info* → *Run anyway*.

## Configuration – `config.json`

| Running from… | `config.json` used |
|---|---|
| source (`npm start`) | `config.json` in the project folder |
| installed app | macOS `~/Library/Application Support/PTZ Director/config.json`, Windows `%APPDATA%\PTZ Director\config.json` (created from the bundled default on first start) |
| anywhere | set the `PTZ_CONFIG` environment variable to a path to override |

**File → Show config.json** opens its folder. Most settings can also be changed in the app (**Settings**), and scene positions are saved by the app. A minimal example:

```json
{
  "cameras": [
    { "id": "cam1", "name": "Cam 1", "ip": "192.168.1.101", "protocol": "visca-udp", "port": 52381 }
  ],
  "scenes": [
    {
      "id": "full", "name": "Full View", "color": "#38bdf8", "durationMs": 5000, "easing": "easeInOutCubic",
      "cameras": { "cam1": { "pan": 0, "tilt": 100, "zoom": 0 } }
    }
  ]
}
```

Positions are raw VISCA values (pan ±2448 ≈ ±170°, tilt −432…1296 ≈ −30°…+90°, zoom 0 = wide … 16384 = tele by default). The scene coordinates in the shipped `config.json` are **examples** – store your real framings with *Save positions*. Every key is documented in [docs/CONFIG.md](docs/CONFIG.md). Mistakes in the file never crash the app; they are listed in a yellow banner and in the Log tab.

## Stream Deck / Bitfocus Companion

The app runs a local server (default `http://127.0.0.1:9000`). Every action is a plain GET URL:

| Button | URL |
|---|---|
| Recall a scene | `GET /api/scene/full` |
| Scene with custom timing | `GET /api/scene/wide?duration=8&easing=easeInOutSine` |
| Smooth-to-Point to coordinates | `GET /api/smooth?cam=cam1&pan=0&tilt=60&zoom=4000&duration=5` |
| Several cameras, synchronized | `POST /api/smooth` with `{"moves":[{"camera":"cam1","pan":0,…},…]}` |
| Stop everything | `GET /api/stop` |

The **Stream Deck / API** tab in the app lists the exact URL for every scene and camera with *Copy* and *Test* buttons. Step-by-step setup for Companion and the Elgato Stream Deck app: **[docs/STREAMDECK.md](docs/STREAMDECK.md)**.

## iPad mode, smooth path, After Black
Click **📱 iPad** (top right) for the page's address (and to let the iPad reach this computer), then open it in Safari on the iPad. **🎛 Control** on that page opens the app's own window (video, joystick, zoom, tracking) on the iPad; the address is the same with `/app/` instead of `/ipad`.

- **Smooth path**: point the camera at the end of the move and tap its button (the end is saved); move the camera to the start; each tap now travels smoothly to the end. Hold to save a new end.
- **After Black**: save each camera's full shot once. During a black, tap **After Black**: full shot now, and when the light comes back the camera frames everybody with some room around them, then the mode switches off. In test mode, **💡 Lights off / on** rehearses it.

Details and tuning: [docs/IPAD.md](docs/IPAD.md).

## Person tracking
The camera can follow a person seen in its video (YOLOX on-device, nothing leaves your computer). Toggle **👤 Track** on a camera tile; first use needs Settings → Tracking → Download (bundled in installers). Details and tuning: [docs/TRACKING.md](docs/TRACKING.md).

## Smooth-to-Point

A normal PTZ "go to" command lets each axis run at its own speed, so pan, tilt and zoom finish one after the other. Smooth-to-Point instead moves the point (pan, tilt, zoom) along one straight line with one eased progress value shared by every axis of every camera, and steers each head along that path several times per second, using position feedback. How it works and how it was measured: **[docs/SMOOTH-TO-POINT.md](docs/SMOOTH-TO-POINT.md)**.

Measured against three simulated heads (`node tools/sync-report.js`):

| method | worst gap between axes during the move | spread of arrival times |
|---|---|---|
| ordinary "go to" commands | 83 % of travel | 2.65 s |
| Smooth-to-Point (4 s) | 8 % | 0.06 s |

## Updates

**Update** (top right) checks the repository in `config.json → update.repo` (default `maringouin10/datavideo`):

- `"channel": "release"` (default) – the latest **GitHub Release**. Falls back to the branch if the repository has no releases yet.
- `"channel": "main"` – the `version` in `package.json` on `update.branch` (default `main`).

When a newer version exists it downloads the source archive, verifies it, installs it next to your settings (your `config.json` is never touched), stops the cameras and restarts the app. If a downloaded version fails to start twice in a row, the app automatically goes back to the installed version. **Update → Go back to installed version** does that manually.

The application code is updated, not the Electron runtime: replacing signed program files needs admin rights and breaks code signatures. If a future version needs a new runtime (`ptzDirector.shellLevel` in `package.json`), the dialog says so and links to the release page for the new installer. Private repository? Put a read-only token in `update.token`.

**Publishing a new version:** bump `version` in `package.json`, commit, then create a GitHub Release with tag `vX.Y.Z` (e.g. `gh release create v1.0.1 --generate-notes`). Optionally attach the installers from `npm run dist:mac` / `dist:win` for new users.

## Development

```bash
npm test
```

runs the test suite (VISCA encoding, transports over real sockets, the motion engine against simulated heads, API, updater with a mock GitHub, config). Useful tools:

| Command | What it does |
|---|---|
| `npm run fake-camera -- --port 52381` | a pretend PTZ camera on the network (`--protocol visca-tcp`, `--verbose`) |
| `npm run probe -- 192.168.1.101` | detect which VISCA-over-IP variant a camera speaks |
| `node tools/sync-report.js` | measure axis synchronisation, naive vs Smooth-to-Point |

```
main.js, bootstrap.js     installed shell: picks bundled or downloaded code (never auto-updated)
src/main/visca/           VISCA commands, Sony VISCA-over-IP framing, UDP/TCP transports
src/main/camera/          Camera (polling, jog with dead-man stop), protocol probe
src/main/motion/          easing curves, trajectory maths, Smooth-to-Point engine
src/main/api/             HTTP + WebSocket server for Stream Deck / Companion (and the iPad page)
src/main/afterblack/      After Black: light detection and group framing
src/web/                  the iPad page (served at /ipad) and app-shim.js (the app's window in a browser, at /app/)
src/main/updater/         GitHub check, download, safe tar.gz extraction
src/main/controller.js    every user action, shared by the UI and the API
src/main/sim/             virtual PTZ camera (simulation mode, tests, fake-camera)
src/renderer/             the UI (plain HTML/CSS/JS, no build step)
```

The app has **no runtime npm dependencies** (only Electron), which is what makes in-place code updates safe.

## Things to check on real cameras

These could not be verified without a PTC-145T on the bench. They are all configurable:

- **VISCA-over-IP port/variant.** A PTC-140's own web API reports VISCA on port **1259** and RTSP streams `live/av0` (main) / `live/av1` (lighter); *Find cameras* reads these automatically. Other models/firmwares may differ: use **Detect**.
- **Position scale.** The defaults assume the common VISCA scale (14.4 units per degree, zoom 0–16384). If the degree read-out looks wrong, adjust `motion.panUnitsPerDegree` / `limits`.
- **Speed curve.** The mapping from VISCA speed index to °/s is modelled (Datavideo specifies 0.1–60 °/s pan, 0.1–30 °/s tilt). Closed-loop tracking corrects for modest errors. If moves lag or overshoot, see the tuning section in [docs/SMOOTH-TO-POINT.md](docs/SMOOTH-TO-POINT.md).
- **DVIP** (Datavideo's own IP protocol) is **not** implemented: its specification is only distributed as a Datavideo PDF that could not be obtained. The camera's VISCA over IP is used instead. A DVIP transport can be added next to `src/main/visca/transport.js` if needed.
