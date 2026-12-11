# Mina Video Provenance & Authenticity Verifier (`v2.0.0-alpha`)

> **⚠️ EXPERIMENTAL TESTING PROTOTYPE — NOT FINAL / NOT FOR PRODUCTION USE**
> This repository is an early-stage research and testing prototype running on **Mina Devnet**. Cryptographic schemas, perceptual distance thresholds, API endpoints, extension heuristics, and smart contract layouts are actively under evaluation and subject to breaking changes before any production release.

An end-to-end, privacy-preserving video provenance and real-time authenticity verification system powered by **Mina Protocol (`o1js`)**. Creators fingerprint raw video files **100% locally in the browser** without uploading media to any server, anchoring only a 32-byte **Poseidon Merkle root** on Mina Devnet. Viewers verify live streams in real time via a **Manifest V3 Chrome Extension** that extracts identical canonical frame fingerprints during playback and matches them against anchored checkpoints.

---

## System Architecture

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│ 1. CREATOR STUDIO (Browser — Zero Raw Video Upload)                         │
│    Local .mp4 ──► 10 Hz Luma/Crop/Stretch (64x64) ──► 5-Field Checkpoints   │
│                                                            │                │
│    Auro Wallet ◄── zk-SNARK Tx ◄── Pi Prover ◄── Poseidon Merkle Root (32B) │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ Anchored On-Chain (Mina Devnet)
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ 2. MINA DEVNET zkApp (VideoRegistry)                                        │
│    Contract: B62qjZwHeLsbXLThPcrwBUKXdjzTYNvzGwWv4P5S2rWAWnyKvwYVpEn        │
│    Stores 256-slot MerkleTree(8) of registered videoRoots + events          │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ Registry & Manifest Sync
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ 3. CHROME EXTENSION VERIFIER (YouTube Watch & Shorts)                       │
│    <video> requestVideoFrameCallback (10 Hz) ──► OffscreenCanvas (160x90)   │
│    Canonical v2 Fingerprint ──► ±300ms Window + 20-Frame Hysteresis         │
│    Closed Shadow DOM Badge: VERIFIED | TAMPERED | UNPROVED | SUSPENDED      │
└─────────────────────────────────────────────────────────────────────────────┘
```

### Core Components

1. **Mina `o1js` Smart Contract (`src/VideoRegistry.ts`)**
   - Manages an on-chain 256-slot binary Poseidon Merkle tree (`MerkleTree(8)`) storing registered `videoRoot` commitments (`Field`), alongside `registryRoot` and `videoCount` on-chain state variables.
   - `registerVideo(videoRoot, witness)` verifies a Merkle witness proving the target slot (`videoCount`) is currently empty (`Field(0)`), computes the updated `registryRoot`, increments `videoCount`, and emits a `video-registered` event (`{ index, videoRoot }`).
2. **Prover & Registry API (`src/prover-server.ts`, default `port 3002`)**
   - Lightweight Node.js HTTP server designed to run on a local host or Raspberry Pi 4.
   - **Lazy Circuit Compilation**: Defers heavy `VideoRegistry.compile()` WASM compilation until a creator actually requests proof generation (`POST /api/prove-register`), keeping `GET /api/registry` responsive in `< 5 ms` from startup.
   - **Caching & Offline Resilience**: Caches Poseidon root verification results per `videoRoot` and Devnet RPC/archive event queries (`30s` TTL) with graceful fallback to local `data/videos.json` if Devnet RPC nodes lag.
   - **Telemetry Ingestion**: Accepts live verification telemetry heartbeats (`POST /api/debug-log`) and writes structured diagnostic entries to `data/debug.log`.
3. **Creator Studio (`web/`, Vite + TypeScript, default `port 5174`)**
   - Runs client-side video decoding and canonical `v2` perceptual hashing directly in the browser so raw video bytes never leave the creator's device.
   - Builds the depth-8 Poseidon Merkle tree locally, requests a zk-SNARK transaction payload from `/api/prove-register`, and prompts **Auro Wallet** to sign and broadcast to Mina Devnet.
   - Supports re-syncing `v2` manifests (`POST /api/sync-manifest`) if a video root is already confirmed on-chain.
4. **Chrome Extension Verifier (`extension/`, Manifest V3, `v2.0.0`)**
   - **Strict CSP Compliance**: Executes canonical math inline without `blob:` Web Workers or `eval()`, avoiding YouTube Content Security Policy blocks.
   - **Tamper-Resistant UI**: Renders a floating status pill inside a `closed` Shadow DOM (`#mina-provenance-host`) so webpage scripts cannot inspect or spoof badge states.
   - **Persistent Registry Cache**: Caches the Pi registry response in `chrome.storage.local` to survive service worker restarts and transient LAN hiccups.

