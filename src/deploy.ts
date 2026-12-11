import { readFileSync } from 'node:fs';
import { Mina, PrivateKey, AccountUpdate, fetchAccount } from 'o1js';
import { VideoRegistry } from './VideoRegistry.js';

const DEVNET_RPC = 'https://mina-devnet-graphql.aurowallet.com/graphql';
const DEVNET_ARCHIVE = 'https://mina-devnet-archive.aurowallet.com/graphql';

async function waitForSynced(url: string): Promise<void> {
  while (true) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60_000);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '{ syncStatus }' }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      const json = await res.json();
      const status = json?.data?.syncStatus;
      console.log(`[${new Date().toLocaleTimeString()}] Node syncStatus: ${status}`);

      if (status === 'SYNCED') return;
    } catch (err: any) {
      console.log(`[${new Date().toLocaleTimeString()}] Node busy/timeout (${err.name}), retrying in 30s...`);
    }
    await new Promise((r) => setTimeout(r, 30_000));
  }
}

async function main() {
  const config = JSON.parse(readFileSync('config.json', 'utf8'));
  const devnet = config.deployAliases.devnet;
  const rpcUrl = devnet.url || DEVNET_RPC;

  const zkAppKeyJson = JSON.parse(readFileSync(devnet.keyPath, 'utf8'));
  const feePayerKeyJson = JSON.parse(readFileSync(devnet.feepayerKeyPath, 'utf8'));

  const zkAppKey = PrivateKey.fromBase58(zkAppKeyJson.privateKey);
  const zkAppAddress = zkAppKey.toPublicKey();
  const feePayerKey = PrivateKey.fromBase58(feePayerKeyJson.privateKey);
  const feePayerAddress = feePayerKey.toPublicKey();

  console.log('RPC Endpoint:', rpcUrl);
  console.log('Fee Payer:   ', feePayerAddress.toBase58());
  console.log('zkApp Addr:  ', zkAppAddress.toBase58());

  console.log('\n0. Waiting for Minascan Devnet node to finish syncing...');
  await waitForSynced(rpcUrl);

  const Network = Mina.Network({
    mina: rpcUrl,
    archive: DEVNET_ARCHIVE,
  });
  Mina.setActiveInstance(Network);

  console.log('\n1. Checking fee-payer balance on-chain...');
  const payerAcct = await fetchAccount({ publicKey: feePayerAddress });
  if (payerAcct.error) {
    throw new Error(
      `Fee-payer account not funded yet. Request Devnet MINA for ${feePayerAddress.toBase58()} at https://faucet.minaprotocol.com`
    );
  }
  console.log('   Balance:', Number(payerAcct.account.balance.toBigInt()) / 1e9, 'MINA');

  console.log('2. Compiling VideoRegistry circuit...');
  await VideoRegistry.compile();

  const zkApp = new VideoRegistry(zkAppAddress);
  const existingZkApp = await fetchAccount({ publicKey: zkAppAddress });

  console.log('3. Building & proving deploy transaction...');
  const tx = await Mina.transaction(
    { sender: feePayerAddress, fee: Number(devnet.fee) * 1e9 },
    async () => {
      if (existingZkApp.error) {
        AccountUpdate.fundNewAccount(feePayerAddress);
      }
      await zkApp.deploy();
    }
  );
  await tx.prove();
  const sentTx = await tx.sign([feePayerKey, zkAppKey]).send();

  console.log('\nDeploy transaction broadcast!');
  console.log('Tx Hash:', sentTx.hash);
  console.log(`Explorer: https://minascan.io/devnet/tx/${sentTx.hash}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\nDeploy failed:', err.message || err);
    process.exit(1);
  });
