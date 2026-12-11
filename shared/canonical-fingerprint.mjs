// Canonical Video & Audio Fingerprinting Engine (v2)
// Identical math used by Creator Studio Prover and Chrome Extension Worker

const DCT_SIZE = 32;
const DCT_LOW = 8; // Top-left 8x8 -> 64 bits (DC excluded -> 63 AC bits + 1 energy bit)
const COS_TABLE = new Float64Array(DCT_LOW * DCT_SIZE);
for (let u = 0; u < DCT_LOW; u++) {
  for (let x = 0; x < DCT_SIZE; x++) {
    COS_TABLE[u * DCT_SIZE + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * DCT_SIZE));
  }
}

const QUAD_SIZE = 16;
const QUAD_LOW = 4; // Top-left 4x4 per quadrant -> 16 bits x 4 quadrants = 64 bits
const QUAD_COS = new Float64Array(QUAD_LOW * QUAD_SIZE);
for (let u = 0; u < QUAD_LOW; u++) {
  for (let x = 0; x < QUAD_SIZE; x++) {
    QUAD_COS[u * QUAD_SIZE + x] = Math.cos(((2 * x + 1) * u * Math.PI) / (2 * QUAD_SIZE));
  }
}

/**
 * 1. Convert RGBA to strict BT.709 Luma
 * 2. Auto-detect and trim black letterbox/pillarbox bars
 * 3. Crop outer 5% safety border to remove ABR edge macroblock drift
 * 4. Stretch [P2, P98] luminance to [0, 255] to neutralize TV (16-235) vs PC (0-255) & shadow gamma drift
 * 5. Area-average downsample to 64x64 canonical grid
 */
export function normalizeFrameTo64x64(rgba, width, height) {
  const fullLuma = new Float32Array(width * height);
  for (let i = 0, p = 0; i < fullLuma.length; i++, p += 4) {
    fullLuma[i] = 0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0742 * rgba[p + 2];
  }

  // Detect pure black letterbox/pillarbox rows & cols (mean luma < 14)
  let top = 0;
  let bottom = height - 1;
  let left = 0;
  let right = width - 1;

  while (top < height * 0.25) {
    let sum = 0;
    for (let x = 0; x < width; x++) sum += fullLuma[top * width + x];
    if (sum / width >= 14) break;
    top++;
  }
  while (bottom > height * 0.75) {
    let sum = 0;
    for (let x = 0; x < width; x++) sum += fullLuma[bottom * width + x];
    if (sum / width >= 14) break;
    bottom--;
  }
  while (left < width * 0.25) {
    let sum = 0;
    for (let y = top; y <= bottom; y++) sum += fullLuma[y * width + left];
    if (sum / (bottom - top + 1) >= 14) break;
    left++;
  }
  while (right > width * 0.75) {
    let sum = 0;
    for (let y = top; y <= bottom; y++) sum += fullLuma[y * width + right];
    if (sum / (bottom - top + 1) >= 14) break;
    right--;
  }

  // Apply 5% safety crop inside active picture
  const activeW = Math.max(16, right - left + 1);
  const activeH = Math.max(16, bottom - top + 1);
  const cropX = left + Math.floor(activeW * 0.05);
  const cropY = top + Math.floor(activeH * 0.05);
  const cropW = Math.max(16, Math.floor(activeW * 0.9));
  const cropH = Math.max(16, Math.floor(activeH * 0.9));

  // Area-average downsample to 64x64
  const out = new Float32Array(64 * 64);
  const hist = new Uint32Array(256);

  for (let dy = 0; dy < 64; dy++) {
    const y0 = cropY + Math.floor((dy * cropH) / 64);
    const y1 = Math.max(y0 + 1, cropY + Math.floor(((dy + 1) * cropH) / 64));
    for (let dx = 0; dx < 64; dx++) {
      const x0 = cropX + Math.floor((dx * cropW) / 64);
      const x1 = Math.max(x0 + 1, cropX + Math.floor(((dx + 1) * cropW) / 64));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y++) {
        const rowOffset = y * width;
        for (let x = x0; x < x1; x++) {
          sum += fullLuma[rowOffset + x];
          count++;
        }
      }
      const val = sum / count;
      out[dy * 64 + dx] = val;
      hist[Math.min(255, Math.max(0, val | 0))]++;
    }
  }

  // Percentile contrast stretch [P2, P98] -> [0, 255]
  const totalPixels = 4096;
  const lowTarget = Math.floor(totalPixels * 0.02);
  const highTarget = Math.floor(totalPixels * 0.98);
  let acc = 0;
  let p2 = 0;
  let p98 = 255;

  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= lowTarget) {
      p2 = i;
      break;
    }
  }
  acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= highTarget) {
      p98 = i;
      break;
    }
  }

  const span = Math.max(16, p98 - p2); // Avoid over-amplifying flat solid-color frames
  for (let i = 0; i < totalPixels; i++) {
    const stretched = ((out[i] - p2) * 255) / span;
    out[i] = Math.min(255, Math.max(0, stretched));
  }

  return out;
}

