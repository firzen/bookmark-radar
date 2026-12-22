// 弹窗和报告页共用的扫描控件
const el = id => document.getElementById(id);
const progressSection = el('progressSection');
const stopBtn = el('stopBtn');
let elapsedTimer;

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

function scanOptionsFor(concurrency, timeout) {
  chrome.storage.local.get(['lastConcurrency', 'lastTimeout']).then(data => {
    if (data.lastConcurrency) concurrency.value = data.lastConcurrency;
    if (data.lastTimeout) timeout.value = data.lastTimeout;
  });
  function read() {
    const seconds = Number(timeout.value);
    timeout.value = Number.isInteger(seconds) && seconds >= 5 ? Math.min(seconds, 300) : 30;
    const options = { concurrency: Number(concurrency.value) || 1, timeout: Number(timeout.value) };
    chrome.storage.local.set({ lastConcurrency: options.concurrency, lastTimeout: options.timeout });
    return options;
  }
  concurrency.addEventListener('change', read);
  timeout.addEventListener('change', read);
  return read;
}

async function requestScan(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.started) throw new Error(response?.error || t('unknownError'));
}

function showProgress({ progress, total, currentBookmark, startTime, cacheHits }) {
  progressSection.classList.remove('hidden');
  const pct = total ? Math.round(progress / total * 100) : 0;
  el('progressFill').style.width = pct + '%';
  el('progressCount').textContent = progress + ' / ' + total;
  el('progressText').textContent = progress ? t('scanningPct', [String(pct)]) : t('preparing');
  el('currentBookmark').textContent = currentBookmark ? t('checking', [currentBookmark]) : '';
  if (elapsedTimer) return;
  const tick = () => {
    const seconds = Math.max(0, Math.floor((Date.now() - startTime) / 1000));
    el('elapsed').textContent = t('elapsed', [String(seconds), String(cacheHits)]);
  };
  tick();
  elapsedTimer = setInterval(tick, 1000);
}

function hideProgress() {
  clearInterval(elapsedTimer);
  elapsedTimer = null;
  progressSection.classList.add('hidden');
  stopBtn.textContent = t('stop');
  stopBtn.disabled = false;
}

stopBtn.addEventListener('click', async () => {
  stopBtn.textContent = t('stopping');
  stopBtn.disabled = true;
  try {
    const response = await chrome.runtime.sendMessage({ action: 'stopScan' });
    if (!response?.stopped) throw new Error(response?.error || t('unknownError'));
  } catch (error) {
    stopBtn.disabled = false;
    stopBtn.textContent = t('stop');
    alert(error.message);
  }
});
