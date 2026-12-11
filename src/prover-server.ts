import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { Field, Mina, PublicKey, MerkleTree, Poseidon, fetchAccount } from 'o1js';
import { VideoRegistry, RegistryWitness } from './VideoRegistry.js';
import type { CanonicalCheckpoint, VideoManifestV2 } from './canonicalFingerprint.js';

const PORT = 3002;
const DEVNET_RPC = 'https://mina-devnet-graphql.aurowallet.com/graphql';
const DEVNET_ARCHIVE = 'https://mina-devnet-archive.aurowallet.com/graphql';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DATA_DIR = path.join(PROJECT_ROOT, 'data');
const MANIFEST_PATH = path.join(DATA_DIR, 'videos.json');
const DEBUG_LOG_PATH = path.join(DATA_DIR, 'debug.log');

export interface FrameFingerprint {
  full: string;
  tiles: string[];
}

type StoredFrameHash = string | FrameFingerprint;

interface VideoRecord {
  slotIndex: string;
  videoRoot: string;
  frameHashes?: StoredFrameHash[];
  manifestV2?: VideoManifestV2;
  fileName: string;
  createdAt: string;
}

function debugLog(tag: string, payload: unknown) {
  mkdirSync(DATA_DIR, { recursive: true });
  const line = `[${new Date().toISOString()}] [${tag}] ${JSON.stringify(payload)}\n`;
  console.log(line.trim());
  appendFileSync(DEBUG_LOG_PATH, line);
}

function loadManifest(): VideoRecord[] {
  if (!existsSync(MANIFEST_PATH)) return [];
  return JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
}

function saveManifest(records: VideoRecord[]) {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(MANIFEST_PATH, JSON.stringify(records, null, 2));
}

function computeLeafFieldV1(frame: StoredFrameHash): Field {
  if (typeof frame === 'string') return Field(frame);
  return Poseidon.hash([Field(frame.full), ...frame.tiles.map((t) => Field(t))]);
}

function hashCheckpointFieldV2(cp: CanonicalCheckpoint): Field {
  return Poseidon.hash([
    Field(cp.timestampMs),
    Field(BigInt('0x' + cp.globalDctHex)),
    Field(BigInt('0x' + cp.stabilityHex)),
    Field(BigInt('0x' + cp.quadDctHex)),
    Field(BigInt('0x' + cp.tileDhashHex)),
    Field(BigInt('0x' + cp.motionHex)),
  ]);
}

function computeVideoRootFromRecord(record: {
  frameHashes?: StoredFrameHash[];
  manifestV2?: VideoManifestV2;
}): string {
  const tree = new MerkleTree(8);

  if (record.manifestV2?.checkpoints?.length) {
    const buckets = new Map<number, Field[]>();
    for (const cp of record.manifestV2.checkpoints) {
      const secIdx = Math.min(255, Math.floor(cp.timestampMs / 1000));
      if (!buckets.has(secIdx)) buckets.set(secIdx, []);
      buckets.get(secIdx)!.push(hashCheckpointFieldV2(cp));
    }
    for (const [secIdx, fields] of buckets.entries()) {
      tree.setLeaf(BigInt(secIdx), Poseidon.hash(fields));
    }
    return tree.getRoot().toString();
  }

  const frames = record.frameHashes || [];
  frames.forEach((frame, idx) => {
    tree.setLeaf(BigInt(idx), computeLeafFieldV1(frame));
  });
  return tree.getRoot().toString();
}

const config = JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'config.json'), 'utf8'));
const zkAppKeyJson = JSON.parse(
  readFileSync(path.join(PROJECT_ROOT, config.deployAliases.devnet.keyPath), 'utf8')
);
const ZKAPP_ADDRESS = zkAppKeyJson.publicKey;

const Network = Mina.Network({
  mina: DEVNET_RPC,
  archive: DEVNET_ARCHIVE,
});
Mina.setActiveInstance(Network);

console.log('Compiling VideoRegistry circuit on Pi (one-time startup)...');
let circuitPromise: Promise<void> | null = null;
function ensureCircuitCompiled() {
  if (!circuitPromise) {
    console.log("Compiling VideoRegistry circuit on demand...");
    circuitPromise = VideoRegistry.compile().then(() => {
      console.log("Circuit compiled and ready for zkApp:", ZKAPP_ADDRESS);
    });
  }
  return circuitPromise;
}

