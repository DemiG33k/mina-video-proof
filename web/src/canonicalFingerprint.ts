export interface CanonicalCheckpoint {
  timestampMs: number;
  globalDctHex: string;
  stabilityHex: string;
  quadDctHex: string;
  tileDhashHex: string;
  motionHex: string;
}

export interface VideoManifestV2 {
  version: 2;
  sampleRateHz: 10;
  durationMs: number;
  hasAudio: boolean;
  checkpoints: CanonicalCheckpoint[];
}

const DCT_SIZE = 32, DCT_LOW = 8;
const COS_TABLE = new Float64Array(DCT_LOW * DCT_SIZE);
for (let u = 0; u < DCT_LOW; u++)
  for (let x = 0; x < DCT_SIZE; x++)
    COS_TABLE[u * DCT_SIZE + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * DCT_SIZE));

const QUAD_SIZE = 16, QUAD_LOW = 4;
const QUAD_COS = new Float64Array(QUAD_LOW * QUAD_SIZE);
for (let u = 0; u < QUAD_LOW; u++)
  for (let x = 0; x < QUAD_SIZE; x++)
    QUAD_COS[u * QUAD_SIZE + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * QUAD_SIZE));

export function normalizeFrameTo64x64(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): Float32Array {
  const fullLuma = new Float32Array(width * height);
  for (let i = 0, p = 0; i < fullLuma.length; i++, p += 4)
    fullLuma[i] = 0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0742 * rgba[p + 2];

  let top = 0, bottom = height - 1, left = 0, right = width - 1;
  while (top < height * 0.25) {
    let s = 0; for (let x = 0; x < width; x++) s += fullLuma[top * width + x];
    if (s / width >= 14) break; top++;
  }
  while (bottom > height * 0.75) {
    let s = 0; for (let x = 0; x < width; x++) s += fullLuma[bottom * width + x];
    if (s / width >= 14) break; bottom--;
  }
  while (left < width * 0.25) {
    let s = 0; for (let y = top; y <= bottom; y++) s += fullLuma[y * width + left];
    if (s / (bottom - top + 1) >= 14) break; left++;
  }
  while (right > width * 0.75) {
    let s = 0; for (let y = top; y <= bottom; y++) s += fullLuma[y * width + right];
    if (s / (bottom - top + 1) >= 14) break; right--;
  }

  const activeW = Math.max(16, right - left + 1), activeH = Math.max(16, bottom - top + 1);
  const cropX = left + Math.floor(activeW * 0.05), cropY = top + Math.floor(activeH * 0.05);
  const cropW = Math.max(16, Math.floor(activeW * 0.9)), cropH = Math.max(16, Math.floor(activeH * 0.9));
  const out = new Float32Array(4096), hist = new Uint32Array(256);

  for (let dy = 0; dy < 64; dy++) {
    const y0 = cropY + Math.floor((dy * cropH) / 64);
    const y1 = Math.max(y0 + 1, cropY + Math.floor(((dy + 1) * cropH) / 64));
    for (let dx = 0; dx < 64; dx++) {
      const x0 = cropX + Math.floor((dx * cropW) / 64);
      const x1 = Math.max(x0 + 1, cropX + Math.floor(((dx + 1) * cropW) / 64));
      let sum = 0, count = 0;
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) { sum += fullLuma[y * width + x]; count++; }
      const val = sum / count;
      out[dy * 64 + dx] = val;
      hist[Math.min(255, Math.max(0, val | 0))]++;
    }
  }

  let acc = 0, p2 = 0, p98 = 255;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= 81) { p2 = i; break; } }
  acc = 0;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= 4014) { p98 = i; break; } }
  const span = Math.max(16, p98 - p2);
  for (let i = 0; i < 4096; i++) out[i] = Math.min(255, Math.max(0, ((out[i] - p2) * 255) / span));
  return out;
}

function downsample64ToN(grid64: Float32Array, n: number): Float32Array {
  const out = new Float32Array(n * n), step = 64 / n;
  for (let dy = 0; dy < n; dy++) {
    const y0 = Math.floor(dy * step), y1 = Math.floor((dy + 1) * step);
    for (let dx = 0; dx < n; dx++) {
      const x0 = Math.floor(dx * step), x1 = Math.floor((dx + 1) * step);
      let sum = 0, cnt = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { sum += grid64[y * 64 + x]; cnt++; }
      out[dy * n + dx] = sum / cnt;
    }
  }
  return out;
}

function medianOf(arr: ArrayLike<number>): number {
  const s = Float64Array.from(arr).sort(), m = s.length >> 1;
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}

function bitsToHex(bits: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bits.length; i += 4)
    hex += ((bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3]).toString(16);
  return hex;
}