function downsample64ToN(grid64, n) {
  const out = new Float32Array(n * n);
  const step = 64 / n;
  for (let dy = 0; dy < n; dy++) {
    const y0 = Math.floor(dy * step);
    const y1 = Math.floor((dy + 1) * step);
    for (let dx = 0; dx < n; dx++) {
      const x0 = Math.floor(dx * step);
      const x1 = Math.floor((dx + 1) * step);
      let sum = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          sum += grid64[y * 64 + x];
          cnt++;
        }
      }
      out[dy * n + dx] = sum / cnt;
    }
  }
  return out;
}

function medianOf(arr) {
  const sorted = Float64Array.from(arr).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function bitsToHex(bits) {
  let hex = '';
  for (let i = 0; i < bits.length; i += 4) {
    const nibble = (bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3];
    hex += nibble.toString(16);
  }
  return hex;
}

/**
 * Compute full multi-modal fingerprint for a normalized 64x64 frame:
 * - globalDctHex: 64-bit low-frequency 2D DCT pHash (16 hex chars)
 * - stabilityHex: 64-bit mask where 1 = high-confidence bit away from median (16 hex chars)
 * - quadDctHex:   64-bit 2x2 quadrant DCT hash (16 hex chars) -> catches localized face/sign/watermark edits
 * - tileDhashHex: 72-bit 3x3 spatial tile dHash (18 hex chars)
 * - motionHex:    32-bit temporal delta hash vs previous 64x64 frame (8 hex chars)
 */
export function computeFrameFingerprint(grid64, prevGrid64 = null) {
  // 1. Global 32x32 -> 8x8 2D DCT pHash + Soft-Bit Stability Mask
  const g32 = downsample64ToN(grid64, DCT_SIZE);
  const temp = new Float64Array(DCT_LOW * DCT_SIZE);
  for (let y = 0; y < DCT_SIZE; y++) {
    const rowOff = y * DCT_SIZE;
    for (let u = 0; u < DCT_LOW; u++) {
      let sum = 0;
      const cosOff = u * DCT_SIZE;
      for (let x = 0; x < DCT_SIZE; x++) {
        sum += g32[rowOff + x] * COS_TABLE[cosOff + x];
      }
      temp[u * DCT_SIZE + y] = sum;
    }
  }

  const dctCoeffs = new Float64Array(64);
  for (let v = 0; v < DCT_LOW; v++) {
    const cosOff = v * DCT_SIZE;
    for (let u = 0; u < DCT_LOW; u++) {
      let sum = 0;
      const tOff = u * DCT_SIZE;
      for (let y = 0; y < DCT_SIZE; y++) {
        sum += temp[tOff + y] * COS_TABLE[cosOff + y];
      }
      dctCoeffs[v * DCT_LOW + u] = sum;
    }
  }

  // Exclude DC [0] when computing median & spread
  const acCoeffs = dctCoeffs.slice(1);
  const med = medianOf(acCoeffs);
  let madSum = 0;
  for (let i = 0; i < acCoeffs.length; i++) madSum += Math.abs(acCoeffs[i] - med);
  const mad = madSum / acCoeffs.length;
  const stabilityMargin = mad * 0.15;

  const globalBits = new Uint8Array(64);
  const stabilityBits = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const diff = dctCoeffs[i] - med;
    globalBits[i] = diff > 0 ? 1 : 0;
    stabilityBits[i] = Math.abs(diff) >= stabilityMargin ? 1 : 0;
  }

  // 2. 2x2 Quadrant 4x4 DCT (4 x 16 = 64 bits) for localized edit detection
  const quadBits = new Uint8Array(64);
  let qBitIdx = 0;
  for (let qy = 0; qy < 2; qy++) {
    for (let qx = 0; qx < 2; qx++) {
      const q16 = new Float32Array(QUAD_SIZE * QUAD_SIZE);
      for (let y = 0; y < QUAD_SIZE; y++) {
        for (let x = 0; x < QUAD_SIZE; x++) {
          const sy = qy * 32 + y * 2;
          const sx = qx * 32 + x * 2;
          q16[y * QUAD_SIZE + x] =
            0.25 *
            (grid64[sy * 64 + sx] +
              grid64[sy * 64 + sx + 1] +
              grid64[(sy + 1) * 64 + sx] +
              grid64[(sy + 1) * 64 + sx + 1]);
        }
      }

      const qTemp = new Float64Array(QUAD_LOW * QUAD_SIZE);
      for (let y = 0; y < QUAD_SIZE; y++) {
        for (let u = 0; u < QUAD_LOW; u++) {
          let s = 0;
          for (let x = 0; x < QUAD_SIZE; x++) s += q16[y * QUAD_SIZE + x] * QUAD_COS[u * QUAD_SIZE + x];
          qTemp[u * QUAD_SIZE + y] = s;
        }
      }
      const qCoeffs = new Float64Array(16);
      for (let v = 0; v < QUAD_LOW; v++) {
        for (let u = 0; u < QUAD_LOW; u++) {
          let s = 0;
          for (let y = 0; y < QUAD_SIZE; y++) s += qTemp[u * QUAD_SIZE + y] * QUAD_COS[v * QUAD_SIZE + y];
          qCoeffs[v * QUAD_LOW + u] = s;
        }
      }
      const qMed = medianOf(qCoeffs.slice(1));
      for (let i = 0; i < 16; i++) {
        quadBits[qBitIdx++] = qCoeffs[i] > qMed ? 1 : 0;
      }
    }
  }

  // 3. 3x3 Spatial Tile 8-bit dHash (9 tiles x 8 bits = 72 bits)
  const tileBits = new Uint8Array(72);
  let tIdx = 0;
  for (let ty = 0; ty < 3; ty++) {
    for (let tx = 0; tx < 3; tx++) {
      // Sample 4x3 grid inside each ~21x21 tile
      const xStart = Math.floor((tx * 64) / 3);
      const yStart = Math.floor((ty * 64) / 3);
      for (let row = 0; row < 3; row++) {
        const y = yStart + 3 + row * 6;
        for (let col = 0; col < 3; col++) {
          if (row === 2 && col === 2) continue; // 8 comparisons per tile
          const xL = xStart + 2 + col * 5;
          const xR = xL + 5;
          tileBits[tIdx++] = grid64[y * 64 + xL] > grid64[y * 64 + xR] ? 1 : 0;
        }
      }
    }
  }

  // 4. Temporal Motion Delta Hash (32 bits from 8x4 difference blocks)
  const motionBits = new Uint8Array(32);
  if (prevGrid64) {
    const diffs = new Float64Array(32);
    let idx = 0;
    for (let by = 0; by < 4; by++) {
      for (let bx = 0; bx < 8; bx++) {
        let dSum = 0;
        for (let y = by * 16; y < (by + 1) * 16; y += 2) {
          for (let x = bx * 8; x < (bx + 1) * 8; x += 2) {
            dSum += Math.abs(grid64[y * 64 + x] - prevGrid64[y * 64 + x]);
          }
        }
        diffs[idx++] = dSum;
      }
    }
    const dMed = medianOf(diffs);
    for (let i = 0; i < 32; i++) motionBits[i] = diffs[i] > dMed ? 1 : 0;
  }

  return {
    globalDctHex: bitsToHex(globalBits),
    stabilityHex: bitsToHex(stabilityBits),
    quadDctHex: bitsToHex(quadBits),
    tileDhashHex: bitsToHex(tileBits),
    motionHex: bitsToHex(motionBits)
  };
}
