# RealWorld Warzone — Mobile WebAR FPS Shooter (TypeScript, Vite, Capacitor, Android APK)

![TypeScript](https://img.shields.io/badge/TypeScript-5%2B-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?style=flat-square&logo=vite&logoColor=white)
![Capacitor](https://img.shields.io/badge/Capacitor-9-119EFF?style=flat-square&logo=capacitor&logoColor=white)
![Android APK](https://img.shields.io/badge/Android-APK-3DDC84?style=flat-square&logo=android&logoColor=white)
![License: All Rights Reserved](https://img.shields.io/badge/License-All%20Rights%20Reserved%20(Non--Commercial)-red.svg?style=flat-square)

An augmented reality multiplayer FPS shooter built with **TypeScript**, **Vite**, **MediaPipe Pose**, **PeerJS**, and **Capacitor** — turn any room or outdoor space into a live-camera arena on Android and mobile web.

---

## Features

- **Live-Camera AR Gameplay:** Uses rear-camera video + device gyroscope aiming (with touch-drag fallback) and `@mediapipe/tasks-vision` `PoseLandmarker` for real-time head/torso hitscan detection.
- **Zero-Delay Hitscan & Occlusion Gating:** Synchronous `TargetTracker` ring buffer with gyro-compensated lock grace and `BarrierGate` occlusion checks.
- **Multi-Weapon Progression & Reload System:** Start with the Tactical Pistol, unlock the Heavy Rifle at 3 kills, and unlock the Tactical SMG at 8 kills (first to 15 kills wins), each with distinct firing cadence, recoil spring physics, and reload behavior.
- **SMG ADS Scope:** Dedicated Aim Down Sights optical scope (`gun-scope.png`) for the SMG with zoomed gyro-scaled aiming precision.
- **Tactical HUD:** Compact circular ammo badge, segmented HP bar, single-charge post-kill full-heal button, and auto-minimizing top-right match/lobby controls.
- **Peer-to-Peer Multiplayer:** Room-code matchmaking over WebRTC (`PeerJS`) with `shotId` deduplication and authoritative `HP_SYNC`.

---

## Download & Play (Android APK)

1. Download the latest `.apk` from [GitHub Releases](https://github.com/atharvsharma17/ar-warzone/releases).
2. On your Android device, open the downloaded APK and allow **Install unknown apps** for your browser or file manager when prompted.
3. Launch **AR Warzone** and grant **Camera** permission to start playing.

---

## Tech Stack

- **Language & Bundler:** TypeScript, Vite
- **AR Tracking & Vision:** `getUserMedia` + `DeviceOrientationEvent`, `@mediapipe/tasks-vision` (`PoseLandmarker`)
- **Multiplayer:** `PeerJS` (WebRTC DataChannels)
- **Audio:** Web Audio API (`SoundEngine` with dynamics compressor limiter)
- **Mobile Packaging:** Capacitor (`@capacitor/core`, `@capacitor/cli`, `@capacitor/android`)

---

## Local Development

```bash
# 1. Install dependencies
npm install

# 2. Start local dev server (HTTPS via vite-plugin-mkcert for camera/gyro on mobile)
npm run dev

# 3. Type-check & build production bundle
npm run build
```

---

## Build Android APK

```bash
# Build web bundle and sync assets into android/
npm run cap:sync

# Open the Android project in Android Studio to build/sign an APK
npx cap open android
```

Or build a debug APK directly with Gradle:

```bash
cd android
./gradlew assembleDebug
```

---

## Screenshots / Demo

<!-- Replace these placeholders with actual gameplay screenshots or GIFs -->
| Startup & Lobby | Live AR Combat | SMG ADS Scope |
| :---: | :---: | :---: |
| `![Startup](docs/screenshots/startup.png)` | `![Combat](docs/screenshots/combat.png)` | `![ADS Scope](docs/screenshots/scope.png)` |

---

## License

All Rights Reserved (Non-Commercial) — see [LICENSE](LICENSE). Viewing and personal play via official Releases only; no copying, modification, redistribution, or commercial use without written permission.