---

## Canonical `v2` Perceptual Fingerprinting & Merkle Commitment

Social media platforms re-encode uploaded videos across varying resolutions (e.g., `1080p` $\rightarrow$ `720p`/`480p`), codecs (`AV1`, `VP9`, `H.264`), and chroma subsampling levels. To remain invariant to benign transcoding while catching trimmed edits, watermarks, overlays, or localized swaps, both the Creator Studio and Chrome Extension execute the exact same deterministic pipeline:

### 1. Frame Normalization (`normalizeFrameTo64x64`)
1. **BT.709 Luma Extraction**: Samples the video frame at `160x90` and converts RGBA pixels to linear luminance:
   $$Y = 0.2126R + 0.7152G + 0.0742B$$
2. **Letterbox & Pillarbox Auto-Trim**: Scans inward up to 25% from top, bottom, left, and right edges, stripping dark borders where row/column mean luminance is `< 14`.
3. **5% Safety Margin Crop**: Crops 5% inward on all four sides of the active frame bounding box to eliminate player edge artifacts and sub-pixel scaling halos.
4. **Area-Average Downsampling & `[P2, P98]` Contrast Stretch**: Box-filters the cropped active region into a canonical `64x64` luma grid and linearly stretches pixel intensities between the 2nd percentile (`P2`) and 98th percentile (`P98`).
5. **Blank / Fade Gate**: Frames with dynamic contrast span $P_{98} - P_2 < 18$ (solid black transitions, fade-outs, or blank buffers) are skipped so low-entropy frames do not cause false positives.

### 2. Multi-Modal Checkpoint Vector (`10 Hz` / `100 ms` Sampling)

Every 100 ms along the media timeline, `computeFrameFingerprint()` generates a compact 5-field checkpoint:

| Field | Width | Extraction Method & Purpose |
| :--- | :--- | :--- |
| **`globalDctHex`** | 64 bits | Downsamples `64x64` $\rightarrow$ `32x32`, computes the `8x8` low-frequency 2D DCT-II coefficients, and thresholds against the AC median. Captures global scene structure across resolution and bitrate changes. |
| **`stabilityHex`** | 64 bits | Median Absolute Deviation (MAD) margin mask (`|coeff - median| >= 0.15 * MAD`). Borderline DCT coefficients near zero are weighted at `0.25` instead of `1.0` during comparison, eliminating compression bit-flip jitter. |
| **`quadDctHex`** | 64 bits | Splits the `64x64` frame into four `32x32` quadrants (`2x2`), downsamples each to `16x16`, and extracts a `4x4` DCT hash (16 bits per quadrant). Detects localized tampering (corner logos, text overlays, face/object swaps) even when global scene distance remains low. |
| **`tileDhashHex`** | 72 bits | Divides the `64x64` frame into a `3x3` spatial grid and computes 8 horizontal luminance gradient comparisons per tile (`9 × 8 = 72` bits). Captures mid-frequency geometric shifts. |
| **`motionHex`** | 32 bits | Computes frame-to-frame absolute luma deltas across a `4x8` block grid (`32` blocks) thresholded at the median block delta (reset on seeks or frame gaps `> 350 ms`). |

### 3. Poseidon Merkle Tree Construction (`MerkleTree(8)`)

1. Each 100 ms checkpoint is compressed into a single BN254 `Field` element:
   ```ts
   Poseidon.hash([
     Field(timestampMs),
     Field(BigInt('0x' + globalDctHex)),
     Field(BigInt('0x' + stabilityHex)),
     Field(BigInt('0x' + quadDctHex)),
     Field(BigInt('0x' + tileDhashHex)),
     Field(BigInt('0x' + motionHex)),
   ])
   ```
