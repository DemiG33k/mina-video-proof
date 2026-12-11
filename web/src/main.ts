import {
  extractCanonicalManifestV2,
  buildVideoMerkleTreeV2,
  type VideoManifestV2,
} from './browserPhash.js';

const connectBtn = document.getElementById('connectBtn') as HTMLButtonElement;
const walletStatus = document.getElementById('walletStatus')!;
const videoInput = document.getElementById('videoInput') as HTMLInputElement;
const hashBtn = document.getElementById('hashBtn') as HTMLButtonElement;
const anchorBtn = document.getElementById('anchorBtn') as HTMLButtonElement;
const logEl = document.getElementById('log')!;

let userAddress: string | null = null;
let computedVideoRootStr: string | null = null;
let computedManifestV2: VideoManifestV2 | null = null;
let selectedFileName = 'untitled.mp4';

const log = (msg: string) => { logEl.textContent += `\n${msg}`; };

connectBtn.onclick = async () => {
  try {
    const mina = (window as any).mina;
    if (!mina) return log('Error: window.mina not found.');
    const accounts: string[] = await mina.requestAccounts();
    if (!accounts?.length) return log('Error: No Auro accounts returned.');
    userAddress = accounts[0];
    walletStatus.textContent = `${userAddress.slice(0, 8)}...${userAddress.slice(-6)}`;
    log(`Connected Auro Wallet: ${userAddress}`);
  } catch (err: any) {
    log(`Wallet error: ${err?.message || err}`);
  }
};

videoInput.onchange = () => { hashBtn.disabled = !videoInput.files?.length; };

hashBtn.onclick = async () => {
  const file = videoInput.files?.[0];
  if (!file) return;
  selectedFileName = file.name;
  hashBtn.disabled = true;
  logEl.textContent = `Extracting 10 Hz canonical v2 fingerprints for "${file.name}"...`;

  try {
    const manifestV2 = await extractCanonicalManifestV2(file, (pct, sec, totalSec) => {
      logEl.textContent = `Canonical v2 fingerprinting: ${pct}% (${sec}s / ${totalSec}s @ 10 Hz)...`;
    });
    const tree = buildVideoMerkleTreeV2(manifestV2.checkpoints);
    computedVideoRootStr = tree.getRoot().toString();
    computedManifestV2 = manifestV2;

    log(`Extracted ${manifestV2.checkpoints.length} canonical checkpoints (${(manifestV2.durationMs / 1000).toFixed(2)}s @ 10 Hz).`);
    log(`Poseidon Video Merkle Root:\n${computedVideoRootStr}`);
    log(`Checkpoint 0 globalDCT=${manifestV2.checkpoints[0]?.globalDctHex} quadDCT=${manifestV2.checkpoints[0]?.quadDctHex}`);
    anchorBtn.disabled = false;

    const syncRes = await fetch('/api/sync-manifest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoRoot: computedVideoRootStr, manifestV2, fileName: selectedFileName }),
    });
    const syncText = await syncRes.text();
    const syncData = syncText ? JSON.parse(syncText) : { synced: false };
    if (syncData.synced) log(`Already confirmed on Devnet (slot #${syncData.slotIndex}) — synced v2 manifest!`);
  } catch (err: any) {
    log(`Hashing error: ${err?.message || err}`);
  } finally {
    hashBtn.disabled = false;
  }
};

anchorBtn.onclick = async () => {
  if (!computedVideoRootStr || !userAddress || !computedManifestV2) return log('Connect wallet & hash first.');
  anchorBtn.disabled = true;
  try {
    log('\nSending Poseidon Video Merkle Root + v2 manifest to Pi prover...');
    const res = await fetch('/api/prove-register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoRoot: computedVideoRootStr, sender: userAddress, manifestV2: computedManifestV2, fileName: selectedFileName }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to generate proof on Pi');

    log(`Proof generated for registry slot #${data.slotIndex}! Requesting Auro signature...`);
    const { hash } = await (window as any).mina.sendTransaction({ transaction: data.txJson, feePayer: { fee: 0.1 } });
    log(`Broadcast! Tx Hash: ${hash}\nExplorer: https://minascan.io/devnet/tx/${hash}`);
  } catch (err: any) {
    log(`Error: ${err?.message || err}`);
  } finally {
    anchorBtn.disabled = false;
  }
};
