// report/report.js
// 完整报告页：读取已保存的扫描结果并渲染，扫描进行中实时显示进度
// 报告渲染逻辑见 shared/renderer.js

const reportMeta = document.getElementById('reportMeta');
const progressSection = document.getElementById('progressSection');
const progressText = document.getElementById('progressText');
const progressCount = document.getElementById('progressCount');
const progressFill = document.getElementById('progressFill');
const currentBookmark = document.getElementById('currentBookmark');
const copyBtn = document.getElementById('copyBtn');
const exportBtn = document.getElementById('exportBtn');
const refreshBtn = document.getElementById('refreshBtn');
const rescanBtn = document.getElementById('rescanBtn');
const deleteBtn = document.getElementById('deleteBtn');
const rescanConcurrency = document.getElementById('rescanConcurrency');
const rescanTimeout = document.getElementById('rescanTimeout');
const rescanHumanVerify = document.getElementById('rescanHumanVerify');
const filterUpdatedBtn = document.getElementById('filterUpdatedBtn');

let currentResults = null;
let rescanning = false; // 重扫进行中，禁用重扫按钮
let filterUpdated = false; // 「仅显示更新」筛选状态

// 记住上次选择的并发数
rescanConcurrency.addEventListener('change', () => {
  chrome.storage.local.set({ lastConcurrency: parseInt(rescanConcurrency.value, 10) });
});
chrome.storage.local.get('lastConcurrency').then((data) => {
  if (data.lastConcurrency) rescanConcurrency.value = String(data.lastConcurrency);
});

// 静态文案按浏览器语言填充
applyI18n();

init();

async function init() {
  // 若扫描正在进行，显示进度横幅
  const status = await chrome.runtime.sendMessage({ action: 'getScanStatus' });
  if (status && status.isScanning) {
    rescanning = true;
    showProgress(status.progress, status.total, status.currentBookmark);
  }

  load();
}

// 从 storage 读取最新报告并渲染
async function load() {
  const data = await chrome.storage.local.get('scanResults');
  if (!data.scanResults) return;

  currentResults = data.scanResults;
  const meta = [t('scanTime', [new Date(currentResults.timestamp).toLocaleString(DATE_LOCALE)]),
    t('totalBookmarks', [String(currentResults.total)])];
  if (currentResults.partial) meta.push(t('partialHint'));
  reportMeta.textContent = meta.join(' · ');

  renderReport(currentResults, { selectable: true });
  lastCheckIndex = -1; // 重渲染后旧锚点失效
  updateRescanBtn();
  updateFilterBtn();
  // 筛选状态在重渲染后恢复
  if (filterUpdated) applyFilterUpdated(true);

  // 无更新条目时隐藏筛选按钮
  const hasUpdates = currentResults.results && currentResults.results.some((r) => r.chapterChanged);
  filterUpdatedBtn.style.display = hasUpdates ? '' : 'none';
  if (!hasUpdates) {
    filterUpdated = false;
    applyFilterUpdated(false);
  }
}

// 实时消息：进度 / 完成 / 出错
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'scanProgress') {
    rescanning = true;
    showProgress(message.progress, message.total, message.currentBookmark);
    updateRescanBtn(); // 扫描进行中立即禁用重扫/删除按钮
  } else if (message.type === 'scanComplete') {
    rescanning = false;
    hideProgress();
    load();
  } else if (message.type === 'scanError') {
    rescanning = false;
    hideProgress();
    load();
  }
});

function showProgress(progress, total, bookmark) {
  progressSection.classList.remove('hidden');
  const pct = total > 0 ? Math.round((progress / total) * 100) : 0;
  progressFill.style.width = `${pct}%`;
  progressCount.textContent = `${progress} / ${total}`;
  progressText.textContent = progress === 0 ? t('preparing') : t('scanningPct', [String(pct)]);
  currentBookmark.textContent = bookmark ? t('checking', [bookmark]) : '';
}

function hideProgress() {
  progressSection.classList.add('hidden');
}

