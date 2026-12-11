import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import {
  Field,
  Mina,
  PrivateKey,
  AccountUpdate,
  MerkleTree,
} from 'o1js';
import {
  VideoRegistry,
  RegistryWitness,
  FrameWitness,
} from './VideoRegistry.js';
import { extractVideoPHashes, hammingDistance } from './phash.js';

const MAX_HAMMING_DISTANCE = 5;

function buildTreeFromHashes(hashes: Field[]): MerkleTree {
  const tree = new MerkleTree(10);
  hashes.forEach((h, idx) => tree.setLeaf(BigInt(idx), h));
  return tree;
}

function verifyPlayback(
  label: string,
  playedHashes: Field[],
  originalHashes: Field[],
  originalTree: MerkleTree,
  onChainVideoRoot: Field
) {
  console.log(`\n   [${label}]`);
  let allAuthentic = playedHashes.length === originalHashes.length;

  for (let i = 0; i < playedHashes.length; i++) {
    const origHash = originalHashes[i];
    const playedHash = playedHashes[i];

    // 1. Prove the reference frame belongs to the on-chain videoRoot
    const witness = new FrameWitness(originalTree.getWitness(BigInt(i)));
    const provenRoot = witness.calculateRoot(origHash);
    const onChainValid = provenRoot.equals(onChainVideoRoot).toBoolean();

    // 2. Check perceptual similarity against the live stream frame
    const dist = hammingDistance(origHash, playedHash);
    const frameMatch = onChainValid && dist <= MAX_HAMMING_DISTANCE;

    if (!frameMatch) allAuthentic = false;
    console.log(
      `   Second ${i}: Hamming distance = ${dist}/64 bits -> ${frameMatch ? 'OK' : 'TAMPERED'}`
    );
  }

  console.log(`   => Final Verdict: ${allAuthentic ? 'AUTHENTIC' : 'MODIFIED / FAKE'}`);
}

async function main() {
  mkdirSync('tmp', { recursive: true });

  console.log('1. Generating test videos with ffmpeg...');
  // Original 5-second moving test pattern (1280x720)
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=5',
    '-c:v', 'libx264', '-crf', '18',
    'tmp/original.mp4',
  ]);

  // Simulated YouTube re-encode (downscaled to 640x360, heavier compression)
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-i', 'tmp/original.mp4',
    '-vf', 'scale=640:360',
    '-c:v', 'libx264', '-crf', '32',
    'tmp/youtube_reencode.mp4',
  ]);

  // Tampered re-upload (white box overlaid between second 2 and 3)
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-i', 'tmp/youtube_reencode.mp4',
    '-vf', "drawbox=enable='between(t,2,3)':x=100:y=60:w=400:h=240:color=white:t=fill",
    '-c:v', 'libx264', '-crf', '28',
    'tmp/tampered.mp4',
  ]);

  console.log('2. Extracting perceptual hashes...');
  const origHashes = extractVideoPHashes('tmp/original.mp4');
  const youtubeHashes = extractVideoPHashes('tmp/youtube_reencode.mp4');
  const tamperedHashes = extractVideoPHashes('tmp/tampered.mp4');

  const origTree = buildTreeFromHashes(origHashes);
  const videoRoot = origTree.getRoot();

  console.log('3. Anchoring original video root on Mina...');
  const Local = await Mina.LocalBlockchain({ proofsEnabled: false });
  Mina.setActiveInstance(Local);
  const deployer = Local.testAccounts[0];
  const creator = Local.testAccounts[1];

  const zkAppKey = PrivateKey.random();
  const zkApp = new VideoRegistry(zkAppKey.toPublicKey());
  const registryTree = new MerkleTree(8);

  const deployTx = await Mina.transaction(deployer, async () => {
    AccountUpdate.fundNewAccount(deployer);
    await zkApp.deploy();
  });
  await deployTx.prove();
  await deployTx.sign([deployer.key, zkAppKey]).send();

  const initTx = await Mina.transaction(deployer, async () => {
    await zkApp.initializeRoot(registryTree.getRoot());
  });
  await initTx.prove();
  await initTx.sign([deployer.key]).send();

  const regTx = await Mina.transaction(creator, async () => {
    await zkApp.registerVideo(videoRoot, new RegistryWitness(registryTree.getWitness(0n)));
  });
  await regTx.prove();
  await regTx.sign([creator.key]).send();

  console.log('4. Running Browser Addon verification simulation...');
  verifyPlayback('YouTube Re-encode (640x360 CRF 32)', youtubeHashes, origHashes, origTree, videoRoot);
  verifyPlayback('Edited Re-upload (Box at Sec 2)', tamperedHashes, origHashes, origTree, videoRoot);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
