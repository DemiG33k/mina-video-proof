import { Field, MerkleTree } from 'o1js';

export async function extractBrowserPHashes(
  videoFile: File,
  onProgress?: (sec: number, total: number) => void
): Promise<Field[]> {
  const url = URL.createObjectURL(videoFile);
  const video = document.createElement('video');
  video.src = url;
  video.muted = true;
  video.playsInline = true;

  await new Promise<void>((resolve, reject) => {
    video.onloadedmetadata = () => resolve();
    video.onerror = () => reject(new Error('Failed to load video file'));
  });

  const canvas = document.createElement('canvas');
  canvas.width = 9;
  canvas.height = 8;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

  const duration = Math.floor(video.duration);
  const hashes: Field[] = [];

  for (let sec = 0; sec < duration; sec++) {
    video.currentTime = sec + 0.1;
    await new Promise<void>((resolve) => {
      video.onseeked = () => resolve();
    });

    ctx.drawImage(video, 0, 0, 9, 8);
    const { data } = ctx.getImageData(0, 0, 9, 8);

    // Convert 9x8 RGBA pixels to 72 grayscale luminance bytes
    const gray = new Uint8Array(72);
    for (let i = 0; i < 72; i++) {
      const r = data[i * 4];
      const g = data[i * 4 + 1];
      const b = data[i * 4 + 2];
      gray[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }

    // Compute 64-bit dHash matching src/phash.ts
    let hash = 0n;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        if (gray[y * 9 + x] > gray[y * 9 + x + 1]) {
          hash |= 1n << BigInt(y * 8 + x);
        }
      }
    }

    hashes.push(Field(hash));
    onProgress?.(sec + 1, duration);
  }

  URL.revokeObjectURL(url);
  return hashes;
}

export function buildVideoMerkleTree(hashes: Field[]): MerkleTree {
  const tree = new MerkleTree(10);
  hashes.forEach((h, idx) => tree.setLeaf(BigInt(idx), h));
  return tree;
}
