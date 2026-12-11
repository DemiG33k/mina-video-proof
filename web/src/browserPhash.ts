import { Field, MerkleTree, Poseidon } from 'o1js';
import {
  type CanonicalCheckpoint,
  type VideoManifestV2,
  normalizeFrameTo64x64,
  computeFrameFingerprint,
} from './canonicalFingerprint.js';

export type { CanonicalCheckpoint, VideoManifestV2 };

export async function extractCanonicalManifestV2(
  file: File,
  onProgress?: (pct: number, sec: number, totalSec: number) => void
): Promise<VideoManifestV2> {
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

  const durationSec = video.duration;
  const durationMs = Math.round(durationSec * 1000);
  const totalWholeSec = Math.ceil(durationSec);

  if (durationMs < 1000) {
    URL.revokeObjectURL(url);
    throw new Error('Video duration must be at least 1 second.');
  }
  if (totalWholeSec > 256) {
    URL.revokeObjectURL(url);
    throw new Error(`Video is ${totalWholeSec}s long; maximum supported length is 256s.`);
  }

  const sampleW = 160;
  const sampleH = 90;
  const canvas = document.createElement('canvas');
  canvas.width = sampleW;
  canvas.height = sampleH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

  const checkpoints: CanonicalCheckpoint[] = [];
  let prevGrid64: Float32Array | null = null;
  const stepMs = 100;
  const totalSteps = Math.floor((durationMs - 50) / stepMs);

  try {
    for (let step = 0; step <= totalSteps; step++) {
      const targetMs = step * stepMs;
      const targetSec = targetMs / 1000;

      if (onProgress && step % 5 === 0) {
        const pct = Math.min(100, Math.round((step / Math.max(1, totalSteps)) * 100));
        onProgress(pct, Math.floor(targetSec), Math.floor(durationSec));
      }

      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          video.removeEventListener('seeked', done);
          resolve();
        };
        video.addEventListener('seeked', done);
        video.currentTime = Math.min(durationSec - 0.01, targetSec + 0.01);
        setTimeout(done, 400);
      });

      ctx.drawImage(video, 0, 0, sampleW, sampleH);
      const imgData = ctx.getImageData(0, 0, sampleW, sampleH);
      const grid64 = normalizeFrameTo64x64(imgData.data, sampleW, sampleH);
      const cp = computeFrameFingerprint(grid64, prevGrid64, targetMs);
      prevGrid64 = grid64;
      checkpoints.push(cp);
    }
  } finally {
    URL.revokeObjectURL(url);
  }

  const anyVid = video as any;
  const hasAudio =
    Boolean(anyVid.mozHasAudio) ||
    Boolean(anyVid.webkitAudioDecodedByteCount > 0) ||
    Boolean(anyVid.audioTracks?.length > 0);

  return { version: 2, sampleRateHz: 10, durationMs, hasAudio, checkpoints };
}

export function hashCheckpointField(cp: CanonicalCheckpoint): Field {
  return Poseidon.hash([
    Field(cp.timestampMs),
    Field(BigInt('0x' + cp.globalDctHex)),
    Field(BigInt('0x' + cp.stabilityHex)),
    Field(BigInt('0x' + cp.quadDctHex)),
    Field(BigInt('0x' + cp.tileDhashHex)),
    Field(BigInt('0x' + cp.motionHex)),
  ]);
}

export function buildVideoMerkleTreeV2(checkpoints: CanonicalCheckpoint[]): MerkleTree {
  const tree = new MerkleTree(8);
  const buckets = new Map<number, Field[]>();

  for (const cp of checkpoints) {
    const secIdx = Math.min(255, Math.floor(cp.timestampMs / 1000));
    if (!buckets.has(secIdx)) buckets.set(secIdx, []);
    buckets.get(secIdx)!.push(hashCheckpointField(cp));
  }

  for (const [secIdx, fields] of buckets.entries()) {
    tree.setLeaf(BigInt(secIdx), Poseidon.hash(fields));
  }

  return tree;
}
