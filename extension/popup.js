const piUrlInput = document.getElementById('piUrl');
const verifyOnceBtn = document.getElementById('verifyOnceBtn');
const watchBtn = document.getElementById('watchBtn');
const copyLogBtn = document.getElementById('copyLogBtn');
const statusBox = document.getElementById('statusBox');
const detailsEl = document.getElementById('details');

let watchTimer = null;
let lastReportJson = '';

chrome.storage.local.get({ piApiUrl: 'http://192.168.0.65:3002' }, ({ piApiUrl }) => {
  piUrlInput.value = piApiUrl;
});

piUrlInput.onchange = () => {
  chrome.storage.local.set({ piApiUrl: piUrlInput.value.trim() });
};

copyLogBtn.onclick = async () => {
  if (!lastReportJson) return;
  await navigator.clipboard.writeText(lastReportJson);
  copyLogBtn.textContent = 'Copied to Clipboard!';
  setTimeout(() => (copyLogBtn.textContent = 'Copy Full Debug Report'), 2000);
};

async function pollLiveStatus() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;

    const res = await chrome.runtime.sendMessage({
      type: 'GET_TAB_STATUS',
      tabId: tab.id
    });

    if (!res || res.state === 'IDLE') {
      statusBox.className = 'status';
      statusBox.textContent = 'Open YouTube video & press Play';
      detailsEl.textContent = 'Continuous 10 Hz worker attaches automatically when video plays.';
      return;
    }

    lastReportJson = JSON.stringify(res, null, 2);

    if (res.state === 'VERIFIED') {
      statusBox.className = 'status ok';
      statusBox.textContent = `VERIFIED AUTHENTIC (dist=${res.telemetry?.weightedDist})`;
    } else if (res.state === 'TAMPERED') {
      statusBox.className = 'status bad';
      statusBox.textContent = 'TAMPERED / ALTERED';
    } else {
      statusBox.className = 'status';
      statusBox.textContent = `STATUS: ${res.state}`;
    }

    const t = res.telemetry;
    const compLines = (res.comparisons || []).map(
      (c) =>
        `• ${c.fileName} [slot #${c.slotIndex}, rootOk=${c.rootVerified}, durOk=${c.durationMatches}]:\n` +
        `  dist=${c.compositeDist} | quad=${c.maxQuadDist} | Δt=${c.deltaMs}ms`
    );

    detailsEl.textContent = [
      t ? `Matched:     ${t.fileName} (slot #${t.slotIndex})` : `Reason:      ${res.reason || res.state}`,
      t ? `Metrics:     dist=${t.weightedDist} | maxQuad=${t.maxQuadDist} | Δt=${t.deltaMs}ms` : '',
      t ? `Stream:      ${t.res} | droppedFrames=${t.droppedFrames}` : '',
      res.zkAppAddress ? `zkApp:       ${res.zkAppAddress.slice(0, 12)}... (count=${res.videoCount})` : '',
      ...compLines
    ]
      .filter(Boolean)
      .join('\n');
  } catch (err) {
    statusBox.className = 'status bad';
    statusBox.textContent = 'Extension Error';
    detailsEl.textContent = err.message || String(err);
  }
}

verifyOnceBtn.onclick = () => pollLiveStatus();

watchBtn.onclick = () => {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = null;
    watchBtn.textContent = 'Start Live Watch';
    watchBtn.className = 'secondary';
    return;
  }
  pollLiveStatus();
  watchTimer = setInterval(pollLiveStatus, 400);
  watchBtn.textContent = 'Stop Live Watch';
  watchBtn.className = 'stop';
};

// Auto-start popup polling when opened
pollLiveStatus();