// 复制文本
copyBtn.addEventListener('click', () => {
  if (!currentResults) return;
  const text = generateTextReport(currentResults);
  navigator.clipboard.writeText(text).then(() => {
    copyBtn.textContent = t('copied');
    setTimeout(() => { copyBtn.textContent = t('copyText'); }, 2000);
  });
});

// 导出 JSON
exportBtn.addEventListener('click', () => {
  if (!currentResults) return;
  const json = JSON.stringify(currentResults, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `bookmark-report-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
});

// 刷新
refreshBtn.addEventListener('click', load);

// --- 勾选重扫：忽略缓存重新扫描勾选的书签 ---

// 勾选变化时更新按钮文案/状态（事件委托，重渲染后依然有效）
// 注：此监听注册在下方 click 监听之前，Shift 区间勾选触发的原生切换 change 会先被这里吞掉
let suppressNativeToggle = false;
document.addEventListener('change', (e) => {
  if (suppressNativeToggle) {
    suppressNativeToggle = false;
    return;
  }
  if (e.target.classList.contains('rescan-check')) updateRescanBtn();
});

// Shift + 点击：区间勾选（从上一次点击的复选框到当前，状态跟随锚点）
// 注意：Chromium 对 Shift+点击 checkbox 会在 JS 处理后强制执行一次原生切换，
// preventDefault 也无法取消（已实测），因此需在切换完成后回写被点击框的状态
let lastCheckIndex = -1;
document.addEventListener('click', (e) => {
  const cb = e.target instanceof Element ? e.target.closest('.rescan-check') : null;
  if (!cb) return;
  const boxes = Array.from(document.querySelectorAll('.rescan-check'));
  const idx = boxes.indexOf(cb);

  if (e.shiftKey) {
    e.preventDefault(); // 阻止文本选中
    suppressNativeToggle = true; // 忽略紧随其后由原生切换触发的 change，避免计数抖动
    const anchor = lastCheckIndex >= 0 && lastCheckIndex < boxes.length ? lastCheckIndex : idx;
    const [a, b] = anchor <= idx ? [anchor, idx] : [idx, anchor];
    const state = boxes[anchor].checked; // 区间状态跟随锚点（锚点未勾则区间取消勾选）
    for (let i = a; i <= b; i++) boxes[i].checked = state;
    setTimeout(() => {
      cb.checked = state; // 原生切换发生在 JS 逻辑之后，回写修正被点击框
      updateRescanBtn();
    }, 0);
  }
  lastCheckIndex = idx;
});

function updateRescanBtn() {
  const n = selectedItems().length;
  rescanBtn.disabled = deleting || rescanning || n === 0;
  deleteBtn.disabled = deleting || rescanning || n === 0;
  rescanConcurrency.disabled = rescanning;
  rescanTimeout.disabled = rescanning;
  rescanHumanVerify.disabled = rescanning;
  rescanBtn.textContent = n > 0 ? t('rescanCount', [String(n)]) : t('rescanSelected');
  deleteBtn.textContent = deleting ? t('deleting') : n > 0 ? t('deleteCount', [String(n)]) : t('deleteSelected');
}

rescanBtn.addEventListener('click', async () => {
  const urls = Array.from(document.querySelectorAll('.rescan-check:checked'))
    .map((cb) => cb.dataset.url)
    .filter(Boolean); // 空文件夹无 URL，不参与重扫
  if (urls.length === 0 || rescanning) return;
  rescanning = true;
  updateRescanBtn();
  const concurrency = parseInt(rescanConcurrency.value, 10) || 1;
  chrome.storage.local.set({ lastConcurrency: concurrency });
  const timeout = parseInt(rescanTimeout.value, 10) || 30;
  await chrome.runtime.sendMessage({ action: 'rescanBookmarks', urls, concurrency, timeout, humanVerify: rescanHumanVerify.checked });
});

// --- 删除选中：复用同一套勾选框，弹层确认后批量删除书签/空文件夹 ---
const confirmOverlay = document.getElementById('confirmOverlay');
const confirmMsg = document.getElementById('confirmMsg');
const confirmCancel = document.getElementById('confirmCancel');
const confirmOk = document.getElementById('confirmOk');
let pendingDelete = [];
let deleting = false;
const deleteStatus = document.getElementById('deleteStatus');

function selectedItems() {
  const items = new Map();
  for (const box of document.querySelectorAll('.rescan-check:checked')) {
    const id = box.dataset.id;
    if (id) items.set(id, { id, url: box.dataset.url || '',
      title: box.closest('tr').querySelector('.cell-bookmark').textContent.trim() });
  }
  return [...items.values()];
}

deleteBtn.addEventListener('click', () => {
  if (deleting || rescanning) return;
  pendingDelete = selectedItems();
  if (!pendingDelete.length) return;
  confirmMsg.textContent = t('confirmDelete', [String(pendingDelete.length)]);
  confirmOverlay.classList.remove('hidden');
});

confirmCancel.addEventListener('click', () => {
  pendingDelete = [];
  confirmOverlay.classList.add('hidden');
});

// 点击遮罩空白处同样取消
confirmOverlay.addEventListener('click', (e) => {
  if (e.target === confirmOverlay) confirmCancel.click();
});

confirmOk.addEventListener('click', async () => {
  const items = pendingDelete;
  pendingDelete = [];
  confirmOverlay.classList.add('hidden');
  if (!items.length || rescanning || deleting) return;
  deleting = true;
  updateRescanBtn();
  deleteStatus.hidden = true;
  try {
    const result = await chrome.runtime.sendMessage({ action: 'deleteBookmarks', items });
    if (!result?.failed) throw new Error(result?.error || t('deleteFailed'));
    const { deleted, missing, failed, syncError } = result;
    const lines = [t('deleteSummary', [deleted, missing, failed].map(list => String(list.length)))];
    for (const item of failed) lines.push(item.title + ' — ' + item.reason);
    if (syncError) lines.push(t('deleteSyncError', [syncError]));
    else await load();
    const remaining = new Set(failed.map(item => item.id));
    for (const box of document.querySelectorAll('.rescan-check')) {
      box.checked = remaining.delete(box.dataset.id);
    }
    deleteStatus.textContent = lines.join('\n');
  } catch (error) {
    deleteStatus.textContent = t('deleteFailed') + ' — ' + error.message;
  } finally {
    deleting = false;
    deleteStatus.hidden = false;
    updateRescanBtn();
  }
});

// --- 筛选「仅显示更新」 ---

filterUpdatedBtn.addEventListener('click', () => {
  filterUpdated = !filterUpdated;
  applyFilterUpdated(filterUpdated);
  updateFilterBtn();
});

function applyFilterUpdated(active) {
  const reportSection = document.getElementById('reportSection');
  if (active) {
    reportSection.classList.add('filter-updated-active');
  } else {
    reportSection.classList.remove('filter-updated-active');
  }
}

function updateFilterBtn() {
  filterUpdatedBtn.textContent = filterUpdated ? t('showAll') : t('filterUpdated');
  filterUpdatedBtn.classList.toggle('active', filterUpdated);
}

document.addEventListener('click', async event => {
  const button = event.target.closest('[data-release-url]');
  if (!button || !confirm(t('releaseConfirm'))) return;
  button.disabled = true;
  try {
    const url = button.dataset.releaseUrl;
    const response = await chrome.runtime.sendMessage({ action: 'releaseDirectory', url });
    if (response?.error) throw new Error(response.error);
    for (const item of currentResults.results) {
      if (item.url === url) item.protectionReleased = true;
    }
    for (const control of document.querySelectorAll('[data-release-url]')) {
      if (control.dataset.releaseUrl === url) control.outerHTML = releasedIcon();
    }
  } catch (error) {
    button.disabled = false;
    alert(error.message);
  }
});

document.addEventListener('click', event => {
  const button = event.target.closest('[data-log-id]');
  if (!button) return;
  const item = currentResults.results.find(r => r.bookmarkId === button.dataset.logId);
  if (!item) return;
  const dialog = document.getElementById('attemptDialog');
  dialog.querySelector('pre').textContent = item.bookmarkName + '\n\n' + formatAttempts(item);
  dialog.showModal();
});