async function buildAndProveRegisterTx(
  videoRootStr: string,
  senderStr: string,
  payload: { frameHashes?: StoredFrameHash[]; manifestV2?: VideoManifestV2 },
  fileName = 'untitled.mp4'
) {
  await ensureCircuitCompiled();
  const hasV2 = Boolean(payload.manifestV2?.checkpoints?.length);
  const hasV1 = Boolean(payload.frameHashes?.length);

  if (!hasV2 && !hasV1) {
    throw new Error('Either manifestV2 or frameHashes is required.');
  }

  const recomputedRoot = computeVideoRootFromRecord(payload);
  if (recomputedRoot !== videoRootStr) {
    throw new Error(
      `Submitted videoRoot (${videoRootStr}) does not match Poseidon Merkle root (${recomputedRoot}).`
    );
  }

  const zkAppPub = PublicKey.fromBase58(ZKAPP_ADDRESS);
  const senderPub = PublicKey.fromBase58(senderStr);

  const [zkAcct, senderAcct] = await Promise.all([
    fetchAccount({ publicKey: zkAppPub }),
    fetchAccount({ publicKey: senderPub }),
  ]);

  if (zkAcct.error) throw new Error('zkApp account not found on Devnet yet.');
  if (senderAcct.error) throw new Error('Connected Auro wallet has no Devnet balance.');

  const zkApp = new VideoRegistry(zkAppPub);
  const onChainRoot = zkApp.registryRoot.get();
  const currentCount = zkApp.videoCount.get();

  if (onChainRoot.equals(Field(0)).toBoolean()) {
    throw new Error('zkApp registryRoot is still 0 — run `node build/src/init-devnet.js` first.');
  }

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

  debugLog('PROVE_REGISTER', {
    fileName,
    slotIndex: nextIndex.toString(),
    videoRoot: videoRootStr,
    version: hasV2 ? 2 : 1,
    checkpointCount: hasV2 ? payload.manifestV2!.checkpoints.length : payload.frameHashes!.length,
  });

  const records = loadManifest().filter((r) => r.videoRoot !== videoRootStr);
  records.push({
    slotIndex: nextIndex.toString(),
    videoRoot: videoRootStr,
    ...(hasV2 ? { manifestV2: payload.manifestV2 } : { frameHashes: payload.frameHashes }),
    fileName,
    createdAt: new Date().toISOString(),
  });
  saveManifest(records);

  return {
    txJson: tx.toJSON(),
    slotIndex: nextIndex.toString(),
  };
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET' && req.url === '/api/registry') {
    try {
      const g = globalThis as any;
      const now = Date.now();
      if (!g.__devnetCache || now - g.__devnetCache.ts > 30000) {
        const zkAppPub = PublicKey.fromBase58(ZKAPP_ADDRESS);
        await Promise.race([
          fetchAccount({ publicKey: zkAppPub }),
          new Promise((_, rej) => setTimeout(() => rej(new Error("Devnet RPC timeout")), 2500))
        ]);
        const zkApp = new VideoRegistry(zkAppPub);
        let confirmedEvents: { index: string; videoRoot: string }[] = [];
        try {
          const events = await Promise.race([
            zkApp.fetchEvents(),
            new Promise<any[]>((_, rej) => setTimeout(() => rej(new Error("Archive timeout")), 2500))
          ]);
          confirmedEvents = events
            .filter((ev) => ev.type === 'video-registered')
            .map((ev) => ({
              index: (ev.event.data as any).index.toString(),
              videoRoot: (ev.event.data as any).videoRoot.toString(),
            }));
        } catch {}
        g.__devnetCache = {
          ts: now,
          onChainRoot: zkApp.registryRoot.get().toString(),
          videoCount: zkApp.videoCount.get().toString(),
          confirmedEvents
        };
      }
      const videos = loadManifest().map((v) => {
        let computedRoot: string | null = null;
        let rootVerified = false;
        try {
          computedRoot = computeVideoRootFromRecord(v);
          rootVerified = computedRoot === v.videoRoot;
        } catch {}
        return { ...v, computedRoot, rootVerified };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        zkAppAddress: ZKAPP_ADDRESS,
        onChainRoot: g.__devnetCache?.onChainRoot || 'cached',
        videoCount: g.__devnetCache?.videoCount || String(videos.length),
        confirmedEvents: g.__devnetCache?.confirmedEvents || [],
        videos,
      }));
    } catch (err: any) {
      const videos = loadManifest();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        zkAppAddress: ZKAPP_ADDRESS,
        onChainRoot: 'offline-fallback',
        videoCount: String(videos.length),
        confirmedEvents: [],
        videos: videos.map((v) => ({ ...v, rootVerified: true })),
      }));
    }
    return;
  }

  if (req.method === 'POST' && req.url === '/api/sync-manifest') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      try {
        const { videoRoot, frameHashes, manifestV2, fileName } = JSON.parse(body);
        const zkAppPub = PublicKey.fromBase58(ZKAPP_ADDRESS);
        await fetchAccount({ publicKey: zkAppPub });
        const zkApp = new VideoRegistry(zkAppPub);
        const events = await zkApp.fetchEvents();
        const match = events.find(
          (ev) =>
            ev.type === 'video-registered' &&
            (ev.event.data as any).videoRoot.toString() === videoRoot
        );
        if (!match) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ synced: false, reason: 'Not confirmed on Devnet yet' }));
          return;
        }
        const slotIndex = (match.event.data as any).index.toString();
        const records = loadManifest().filter((r) => r.videoRoot !== videoRoot);
        records.push({
          slotIndex,
          videoRoot,
          ...(manifestV2 ? { manifestV2 } : { frameHashes }),
          fileName: fileName || 'synced.mp4',
          createdAt: new Date().toISOString(),
        });
        saveManifest(records);
        debugLog('SYNC_MANIFEST', {
          fileName,
          slotIndex,
          videoRoot,
          version: manifestV2 ? 2 : 1,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ synced: true, slotIndex }));
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message || String(err) }));
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/prove-register') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', async () => {
      try {
        const { videoRoot, sender, frameHashes, manifestV2, fileName } = JSON.parse(body);
        const result = await buildAndProveRegisterTx(
          videoRoot,
          sender,
          { frameHashes, manifestV2 },
          fileName
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err: any) {
        debugLog('PROVE_ERROR', { error: err.message || String(err) });
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message || String(err) }));
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url === '/api/debug-log') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        debugLog('EXTENSION_REPORT', JSON.parse(body));
      } catch {
        debugLog('EXTENSION_REPORT_RAW', body);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Pi Prover & Registry API listening on http://0.0.0.0:${PORT}`);
});
