// popup/popup.js
// 弹窗交互逻辑：扫描控制 + 打开完整报告入口
// 报告渲染在 report/report.html（新标签页）中完成

const scanBtn = document.getElementById('scanBtn');
const concurrencySelect = document.getElementById('concurrencySelect');
const timeoutInput = document.getElementById('timeoutInput');
const scanOptions = document.getElementById('scanOptions');
const forceScan = document.getElementById('forceScan');
const humanVerify = document.getElementById('humanVerify');
const openReportSection = document.getElementById('openReportSection');
const scanMeta = document.getElementById('scanMeta');
const openFullBtn = document.getElementById('openFullBtn');
const chaptersSection = document.getElementById('chaptersSection');
const chaptersCount = document.getElementById('chaptersCount');
const chaptersBody = document.getElementById('chaptersBody');
const emptyState = document.getElementById('emptyState');

const readOptions = scanOptionsFor(concurrencySelect, timeoutInput);
applyI18n();

async function restorePopup(error) {
  hideProgress();
  scanBtn.classList.remove('hidden');
  scanOptions.classList.remove('hidden');
  stopBtn.classList.add('hidden');
  if (error) showErrorMessage(error);
  const data = await chrome.runtime.sendMessage({ action: 'getResults' });
  if (!progressSection.classList.contains('hidden')) return;
  if (data?.error) showErrorMessage(data.error);
  else if (data) showOpenReport(data);
  else emptyState.classList.remove('hidden');
}

function handleStatus(message) {
  if (message.isScanning) {
    enterScanningUI();
    showProgress(message);
  } else {
    restorePopup(message.error).catch(e => showErrorMessage(e.message));
  }
}

chrome.runtime.sendMessage({ action: 'getScanStatus' }).then(handleStatus).catch(e => showErrorMessage(e.message));
chrome.runtime.onMessage.addListener(message => {
  if (['scanProgress', 'scanComplete', 'scanError'].includes(message.type)) handleStatus(message);
});

function showErrorMessage(text) {
  // 移除旧的错误提示
  const existing = document.querySelector('.error-toast');
  if (existing) existing.remove();

  const toast = document.createElement('div');
  toast.className = 'error-toast';
  toast.textContent = text;
  document.body.appendChild(toast);

  setTimeout(() => toast.remove(), 6000);
}

// 扫描按钮点击
scanBtn.addEventListener('click', async () => {
  enterScanningUI();
  try {
    await requestScan({ action: 'startScan', ...readOptions(), force: forceScan.checked, humanVerify: humanVerify.checked });
  } catch (error) {
    handleStatus({ error: error.message });
  }
});

openFullBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('report/report.html') });
});

// --- UI 状态切换 ---

// 进入扫描中界面：隐藏入口/空状态，显示停止按钮
function enterScanningUI() {
  scanBtn.classList.add('hidden');
  scanOptions.classList.add('hidden');
  stopBtn.classList.remove('hidden');
  emptyState.classList.add('hidden');
  openReportSection.classList.add('hidden');
  chaptersSection.classList.add('hidden');
  progressSection.classList.remove('hidden');
}

// 显示「打开完整报告」入口
function showOpenReport(data) {
  emptyState.classList.add('hidden');
  openReportSection.classList.remove('hidden');

  const parts = [t('scannedCount', [String(data.count), String(data.total)])];
  if (data.summary) {
    parts.push(t('chaptersExtracted', [String(data.summary.successWithDirectory)]));
    if (data.summary.historyCount) parts.push(t('historyIssues') + ' ' + data.summary.historyCount);
    const dead = data.dead;
    if (dead > 0) parts.push(t('deadLinksCount', [String(dead)]));
  }
  if (data.partial) parts.push(t('partial'));
  scanMeta.textContent = parts.join(' · ');

  showChapters(data);
}

// 已提取章节快捷列表
function showChapters(data) {
  const rank = item => isNetworkFailure(item) ? 3 : item.chapterChanged ? 0 : item.history ? 1 : 2;
  const items = data.chapters.sort((a, b) => rank(a) - rank(b));
  if (items.length === 0) {
    chaptersSection.classList.add('hidden');
    return;
  }
  chaptersSection.classList.remove('hidden');
  const updatedCount = items.filter((item) => item.chapterChanged).length;
  chaptersCount.textContent = t('itemsCount', [String(items.length)])
    + (updatedCount > 0 ? ` \u00b7 ${t('updatedCount', [String(updatedCount)])}` : '');
  chaptersBody.innerHTML = items.map((item) => `
    <tr${item.chapterChanged ? ' class="chapter-updated"' : ''}>
      <td class="cell-bookmark">
        <a href="${escapeHtml(item.url)}" target="_blank" title="${escapeHtml(item.bookmarkName)}">${escapeHtml(item.bookmarkName)}</a>
      </td>
      <td class="cell-chapter">
        ${escapeHtml(item.lastChapter || '\u2014')}
        ${item.history ? `<span class="history-warning" title="${escapeHtml(historyDetails(item))}">${escapeHtml(historyWarning(item))}</span>` : ''}
        ${item.chapterChanged ? `<span class="chapter-new-badge" title="${escapeHtml(item.previousChapter || '')}">${t('chapterNew')}</span>` : ''}
      </td>
    </tr>
  `).join('');
}

const hostInput = document.getElementById('backupHosts');
const hostStatus = document.getElementById('hostStatus');
const saveHosts = document.getElementById('saveHosts');
hostInput.disabled = saveHosts.disabled = true;
chrome.storage.local.get('backupHosts').then(({ backupHosts }) => {
  hostInput.value = backupHosts || '';
  hostInput.disabled = saveHosts.disabled = false;
}).catch(() => { hostStatus.textContent = t('hostStorageError'); });
hostInput.addEventListener('input', () => { hostStatus.textContent = ''; });
saveHosts.addEventListener('click', async () => {
  const text = hostInput.value.trim();
  if (!parseBackupHosts(text)) {
    hostStatus.textContent = t('invalidHosts');
    return;
  }
  try {
    await chrome.storage.local.set({ backupHosts: text });
    hostStatus.textContent = t('hostsSaved');
  } catch {
    hostStatus.textContent = t('hostStorageError');
  }
});