2. Checkpoints are grouped into **256 one-second buckets** (`secIdx = Math.floor(timestampMs / 1000)` for `0..255`).
3. Each bucket's checkpoint fields are hashed together via `Poseidon.hash(bucketFields)` and inserted as leaf `secIdx` of a depth-8 `MerkleTree(8)`, producing the 32-byte `videoRoot` anchored on Mina Devnet.

---

## Real-Time Verification Engine & State Machine

During playback on YouTube (`/watch?v=...` and `/shorts/...`), `extension/content.js` and `extension/background.js` execute the following verification loop:

1. **Frame Capture (`requestVideoFrameCallback`)**: Samples decoded frames at ~10 Hz into a `160x90` `OffscreenCanvas` (`< 0.5 ms` per frame) without blocking the UI thread.
2. **Playback & Overlay Guardrails**:
   - **Ads & Player Notices**: Suspends verification (`PAUSED / PLAYER NOTICE`) when `.ad-showing` / `.ad-interrupting` is active or when YouTube renders player error overlays (`yt-player-error-message-renderer`, `#error-screen`, `.ytp-error`) such as concurrent-stream limit notices.
   - **Adaptive Bitrate (ABR) Floor**: Flags `LOW RES / BUFFERING` (`DEGRADED_STREAM`) if decoded video dimensions drop below `480x270`.
   - **SPA Navigation & Seek Resets**: Listens to `yt-navigate-finish`, URL video ID changes, and `<video>` `seeked` events to immediately flush the rolling window and reset `lockedVideoRoot`.
3. **Monotonic `±300 ms` Sliding Window Alignment**:
   - Searches candidate checkpoints within `[mediaTimeMs - 300, mediaTimeMs + 300]`, advancing monotonically from `lastMatchedIdx - 1` once locked onto a `videoRoot`.
   - Computes composite perceptual distance per candidate checkpoint:
     $$\text{composite} = 0.45 \cdot d_{\text{global,weighted}} + 0.35 \cdot d_{\text{quad,max}} + 0.20 \cdot d_{\text{tile}}$$
4. **5-Frame Minimum Sample Gate & 20-Frame Rolling Hysteresis**:
   - Requires at least **5 active frames** before transitioning out of `CHECKING (SYNCING)` so transient keyframes during video transitions do not trigger premature verdicts.
   - Evaluates a rolling 20-frame ring buffer (`isPass`: `composite <= 0.16 && maxQuadDist <= 0.28 && tileDist <= 0.30`; `isFail`: `composite > 0.24 || maxQuadDist > 0.38 || tileDist > 0.42`):
     - **`AUTHENTIC (MINA VERIFIED)`**: `passRatio >= 0.75` across the rolling window and stream duration matches the proved manifest within `±1.5s`.
     - **`TAMPERED / ALTERED`**: `failRatio >= 0.50` across the rolling window, or stream duration differs from a matched/trimmed derivative within `±30%` of the proved duration.
     - **`NO MINA PROOF FOUND` (`UNPROVED`)**: Active playback of an unrelated video whose duration does not match any proved manifest.

---

## Repository Structure

```text
mina-video-proof/
├── src/
│   ├── VideoRegistry.ts          # Mina o1js zkApp smart contract (256-slot MerkleTree(8))
│   ├── canonicalFingerprint.ts   # Shared v2 64x64 normalization & 5-field DCT/dHash engine
│   ├── prover-server.ts          # Node.js HTTP API (/api/registry, /api/prove-register, /api/sync-manifest, /api/debug-log)
│   └── deploy.ts                 # Mina Devnet zkApp deployment script
├── web/
│   ├── index.html                # Creator Studio web interface
│   └── src/
│       ├── main.ts               # Auro Wallet connection & Devnet transaction submission
│       ├── browserPhash.ts       # 10 Hz browser video sampler & Poseidon MerkleTree(8) builder
│       └── canonicalFingerprint.ts
├── extension/
│   ├── manifest.json             # Chrome Manifest V3 manifest (v2.0.0)
│   ├── content.js                # CSP-safe frame sampler, overlay guardrails & closed Shadow DOM badge
│   ├── background.js             # Sliding-window matcher, 20-frame hysteresis & Pi telemetry streamer
│   ├── popup.html / popup.js     # Extension popup UI, Pi API URL config & JSON debug report copier
├── data/
│   ├── videos.json               # Local manifest store of proved v1/v2 checkpoint trees
│   └── debug.log                 # Live extension telemetry log stream (ignored by git)
├── package.json
└── tsconfig.json
```

