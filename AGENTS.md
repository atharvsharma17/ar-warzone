# Project Rules: RealWorld Warzone (Android 10+ WebAR Shooter)

- **Stack:** Babylon.js (ES6 modular imports from @babylonjs/core), TypeScript, Vite.
- **Target Device:** Android 10+ Chrome (including 3–4GB RAM budget phones).
- **Graphics:** Use PBR materials with a lightweight GlowLayer and particle effects; avoid heavy real-time shadows. Auto-call `engine.setHardwareScalingLevel(1.5)` on low-RAM devices.
- **Tracking:** Support Dual-Mode tracking — WebXR AR with Depth Sensing when supported, with automatic fallback to `getUserMedia` rear camera + device gyroscope on non-ARCore phones.
- **Performance:** Zero per-frame object creation in the render loop. Pool laser beams and impact sparks. Run MediaPipe person detection ONLY on tap (never every frame).
- **Code Style:** Keep systems modular inside `src/` (e.g., `tracking.ts`, `weapon.ts`, `multiplayer.ts`, `humanDetector.ts`).
