# Third-party components

PTZ Director bundles or downloads the following open-source components. Their licence texts are in
[`licenses/`](licenses) and are shipped inside the installers (`Resources/licenses`).

| Component | Used for | Licence |
|---|---|---|
| [YOLOX](https://github.com/Megvii-BaseDetection/YOLOX) (Megvii) – `yolox_nano.onnx` / `yolox_tiny.onnx` | person detection for tracking | Apache-2.0 – [`licenses/YOLOX-LICENSE.txt`](licenses/YOLOX-LICENSE.txt) |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) (Microsoft) | runs the model (WebAssembly) | MIT – [`licenses/onnxruntime-web-LICENSE.txt`](licenses/onnxruntime-web-LICENSE.txt) |
| [ffmpeg](https://ffmpeg.org) via [ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) | live video (RTSP) | GPL-3.0 builds of ffmpeg; their licence file is shipped next to the binary (`Resources/ffmpeg/ffmpeg-LICENSE.txt`) |
| [Electron](https://www.electronjs.org) | application shell | MIT (and Chromium's licences, shown in the app bundle) |

The YOLOX model was chosen on purpose over more popular alternatives whose licence (AGPL-3.0) would
oblige you to publish the source of the whole application when you distribute it.

The detector files are verified against fixed SHA-256 checksums (`src/main/tracking/assets.js`)
before use; a file that does not match is refused.
