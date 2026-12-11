import { readFileSync } from 'node:fs';
import { Mina, PrivateKey, MerkleTree, fetchAccount } from 'o1js';
import { VideoRegistry } from './VideoRegistry.js';

const DEVNET_RPC = 'https://mina-devnet-graphql.aurowallet.com/graphql';
const DEVNET_ARCHIVE = 'https://mina-devnet-archive.aurowallet.com/graphql';

async function main() {
  const config = JSON.parse(readFileSync('config.json', 'utf8'));
  const devnet = config.deployAliases.devnet;

  const zkAppKeyJson = JSON.parse(readFileSync(devnet.keyPath, 'utf8'));
  const feePayerKeyJson = JSON.parse(readFileSync(devnet.feepayerKeyPath, 'utf8'));

  const zkAppAddress = PrivateKey.fromBase58(zkAppKeyJson.privateKey).toPublicKey();
  const feePayerKey = PrivateKey.fromBase58(feePayerKeyJson.privateKey);
  const feePayerAddress = feePayerKey.toPublicKey();

  const Network = Mina.Network({
    mina: DEVNET_RPC,
    archive: DEVNET_ARCHIVE,
  });
  Mina.setActiveInstance(Network);

  console.log('1. Waiting for zkApp account to appear on Devnet...');
  while (true) {
    const { error } = await fetchAccount({ publicKey: zkAppAddress });
    if (!error) break;
    console.log('   Not confirmed yet — checking again in 15s...');
    await new Promise((r) => setTimeout(r, 15_000));
  }

  await fetchAccount({ publicKey: feePayerAddress });

  console.log('2. Compiling VideoRegistry circuit...');
  await VideoRegistry.compile();

  const zkApp = new VideoRegistry(zkAppAddress);
  const emptyRegistryRoot = new MerkleTree(8).getRoot();

  console.log('3. Sending initializeRoot transaction...');
  const tx = await Mina.transaction(
    { sender: feePayerAddress, fee: Number(devnet.fee) * 1e9 },
    async () => {
      await zkApp.initializeRoot(emptyRegistryRoot);
    }
  );
  await tx.prove();
  const sentTx = await tx.sign([feePayerKey]).send();

  console.log('\nInitialized! Tx Hash:', sentTx.hash);
  console.log('Live Devnet zkApp Address:', zkAppAddress.toBase58());
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
