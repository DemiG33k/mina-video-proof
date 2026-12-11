import { execFileSync } from 'node:child_process';
import { Field } from 'o1js';

/**
 * Extracts 1 frame per second, scales to 9x8 grayscale (72 bytes/frame),
 * and computes a 64-bit dHash wrapped in a Mina Field.
 */
export function extractVideoPHashes(videoPath: string, fps = 1): Field[] {
  const rawBuffer = execFileSync(
    'ffmpeg',
    [
      '-v', 'error',
      '-i', videoPath,
      '-vf', `fps=${fps},scale=9:8,format=gray`,
      '-f', 'rawvideo',
      'pipe:1',
    ],
    { maxBuffer: 50 * 1024 * 1024 }
  );

  const hashes: Field[] = [];
  const frameSize = 72; // 9 width * 8 height

  for (let offset = 0; offset + frameSize <= rawBuffer.length; offset += frameSize) {
    let hash = 0n;

    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const leftPixel = rawBuffer[offset + y * 9 + x];
        const rightPixel = rawBuffer[offset + y * 9 + x + 1];

        if (leftPixel > rightPixel) {
          const bitIndex = BigInt(y * 8 + x);
          hash |= 1n << bitIndex;
        }
      }
    }

    hashes.push(Field(hash));
  }

  return hashes;
}

/**
 * Counts how many of the 64 bits differ between two frame hashes.
 * 0-5 bits = compression noise (authentic)
 * > 8 bits = visual edit / tamper
 */
export function hammingDistance(a: Field, b: Field): number {
  let xor = a.toBigInt() ^ b.toBigInt();
  let distance = 0;

  while (xor > 0n) {
    distance += Number(xor & 1n);
    xor >>= 1n;
  }

  return distance;
}
