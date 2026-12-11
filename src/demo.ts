import {
  Field,
  Mina,
  PrivateKey,
  AccountUpdate,
  MerkleTree,
  Poseidon,
} from 'o1js';
import {
  VideoRegistry,
  RegistryWitness,
  FrameWitness,
} from './VideoRegistry.js';

// Simulates converting frame pixel data into a perceptual hash Field
// (In Phase 2, we replace this with a 64-bit dHash from real video frames)
function computeFramePHash(frameData: string): Field {
  const bytes = Buffer.from(frameData, 'utf8');
  const fields = Array.from(bytes).map((b) => Field(b));
  return Poseidon.hash(fields);
}

// Builds a Merkle tree of all sampled frame hashes for a single video
function buildVideoTree(frames: string[]): MerkleTree {
  const tree = new MerkleTree(10);
  frames.forEach((frame, idx) => {
    tree.setLeaf(BigInt(idx), computeFramePHash(frame));
  });
  return tree;
}

async function main() {
  console.log('1. Starting local Mina blockchain...');
  const Local = await Mina.LocalBlockchain({ proofsEnabled: false });
  Mina.setActiveInstance(Local);

  const deployer = Local.testAccounts[0];
  const creator = Local.testAccounts[1];

  const zkAppKey = PrivateKey.random();
  const zkAppAddress = zkAppKey.toPublicKey();
  const zkApp = new VideoRegistry(zkAppAddress);

  // Off-chain mirror of the on-chain Video Registry Merkle Tree
  const registryTree = new MerkleTree(8);

  console.log('2. Deploying VideoRegistry contract...');
  const deployTx = await Mina.transaction(deployer, async () => {
    AccountUpdate.fundNewAccount(deployer);
    await zkApp.deploy();
  });
  await deployTx.prove();
  await deployTx.sign([deployer.key, zkAppKey]).send();

  // Initialize the empty Merkle root now that the account exists on-chain
  const initTx = await Mina.transaction(deployer, async () => {
    await zkApp.initializeRoot(registryTree.getRoot());
  });
  await initTx.prove();
  await initTx.sign([deployer.key]).send();

  // --- CREATOR FLOW ---
  console.log('\n3. Creator fingerprinting original video...');
  const originalFrames = [
    'frame_000_intro_scene',
    'frame_001_talking_head',
    'frame_002_screen_demo',
    'frame_003_outro_logo',
  ];
  const originalVideoTree = buildVideoTree(originalFrames);
  const videoRoot = originalVideoTree.getRoot();
  console.log('   Original Video Merkle Root:', videoRoot.toString());

  console.log('4. Anchoring video fingerprint on Mina...');
  const regWitness = new RegistryWitness(registryTree.getWitness(0n));
  const registerTx = await Mina.transaction(creator, async () => {
    await zkApp.registerVideo(videoRoot, regWitness);
  });
  await registerTx.prove();
  await registerTx.sign([creator.key]).send();

  registryTree.setLeaf(0n, videoRoot);
  console.log('   On-chain Registry Root:', zkApp.registryRoot.get().toString());

  // --- BROWSER ADDON VERIFICATION FLOW ---
  console.log('\n5. Browser Addon verifying playback...');

  // Case A: Viewer watches the genuine video
  const playedOriginalFrames = [
    'frame_000_intro_scene',
    'frame_001_talking_head',
    'frame_002_screen_demo',
    'frame_003_outro_logo',
  ];
  const playedOriginalRoot = buildVideoTree(playedOriginalFrames).getRoot();
  const isGenuine = playedOriginalRoot.equals(videoRoot).toBoolean();
  console.log(`   [Test A - Unedited Upload] Authentic: ${isGenuine}`);

  // Case B: Someone edits frame 2 and re-uploads the video
  const tamperedFrames = [
    'frame_000_intro_scene',
    'frame_001_talking_head',
    'frame_002_EDITED_DEEPFAKE',
    'frame_003_outro_logo',
  ];
  const tamperedTree = buildVideoTree(tamperedFrames);
  const isTamperedGenuine = tamperedTree.getRoot().equals(videoRoot).toBoolean();
  console.log(`   [Test B - Re-uploaded Edit] Authentic: ${isTamperedGenuine}`);

  // Pinpoint which exact frame was altered using Merkle witnesses
  if (!isTamperedGenuine) {
    for (let i = 0; i < tamperedFrames.length; i++) {
      const frameHash = computeFramePHash(tamperedFrames[i]);
      const witness = new FrameWitness(originalVideoTree.getWitness(BigInt(i)));
      const derivedRoot = witness.calculateRoot(frameHash);
      if (!derivedRoot.equals(videoRoot).toBoolean()) {
        console.log(`   -> Tamper detected at frame index ${i}!`);
      }
    }
  }
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(err);
  process.exit(1);
});