---

## Quick Start (Local Testing Setup)

### 1. Build & Start the Pi Prover / Registry Server (`port 3002`)
```bash
npm install
npm run build
mkdir -p data
node build/src/prover-server.js
```
The API listens on `http://0.0.0.0:3002` and immediately serves `GET /api/registry` while deferring zkApp circuit compilation until a proof request arrives.

### 2. Start Creator Studio (`port 5174`)
```bash
cd web
npm install
npx vite --host 0.0.0.0 --port 5174
```
1. Open `http://<PI_IP>:5174` in Chrome with **Auro Wallet** installed and switched to **Mina Devnet**.
2. Click **Connect Auro Wallet**, select a local `.mp4` file (`1s–256s`), and click **Generate Video Merkle Root**.
3. Once 10 Hz canonical extraction finishes, click **Compile & Submit via Auro** to anchor the 32-byte Poseidon root on Devnet and store the `v2` checkpoint manifest on the Pi.

### 3. Install & Test the Chrome Extension
1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` directory.
3. Click the extension toolbar icon, confirm the Pi API URL (`http://<PI_IP>:3002`), and open a proved YouTube video.

---

## Current Limitations & Known Constraints (Testing Prototype)

- **Experimental Devnet Prototype Only**: Currently deployed on **Mina Devnet** (`B62qjZwHeLsbXLThPcrwBUKXdjzTYNvzGwWv4P5S2rWAWnyKvwYVpEn`). Thresholds, data formats, and smart contract state layouts are under active testing and are **not** final or suitable for production verification.
- **Off-Chain Manifest Trust Assumption**: While the 32-byte `videoRoot` is anchored on Mina Devnet, the full `checkpoints[]` array is currently served by the Pi registry API (`/api/registry`) rather than verified inside the extension via client-side Merkle inclusion proofs (`MerkleWitness8`) against the on-chain `registryRoot`.
- **256-Second Maximum Video Length**: The depth-8 second-bucket Merkle tree (`MerkleTree(8)`) supports videos up to **256 seconds (4 minutes 16 seconds)**. Longer videos require increasing tree depth (e.g., `MerkleTree(12)` for ~68 minutes) or hierarchical chunked roots.
- **Visual-Only Fingerprinting (No Audio Track Hashing)**: `hasAudio` is recorded as metadata, but acoustic/spectral hashes are not yet included in the Poseidon checkpoint commitment—meaning audio dubbing or soundtrack replacement without visual edits is not detected.
- **Detection Sensitivity vs. Compression Tolerance**: Perceptual thresholds (`composite <= 0.16`, `maxQuadDist <= 0.28`) are calibrated to avoid false positives on YouTube VP9/AV1 transcodes; very small localized overlays (`< 10%` of a quadrant) or subtle color grading may fall below the tamper trigger threshold.
- **Geometric & Playback Speed Sensitivity**: Heavy aspect-ratio cropping (e.g., `16:9` landscape cropped to `9:16` vertical Shorts), horizontal mirroring, rotation, or non-`1.0x` playback speeds alter spatial block alignment and will fail verification.
- **Unauthenticated Local HTTP API**: `prover-server.ts` runs over unencrypted HTTP using a flat JSON file (`data/videos.json`) with no authentication, signature checks on `/api/sync-manifest`, or rate limiting—intended strictly for single-user LAN testing.
- **YouTube-Specific DOM Integration**: `extension/content.js` relies on YouTube-specific selectors (`video.html5-main-video`, `yt-navigate-finish`, `yt-player-error-message-renderer`) and does not yet support generic HTML5 video players on other platforms.