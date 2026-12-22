// report/report.js
// 完整报告页：读取已保存的扫描结果并渲染，扫描进行中实时显示进度
// 报告渲染逻辑见 shared/renderer.js

const reportMeta = document.getElementById('reportMeta');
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

const readOptions = scanOptionsFor(rescanConcurrency, rescanTimeout);
const search = el('search');
const selected = new Set();
const items = new Map();
let visible = [];
let anchor = null;
let groups = '';
let hiddenCount = 0;
let rescanUrls = new Set();

applyI18n();
search.placeholder = t('searchReport');
search.setAttribute('aria-label', search.placeholder);

function showError(message) {
  deleteStatus.hidden = false;
  deleteStatus.textContent = message;
}

async function init() {
  const status = await chrome.runtime.sendMessage({ action: 'getScanStatus' });
  if (status?.error) showError(status.error);
  if (status?.isScanning) {
    rescanning = true;
    showProgress(status);
  }
  await load();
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

  renderReport(currentResults);
  const old = new Map([...selected].map(id => [id, items.get(id)]));
  items.clear();
  for (const box of document.querySelectorAll('.rescan-check')) {
    const { id, url = '' } = box.dataset;
    const title = box.getAttribute('aria-label');
    if (!items.has(id)) items.set(id, { id, url, title, boxes: [] });
    items.get(id).boxes.push(box);
    const row = box.closest('tr');
    box.searchText = [title, url, row.querySelector('.cell-title').title,
      row.querySelector('.chapter-value').textContent].join(' ').toLowerCase();
  }
  for (const id of selected) {
    const item = items.get(id);
    if (!item || old.get(id)?.url !== item.url || old.get(id)?.title !== item.title) selected.delete(id);
  }
  filterUpdatedBtn.hidden = !currentResults.results.some(r => r.chapterChanged);
  if (filterUpdatedBtn.hidden) filterUpdated = false;
  if (![...el('summaryBar').children].some(card => card.dataset.groups === groups)) groups = '';
  applyFilters();
}

chrome.runtime.onMessage.addListener(message => {
  if (message.type === 'scanProgress') {
    if (!rescanning) {
      rescanning = true;
      updateButtons();
    }
    showProgress(message);
  } else if (['scanComplete', 'scanError'].includes(message.type)) {
    rescanning = false;
    hideProgress();
    updateButtons();
    if (message.error) showError(message.error);
    load().catch(e => showError(e.message));
  }
});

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

function applyFilters() {
  const query = search.value.trim().toLowerCase();
  const allowed = groups.split(' ');
  for (const card of el('summaryBar').children) {
    card.setAttribute('aria-pressed', String(card.dataset.groups === groups));
  }
  filterUpdatedBtn.textContent = filterUpdated ? t('showAll') : t('filterUpdated');
  filterUpdatedBtn.classList.toggle('active', filterUpdated);
  filterUpdatedBtn.setAttribute('aria-pressed', String(filterUpdated));
  visible = [];
  anchor = null;
  let matches = 0;
  for (const section of el('groupContainer').children) {
    const enabled = !groups || allowed.includes(section.dataset.group);
    const collapsed = section.querySelector('.group-body').classList.contains('collapsed');
    let count = 0;
    for (const box of section.querySelectorAll('.rescan-check')) {
      const row = box.closest('tr');
      row.hidden = !enabled || (filterUpdated && !row.dataset.chapterUpdated) || !box.searchText.includes(query);
      if (row.hidden) continue;
      count++;
      if (!collapsed) visible.push(box);
    }
    section.hidden = !count;
    section.querySelector('.group-count').textContent = t('itemsCount', [String(count)]);
    matches += count;
  }
  el('noMatches').hidden = !!matches;
  syncSelection();
}

el('summaryBar').addEventListener('click', event => {
  const card = event.target.closest('[data-groups]');
  if (!card) return;
  groups = card.dataset.groups;
  filterUpdated = false;
  applyFilters();
});
filterUpdatedBtn.addEventListener('click', () => {
  filterUpdated = !filterUpdated;
  groups = '';
  applyFilters();
});
search.addEventListener('input', applyFilters);

