import { Field, MerkleTree, Poseidon } from 'o1js';

export interface FrameFingerprint {
  full: string;
  tiles: string[]; // 9 tiles in row-major 3x3 order
}

function computeDHashFromImageData(data: Uint8ClampedArray): string {
  const gray = new Uint8Array(72);
  for (let i = 0; i < 72; i++) {
    gray[i] = Math.round(0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2]);
  }
  let hash = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      if (gray[y * 9 + x] > gray[y * 9 + x + 1]) {
        hash |= 1n << BigInt(y * 8 + x);
      }
    }
  }
  return hash.toString();
}

function computeTwoStepRegionDHash(
  source: CanvasImageSource,
  sx: number,
  sy: number,
  sw: number,
  sh: number
): string {
  const midCanvas = document.createElement('canvas');
  midCanvas.width = 36;
  midCanvas.height = 32;
  const midCtx = midCanvas.getContext('2d')!;
  midCtx.imageSmoothingEnabled = true;
  midCtx.imageSmoothingQuality = 'high';
  midCtx.drawImage(source, sx, sy, sw, sh, 0, 0, 36, 32);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = 9;
  outCanvas.height = 8;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true })!;
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = 'high';
  outCtx.drawImage(midCanvas, 0, 0, 36, 32, 0, 0, 9, 8);

  return computeDHashFromImageData(outCtx.getImageData(0, 0, 9, 8).data);
}

export function extractTiledFingerprintFromVideo(video: HTMLVideoElement): FrameFingerprint {
  const vw = video.videoWidth;
  const vh = video.videoHeight;

  const full = computeTwoStepRegionDHash(video, 0, 0, vw, vh);
  const tiles: string[] = [];
  const tileW = vw / 3;
  const tileH = vh / 3;

  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      tiles.push(
        computeTwoStepRegionDHash(video, col * tileW, row * tileH, tileW, tileH)
      );
    }
  }

  return { full, tiles };
}

export async function extractBrowserPHashes(
  file: File,
  onProgress?: (sec: number, total: number) => void
): Promise<FrameFingerprint[]> {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.src = url;
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';

  await new Promise<void>((resolve, reject) => {
    video.onloadedmetadata = () => resolve();
    video.onerror = () => reject(new Error('Failed to load video metadata in browser.'));
  });

  const totalSec = Math.floor(video.duration);
  if (totalSec <= 0) {
    URL.revokeObjectURL(url);
    throw new Error('Video duration must be at least 1 second.');
  }
  if (totalSec > 256) {
    URL.revokeObjectURL(url);
    throw new Error(`Video is ${totalSec}s long; maximum supported length is 256s.`);
  }

  const frames: FrameFingerprint[] = [];

  try {
    for (let sec = 0; sec < totalSec; sec++) {
      if (onProgress) onProgress(sec + 1, totalSec);

      await new Promise<void>((resolve) => {
        const onSeeked = () => {
          video.removeEventListener('seeked', onSeeked);
          resolve();
        };
        video.addEventListener('seeked', onSeeked);
        video.currentTime = sec + 0.1;
      });

      frames.push(extractTiledFingerprintFromVideo(video));
    }
  } finally {
    URL.revokeObjectURL(url);
  }

  return frames;
}

export function buildVideoMerkleTree(frames: FrameFingerprint[]): MerkleTree {
  const tree = new MerkleTree(8);
  frames.forEach((frame, idx) => {
    const leaf = Poseidon.hash([
      Field(frame.full),
      ...frame.tiles.map((t) => Field(t)),
    ]);
    tree.setLeaf(BigInt(idx), leaf);
  });
  return tree;
}