export function computeFrameFingerprint(grid64: Float32Array, prevGrid64: Float32Array | null, timestampMs: number): CanonicalCheckpoint {
  const g32 = downsample64ToN(grid64, DCT_SIZE), temp = new Float64Array(DCT_LOW * DCT_SIZE);
  for (let y = 0; y < DCT_SIZE; y++)
    for (let u = 0; u < DCT_LOW; u++) {
      let sum = 0;
      for (let x = 0; x < DCT_SIZE; x++) sum += g32[y * DCT_SIZE + x] * COS_TABLE[u * DCT_SIZE + x];
      temp[u * DCT_SIZE + y] = sum;
    }

  const dctCoeffs = new Float64Array(64);
  for (let v = 0; v < DCT_LOW; v++)
    for (let u = 0; u < DCT_LOW; u++) {
      let sum = 0;
      for (let y = 0; y < DCT_SIZE; y++) sum += temp[u * DCT_SIZE + y] * COS_TABLE[v * DCT_SIZE + y];
      dctCoeffs[v * DCT_LOW + u] = sum;
    }

  const ac = dctCoeffs.slice(1), med = medianOf(ac);
  let madSum = 0;
  for (let i = 0; i < ac.length; i++) madSum += Math.abs(ac[i] - med);
  const margin = (madSum / ac.length) * 0.15;

  const globalBits = new Uint8Array(64), stabilityBits = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const diff = dctCoeffs[i] - med;
    globalBits[i] = diff > 0 ? 1 : 0;
    stabilityBits[i] = Math.abs(diff) >= margin ? 1 : 0;
  }

  const quadBits = new Uint8Array(64);
  let qBitIdx = 0;
  for (let qy = 0; qy < 2; qy++) {
    for (let qx = 0; qx < 2; qx++) {
      const q16 = new Float32Array(QUAD_SIZE * QUAD_SIZE);
      for (let y = 0; y < QUAD_SIZE; y++)
        for (let x = 0; x < QUAD_SIZE; x++) {
          const sy = qy * 32 + y * 2, sx = qx * 32 + x * 2;
          q16[y * QUAD_SIZE + x] = 0.25 * (grid64[sy * 64 + sx] + grid64[sy * 64 + sx + 1] + grid64[(sy + 1) * 64 + sx] + grid64[(sy + 1) * 64 + sx + 1]);
        }
      const qTemp = new Float64Array(QUAD_LOW * QUAD_SIZE);
      for (let y = 0; y < QUAD_SIZE; y++)
        for (let u = 0; u < QUAD_LOW; u++) {
          let s = 0;
          for (let x = 0; x < QUAD_SIZE; x++) s += q16[y * QUAD_SIZE + x] * QUAD_COS[u * QUAD_SIZE + x];
          qTemp[u * QUAD_SIZE + y] = s;
        }
      const qCoeffs = new Float64Array(16);
      for (let v = 0; v < QUAD_LOW; v++)
        for (let u = 0; u < QUAD_LOW; u++) {
          let s = 0;
          for (let y = 0; y < QUAD_SIZE; y++) s += qTemp[u * QUAD_SIZE + y] * QUAD_COS[v * QUAD_SIZE + y];
          qCoeffs[v * QUAD_LOW + u] = s;
        }
      const qMed = medianOf(qCoeffs.slice(1));
      for (let i = 0; i < 16; i++) quadBits[qBitIdx++] = qCoeffs[i] > qMed ? 1 : 0;
    }
  }

  const tileBits = new Uint8Array(72);
  let tIdx = 0;
  for (let ty = 0; ty < 3; ty++)
    for (let tx = 0; tx < 3; tx++) {
      const xStart = Math.floor((tx * 64) / 3), yStart = Math.floor((ty * 64) / 3);
      for (let row = 0; row < 3; row++) {
        const y = yStart + 3 + row * 6;
        for (let col = 0; col < 3; col++) {
          if (row === 2 && col === 2) continue;
          const xL = xStart + 2 + col * 5;
          tileBits[tIdx++] = grid64[y * 64 + xL] > grid64[y * 64 + xL + 5] ? 1 : 0;
        }
      }
    }

  const motionBits = new Uint8Array(32);
  if (prevGrid64) {
    const diffs = new Float64Array(32);
    let idx = 0;
    for (let by = 0; by < 4; by++)
      for (let bx = 0; bx < 8; bx++) {
        let dSum = 0;
        for (let y = by * 16; y < (by + 1) * 16; y += 2)
          for (let x = bx * 8; x < (bx + 1) * 8; x += 2)
            dSum += Math.abs(grid64[y * 64 + x] - prevGrid64[y * 64 + x]);
        diffs[idx++] = dSum;
      }
    const dMed = medianOf(diffs);
    for (let i = 0; i < 32; i++) motionBits[i] = diffs[i] > dMed ? 1 : 0;
  }

  return {
    timestampMs,
    globalDctHex: bitsToHex(globalBits),
    stabilityHex: bitsToHex(stabilityBits),
    quadDctHex: bitsToHex(quadBits),
    tileDhashHex: bitsToHex(tileBits),
    motionHex: bitsToHex(motionBits)
  };
}