function setSelected(box, checked) {
  const id = box.dataset.id;
  if (checked) selected.add(id);
  else selected.delete(id);
}

el('groupContainer').addEventListener('click', event => {
  if (event.target.closest('.group-header')) return applyFilters();
  const box = event.target.closest('.rescan-check');
  if (!box || !visible.includes(box)) return;
  if (event.shiftKey && anchor) {
    event.preventDefault();
    const a = visible.indexOf(anchor);
    const b = visible.indexOf(box);
    const checked = selected.has(anchor.dataset.id);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) setSelected(visible[i], checked);
    // Chromium 在 click 后还会切换勾选状态。
    setTimeout(syncSelection, 0);
  } else {
    setSelected(box, box.checked);
  }
  anchor = box;
  syncSelection();
});

el('selectVisible').addEventListener('click', () => {
  for (const box of visible) setSelected(box, true);
  syncSelection();
});
el('clearSelection').addEventListener('click', () => {
  selected.clear();
  anchor = null;
  syncSelection();
});

function syncSelection() {
  const shown = new Set(visible.map(box => box.dataset.id));
  rescanUrls = new Set();
  hiddenCount = 0;
  for (const item of items.values()) {
    const checked = selected.has(item.id);
    for (const box of item.boxes) if (box.checked !== checked) box.checked = checked;
    if (!checked) continue;
    if (!shown.has(item.id)) hiddenCount++;
    if (item.url) rescanUrls.add(item.url);
  }
  el('selectionInfo').textContent = t('selectionInfo', [String(selected.size), String(hiddenCount)]);
  el('selectVisible').disabled = !visible.length;
  el('clearSelection').disabled = !selected.size;
  updateButtons();
}

function updateButtons() {
  const busy = deleting || rescanning;
  rescanBtn.disabled = busy || !rescanUrls.size;
  deleteBtn.disabled = busy || !selected.size;
  rescanConcurrency.disabled = rescanTimeout.disabled = rescanHumanVerify.disabled = rescanning;
  rescanBtn.textContent = rescanUrls.size ? t('rescanCount', [String(rescanUrls.size)]) : t('rescanSelected');
  deleteBtn.textContent = deleting ? t('deleting') : selected.size ? t('deleteCount', [String(selected.size)]) : t('deleteSelected');
}

rescanBtn.addEventListener('click', async () => {
  if (rescanBtn.disabled) return;
  rescanning = true;
  updateButtons();
  try {
    await requestScan({ action: 'rescanBookmarks', urls: [...rescanUrls], ...readOptions(), humanVerify: rescanHumanVerify.checked });
  } catch (error) {
    rescanning = false;
    updateButtons();
    showError(error.message);
  }
});

// --- 删除选中：复用同一套勾选框，弹层确认后批量删除书签/空文件夹 ---
const confirmOverlay = document.getElementById('confirmOverlay');
const confirmMsg = document.getElementById('confirmMsg');
const confirmCancel = document.getElementById('confirmCancel');
const confirmOk = document.getElementById('confirmOk');
let pendingDelete = [];
let deleting = false;
const deleteStatus = document.getElementById('deleteStatus');

deleteBtn.addEventListener('click', () => {
  if (deleting || rescanning) return;
  pendingDelete = [...selected].map(id => {
    const { title, url } = items.get(id);
    return { id, title, url };
  });
  if (!pendingDelete.length) return;
  const folders = pendingDelete.filter(item => !item.url).length;
  confirmMsg.textContent = t('deleteDetails', [pendingDelete.length - folders, folders, hiddenCount].map(String))
    + '\n' + t('confirmDelete', [String(pendingDelete.length)]);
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
  updateButtons();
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
    for (const id of selected) if (!remaining.has(id)) selected.delete(id);
    syncSelection();
    deleteStatus.textContent = lines.join('\n');
  } catch (error) {
    deleteStatus.textContent = t('deleteFailed') + ' — ' + error.message;
  } finally {
    deleting = false;
    deleteStatus.hidden = false;
    updateButtons();
  }
});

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

init().catch(e => showError(e.message));
