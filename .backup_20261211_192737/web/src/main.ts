import type { FrameFingerprint } from './browserPhash.js';

const connectBtn = document.getElementById('connectBtn') as HTMLButtonElement;
const walletStatus = document.getElementById('walletStatus')!;
const videoInput = document.getElementById('videoInput') as HTMLInputElement;
const hashBtn = document.getElementById('hashBtn') as HTMLButtonElement;
const anchorBtn = document.getElementById('anchorBtn') as HTMLButtonElement;
const logEl = document.getElementById('log')!;

let userAddress: string | null = null;
let computedVideoRootStr: string | null = null;
let computedFrameHashes: FrameFingerprint[] = [];
let selectedFileName = 'untitled.mp4';

function log(msg: string) {
  logEl.textContent += `\n${msg}`;
}

async function getAuroProvider(): Promise<any> {
  if ((window as any).mina) return (window as any).mina;
  await new Promise((r) => setTimeout(r, 500));
  return (window as any).mina;
}

connectBtn.onclick = async () => {
  try {
    const mina = await getAuroProvider();
    if (!mina) {
      log('Error: window.mina not found. Ensure Auro Wallet is unlocked and site access is enabled.');
      return;
    }

    const accounts: string[] = await mina.requestAccounts();
    if (!accounts?.length) {
      log('Error: Auro returned an empty account list.');
      return;
    }

    userAddress = accounts[0];
    walletStatus.textContent = `${userAddress.slice(0, 8)}...${userAddress.slice(-6)}`;
    log(`Connected Auro Wallet: ${userAddress}`);
  } catch (err: any) {
    log(`Wallet connection failed: ${err?.message || JSON.stringify(err)}`);
  }
};

videoInput.onchange = () => {
  hashBtn.disabled = !videoInput.files?.length;
};

hashBtn.onclick = async () => {
  const file = videoInput.files?.[0];
  if (!file) return;

  selectedFileName = file.name;
  hashBtn.disabled = true;
  logEl.textContent = `Hashing "${file.name}" (${(file.size / 1e6).toFixed(2)} MB) with 3x3 spatial tiles...`;

  try {
    const { extractBrowserPHashes, buildVideoMerkleTree } = await import('./browserPhash.js');

    const frameHashes = await extractBrowserPHashes(file, (sec, total) => {
      logEl.textContent = `Extracting 3x3 spatial fingerprint ${sec}/${total}...`;
    });

    const tree = buildVideoMerkleTree(frameHashes);
    computedVideoRootStr = tree.getRoot().toString();
    computedFrameHashes = frameHashes;

    log(`Extracted ${frameHashes.length} tiled frame fingerprints (10 hashes/sec).`);
    log(`Poseidon Video Merkle Root:\n${computedVideoRootStr}`);
    log(`Frame 0 full dHash: ${frameHashes[0]?.full}`);

    anchorBtn.disabled = false;
    const syncRes = await fetch('/api/sync-manifest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoRoot: computedVideoRootStr,
        frameHashes: computedFrameHashes,
        fileName: selectedFileName,
      }),
    });
    const syncData = await syncRes.json();
    if (syncData.synced) {
      log(`Already confirmed on Devnet (slot #${syncData.slotIndex}) — synced frame hashes to Pi manifest!`);
    }
  } catch (err: any) {
    log(`Hashing error: ${err?.message || err}`);
  } finally {
    hashBtn.disabled = false;
  }
};

anchorBtn.onclick = async () => {
  if (!computedVideoRootStr || !userAddress) {
    log('Connect Auro Wallet and hash a video first.');
    return;
  }

  anchorBtn.disabled = true;
  try {
    log('\nSending 32-byte Poseidon Video Merkle Root to Pi prover (raw video stays local)...');
    const res = await fetch('/api/prove-register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoRoot: computedVideoRootStr,
        sender: userAddress,
        frameHashes: computedFrameHashes,
        fileName: selectedFileName,
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Failed to generate proof on Pi');
    }

    log(`Proof generated for registry slot #${data.slotIndex}! Requesting Auro signature...`);
    const { hash } = await (window as any).mina.sendTransaction({
      transaction: data.txJson,
      feePayer: { fee: 0.1 },
    });

    log(`Broadcast! Tx Hash: ${hash}`);
    log(`Explorer: https://minascan.io/devnet/tx/${hash}`);
  } catch (err: any) {
    log(`Error: ${err?.message || err}`);
  } finally {
    anchorBtn.disabled = false;
  }
};
