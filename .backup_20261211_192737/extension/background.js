const ZKAPP_ADDRESS = 'B62qjZwHeLsbXLThPcrwBUKXdjzTYNvzGwWv4P5S2rWAWnyKvwYVpEn';
const DEVNET_RPC = 'https://mina-devnet-graphql.aurowallet.com/graphql';
const MAX_HAMMING_DISTANCE = 10;
const MAX_TILE_HAMMING_DISTANCE = 12;
const TIME_WINDOW_SECONDS = 1;
const MAX_DURATION_DIFF_SECONDS = 2.0;

const TILE_NAMES = [
  'top-left',
  'top-center',
  'top-right',
  'mid-left',
  'center',
  'mid-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
];

function hammingDistance(aStr, bStr) {
  let xor = BigInt(aStr) ^ BigInt(bStr);
  let dist = 0;
  while (xor > 0n) {
    dist += Number(xor & 1n);
    xor >>= 1n;
  }
  return dist;
}

async function fetchLiveDevnetState() {
  const res = await fetch(DEVNET_RPC, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: `{ account(publicKey: "${ZKAPP_ADDRESS}") { zkappState } }`,
    }),
  });
  const json = await res.json();
  const state = json?.data?.account?.zkappState;
  if (!state || state.length < 2) {
    throw new Error('Could not read VideoRegistry state from Mina Devnet.');
  }
  return {
    registryRoot: state[0],
    videoCount: state[1],
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'VERIFY_HASH') {
    (async () => {
      try {
        const { piApiUrl } = await chrome.storage.local.get({
          piApiUrl: 'http://192.168.0.65:3002',
        });

        const [devnetState, registryRes] = await Promise.all([
          fetchLiveDevnetState(),
          fetch(`${piApiUrl}/api/registry`),
        ]);

        if (!registryRes.ok) {
          throw new Error(`Pi API returned HTTP ${registryRes.status}`);
        }
        const registry = await registryRes.json();

        const rootMatchesDevnet = devnetState.registryRoot === registry.onChainRoot;
        const videoComparisons = [];
        let bestMatch = null;
        let durationMismatchDetail = null;

        for (const video of registry.videos || []) {
          const expectedDuration = video.frameHashes.length;
          const durationDiff =
            typeof msg.duration === 'number' && msg.duration > 0
              ? Math.abs(msg.duration - expectedDuration)
              : 0;
          const durationMatches = durationDiff <= MAX_DURATION_DIFF_SECONDS;

          const perFrame = video.frameHashes.map((entry, secIdx) => {
            const isTiled = typeof entry === 'object' && entry !== null && Array.isArray(entry.tiles);

            if (!isTiled) {
              return {
                sec: secIdx,
                dist: hammingDistance(msg.dHash, entry),
                tileDists: null,
                maxTileDist: null,
                worstTileName: null,
              };
            }

            const liveFull = msg.frameSample?.full ?? msg.dHash;
            const fullDist = hammingDistance(liveFull, entry.full);
            const tileDists =
              Array.isArray(msg.frameSample?.tiles) && msg.frameSample.tiles.length === entry.tiles.length
                ? entry.tiles.map((tHash, idx) => hammingDistance(msg.frameSample.tiles[idx], tHash))
                : null;

            let maxTileDist = null;
            let worstTileName = null;
            if (tileDists) {
              tileDists.forEach((d, idx) => {
                if (maxTileDist === null || d > maxTileDist) {
                  maxTileDist = d;
                  worstTileName = TILE_NAMES[idx] || `tile-${idx}`;
                }
              });
            }

            return {
              sec: secIdx,
              dist: fullDist,
              tileDists,
              maxTileDist,
              worstTileName,
            };
          });

          const targetSec = Math.min(
            Math.max(0, Math.floor(msg.currentTime || 0)),
            Math.max(0, perFrame.length - 1)
          );
          const sameSecEntry = perFrame[targetSec] || null;

          const windowFrames = perFrame.filter(
            (f) => Math.abs(f.sec - targetSec) <= TIME_WINDOW_SECONDS
          );
          const closestInVideo = (windowFrames.length ? windowFrames : perFrame).reduce(
            (best, cur) => {
              if (!best) return cur;
              const bestScore = best.dist + (best.maxTileDist ?? 0);
              const curScore = cur.dist + (cur.maxTileDist ?? 0);
              return curScore < bestScore ? cur : best;
            },
            null
          );

          const confirmedByEvent = (registry.confirmedEvents || []).some(
            (ev) => ev.videoRoot === video.videoRoot
          );
          const confirmedByCount =
            Number(devnetState.videoCount) > Number(video.slotIndex);
          const confirmedOnChain = confirmedByEvent || confirmedByCount;
          const manifestRootVerified = video.rootVerified !== false;

          videoComparisons.push({
            fileName: video.fileName,
            slotIndex: video.slotIndex,
            videoRoot: video.videoRoot,
            confirmedOnChain,
            manifestRootVerified,
            expectedDuration,
            liveDuration: msg.duration,
            durationDiff: Number(durationDiff.toFixed(3)),
            durationMatches,
            frameCount: video.frameHashes.length,
            sameSecIndex: targetSec,
            sameSecDist: sameSecEntry ? sameSecEntry.dist : null,
            bestDist: closestInVideo ? closestInVideo.dist : null,
            bestSec: closestInVideo ? closestInVideo.sec : null,
            bestTileDists: closestInVideo ? closestInVideo.tileDists : null,
            maxTileDist: closestInVideo ? closestInVideo.maxTileDist : null,
            worstTileName: closestInVideo ? closestInVideo.worstTileName : null,
            allDistances: perFrame.map((f) => `${f.sec}s:${f.dist}`).join(', '),
          });

          if (!durationMatches && closestInVideo && closestInVideo.dist <= MAX_HAMMING_DISTANCE) {
            durationMismatchDetail = `${video.fileName}: live=${msg.duration}s vs registered=${expectedDuration}s (diff=${durationDiff.toFixed(2)}s > max ${MAX_DURATION_DIFF_SECONDS}s)`;
          }

          if (
            durationMatches &&
            closestInVideo &&
            (!bestMatch || closestInVideo.dist < bestMatch.distance)
          ) {
            bestMatch = {
              distance: closestInVideo.dist,
              maxTileDistance: closestInVideo.maxTileDist,
              worstTileName: closestInVideo.worstTileName,
              second: closestInVideo.sec,
              fileName: video.fileName,
              slotIndex: video.slotIndex,
              videoRoot: video.videoRoot,
              confirmedOnChain,
              manifestRootVerified,
            };
          }
        }

        let failureReason = null;
        if (!rootMatchesDevnet) {
          failureReason = 'ROOT_MISMATCH_BETWEEN_PI_AND_DEVNET';
        } else if (!registry.videos || registry.videos.length === 0) {
          failureReason = 'PI_MANIFEST_EMPTY (0 videos in data/videos.json)';
        } else if (!bestMatch && durationMismatchDetail) {
          failureReason = `DURATION_MISMATCH_VIDEO_TRIMMED_OR_EXTENDED (${durationMismatchDetail})`;
        } else if (!bestMatch) {
          failureReason = 'NO_MATCHING_VIDEO_IN_MANIFEST';
        } else if (!bestMatch.manifestRootVerified) {
          failureReason = `MANIFEST_HASHES_DO_NOT_MATCH_ONCHAIN_ROOT (slotIndex=${bestMatch.slotIndex})`;
        } else if (!bestMatch.confirmedOnChain) {
          failureReason = `TX_PENDING_ON_DEVNET (on-chain videoCount=${devnetState.videoCount}, slotIndex=${bestMatch.slotIndex})`;
        } else if (bestMatch.distance > MAX_HAMMING_DISTANCE) {
          failureReason = `HAMMING_DISTANCE_TOO_HIGH (best=${bestMatch.distance}/64 > max ${MAX_HAMMING_DISTANCE})`;
        } else if (
          bestMatch.maxTileDistance !== null &&
          bestMatch.maxTileDistance > MAX_TILE_HAMMING_DISTANCE
        ) {
          failureReason = `LOCALIZED_TAMPER_OR_WATERMARK_DETECTED (${bestMatch.worstTileName}=${bestMatch.maxTileDistance}/64 > max ${MAX_TILE_HAMMING_DISTANCE})`;
        }

        const authentic = failureReason === null;
        const activeDHash = msg.frameSample?.full ?? msg.dHash;

        const report = {
          timestamp: new Date().toISOString(),
          authentic,
          failureReason,
          sample: {
            pageUrl: msg.pageUrl,
            videoSrc: msg.videoSrc,
            captureMode: msg.captureMode,
            paused: msg.paused,
            currentTime: msg.currentTime,
            duration: msg.duration,
            resolution: msg.resolution,
            liveDHash: activeDHash,
            liveDHashHex: '0x' + BigInt(activeDHash).toString(16).padStart(16, '0'),
            liveTiles: msg.frameSample?.tiles ?? null,
          },
          devnet: {
            zkAppAddress: ZKAPP_ADDRESS,
            registryRoot: devnetState.registryRoot,
            videoCount: devnetState.videoCount,
            rootMatchesDevnet,
            confirmedEvents: registry.confirmedEvents || [],
          },
          manifestCount: (registry.videos || []).length,
          videoComparisons,
        };

        fetch(`${piApiUrl}/api/debug-log`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(report),
        }).catch(() => {});

        sendResponse({
          authentic,
          failureReason,
          rootMatchesDevnet,
          devnetRoot: devnetState.registryRoot,
          videoCount: devnetState.videoCount,
          bestMatch,
          liveDHash: activeDHash,
          report,
        });
      } catch (err) {
        sendResponse({ error: err.message || String(err) });
      }
    })();
    return true;
  }
});
