import { Field, Mina, PublicKey, MerkleTree, fetchAccount } from 'o1js';
import { VideoRegistry, RegistryWitness } from '../../src/VideoRegistry.js';
import { extractBrowserPHashes, buildVideoMerkleTree } from './browserPhash.js';

// Update this address once your Devnet deploy finishes
const ZKAPP_ADDRESS = 'B62qjZwHeLsbXLThPcrwBUKXdjzTYNvzGwWv4P5S2rWAWnyKvwYVpEn';
const DEVNET_RPC = 'https://mina-devnet-graphql.aurowallet.com/graphql';

const connectBtn = document.getElementById('connectBtn') as HTMLButtonElement;
const walletStatus = document.getElementById('walletStatus')!;
const videoInput = document.getElementById('videoInput') as HTMLInputElement;
const hashBtn = document.getElementById('hashBtn') as HTMLButtonElement;
const anchorBtn = document.getElementById('anchorBtn') as HTMLButtonElement;
const logEl = document.getElementById('log')!;

let userAddress: string | null = null;
let computedVideoRoot: Field | null = null;
let frameHashes: Field[] = [];

function log(msg: string) {
  logEl.textContent += `\n${msg}`;
}

connectBtn.onclick = async () => {
  const mina = (window as any).mina;
  if (!mina) {
    alert('Auro Wallet extension not detected in this browser.');
    return;
  }
  const accounts: string[] = await mina.requestAccounts();
  userAddress = accounts[0];
  walletStatus.textContent = `${userAddress.slice(0, 8)}...${userAddress.slice(-6)}`;
};

videoInput.onchange = () => {
  hashBtn.disabled = !videoInput.files?.length;
};

hashBtn.onclick = async () => {
  const file = videoInput.files?.[0];
  if (!file) return;

  hashBtn.disabled = true;
  logEl.textContent = `Hashing "${file.name}" (${(file.size / 1e6).toFixed(2)} MB)...`;

  frameHashes = await extractBrowserPHashes(file, (sec, total) => {
    logEl.textContent = `Extracting frame ${sec}/${total}...`;
  });

  const tree = buildVideoMerkleTree(frameHashes);
  computedVideoRoot = tree.getRoot();

  log(`Extracted ${frameHashes.length} frame dHashes.`);
  log(`Video Merkle Root:\n${computedVideoRoot.toString()}`);
  log(`First 3 frame hashes:\n${frameHashes.slice(0, 3).map((h) => h.toString()).join('\n')}`);

  hashBtn.disabled = false;
  anchorBtn.disabled = false;
};

anchorBtn.onclick = async () => {
  if (!computedVideoRoot || !userAddress) {
    alert('Connect Auro Wallet and hash a video first.');
    return;
  }

  anchorBtn.disabled = true;
  try {
    log('\nConnecting to Mina Devnet...');
    Mina.setActiveInstance(Mina.Network(DEVNET_RPC));

    const zkAppPub = PublicKey.fromBase58(ZKAPP_ADDRESS);
    const acct = await fetchAccount({ publicKey: zkAppPub });
    if (acct.error) {
      throw new Error('zkApp not deployed on Devnet yet — run src/deploy.ts once Minascan finishes syncing.');
    }

    log('Compiling VideoRegistry zkApp in browser WASM (takes ~30-60s)...');
    await VideoRegistry.compile();

    const zkApp = new VideoRegistry(zkAppPub);
    const emptyTree = new MerkleTree(8);
    const witness = new RegistryWitness(emptyTree.getWitness(0n));

    log('Building & proving transaction...');
    const tx = await Mina.transaction(PublicKey.fromBase58(userAddress), async () => {
      await zkApp.registerVideo(computedVideoRoot!, witness);
    });
    await tx.prove();

    log('Requesting signature in Auro Wallet...');
    const { hash } = await (window as any).mina.sendTransaction({
      transaction: tx.toJSON(),
      feePayer: { fee: 0.1 },
    });

    log(`Broadcast! Tx Hash: ${hash}`);
  } catch (err: any) {
    log(`Error: ${err.message || err}`);
  } finally {
    anchorBtn.disabled = false;
  }
};
