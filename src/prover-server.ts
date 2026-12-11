import http from 'node:http';
import { readFileSync } from 'node:fs';
import { Field, Mina, PublicKey, MerkleTree, fetchAccount } from 'o1js';
import { VideoRegistry, RegistryWitness } from './VideoRegistry.js';

const PORT = 3002;
const DEVNET_RPC = 'https://mina-devnet-graphql.aurowallet.com/graphql';
const DEVNET_ARCHIVE = 'https://mina-devnet-archive.aurowallet.com/graphql';

const config = JSON.parse(readFileSync('config.json', 'utf8'));
const zkAppKeyJson = JSON.parse(readFileSync(config.deployAliases.devnet.keyPath, 'utf8'));
const ZKAPP_ADDRESS = zkAppKeyJson.publicKey;

const Network = Mina.Network({
  mina: DEVNET_RPC,
  archive: DEVNET_ARCHIVE,
});
Mina.setActiveInstance(Network);

console.log('Compiling VideoRegistry circuit on Pi (one-time startup)...');
await VideoRegistry.compile();
console.log('Circuit compiled and ready for zkApp:', ZKAPP_ADDRESS);

async function buildAndProveRegisterTx(videoRootStr: string, senderStr: string) {
  const zkAppPub = PublicKey.fromBase58(ZKAPP_ADDRESS);
  const senderPub = PublicKey.fromBase58(senderStr);

  const [zkAcct, senderAcct] = await Promise.all([
    fetchAccount({ publicKey: zkAppPub }),
    fetchAccount({ publicKey: senderPub }),
  ]);

  if (zkAcct.error) {
    throw new Error('zkApp account not found on Devnet yet.');
  }
  if (senderAcct.error) {
    throw new Error('Connected Auro wallet has no Devnet balance — fund it at faucet.minaprotocol.com.');
  }

  const zkApp = new VideoRegistry(zkAppPub);
  const onChainRoot = zkApp.registryRoot.get();
  const currentCount = zkApp.videoCount.get();

  if (onChainRoot.equals(Field(0)).toBoolean()) {
    throw new Error('zkApp registryRoot is still 0 — run `node build/src/init-devnet.js` first.');
  }

  // Reconstruct the MerkleTree(8) from on-chain events so sequential registrations use the right slot
  const tree = new MerkleTree(8);
  const nextIndex = currentCount.toBigInt();

  if (nextIndex > 0n) {
    const events = await zkApp.fetchEvents();
    for (const ev of events) {
      if (ev.type === 'video-registered') {
        const data = ev.event.data as any;
        tree.setLeaf(BigInt(data.index.toString()), Field(data.videoRoot.toString()));
      }
    }
  }

  if (!tree.getRoot().equals(onChainRoot).toBoolean()) {
    throw new Error('Local registry tree root mismatch with on-chain state.');
  }

  const witness = new RegistryWitness(tree.getWitness(nextIndex));

  const tx = await Mina.transaction(senderPub, async () => {
    await zkApp.registerVideo(Field(videoRootStr), witness);
  });
  await tx.prove();

  return {
    txJson: tx.toJSON(),
    slotIndex: nextIndex.toString(),
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/api/prove-register') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      try {
        const { videoRoot, sender } = JSON.parse(body);
        console.log(`Proving videoRoot ${videoRoot.slice(0, 16)}... for ${sender.slice(0, 10)}...`);
        const result = await buildAndProveRegisterTx(videoRoot, sender);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err: any) {
        console.error('Prove error:', err.message || err);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message || String(err) }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Pi Prover listening on http://127.0.0.1:${PORT}`);
});
