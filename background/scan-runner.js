// background/scan-runner.js
// 扫描调度与书签树操作：全量扫描与条目级重扫共用的 worker 调度，
// 以及书签树遍历、进度角标、缓存读取等。单项检查逻辑见 checker.js。

const ACTIVE_SCAN_KEY = 'activeScan';
let checkpoint;
let checkpointWrite = Promise.resolve();
const pending = [];
let flushTimer;
const chunkKey = (job, index) => `scanChunk:${job.jobId}:${index}`;

// 每次只写新增结果。元数据与分块在同一次 set 中提交。
function writeCheckpoint(batch = []) {
  const update = {};
  if (batch.length) update[chunkKey(checkpoint, checkpoint.chunks++)] = batch;
  update[ACTIVE_SCAN_KEY] = { ...checkpoint };
  checkpointWrite = checkpointWrite.then(() => chrome.storage.local.set(update));
  return checkpointWrite;
}

function flushCheckpoint() {
  clearTimeout(flushTimer);
  flushTimer = null;
  return pending.length ? writeCheckpoint(pending.splice(0)) : checkpointWrite;
}

function recordResult(result) {
  pending.push(result);
  if (pending.length >= 10) return flushCheckpoint();
  flushTimer ||= setTimeout(() => flushCheckpoint().catch(console.error), 3000);
}

function setWorkerTabs(tabs) {
  checkpoint.workerTabIds = tabs.map(tab => tab.id);
  return writeCheckpoint();
}

function chunkKeys(job) {
  return Array.from({ length: job.chunks || 0 }, (_, i) => chunkKey(job, i));
}

async function clearCheckpoint(job) {
  await chrome.storage.local.remove([ACTIVE_SCAN_KEY, ...chunkKeys(job)]);
}

// 兼容旧版 completedResults。恢复失败时保留检查点，下次启动扫描前重试。
async function recoverInterruptedScan() {
  const { activeScan: job, savedScanJob } = await chrome.storage.local.get([ACTIVE_SCAN_KEY, 'savedScanJob']);
  if (job) {
    for (const id of job.workerTabIds || []) {
      try { await chrome.tabs.remove(id); } catch { /* 标签已关闭 */ }
    }
    if (!job.jobId || savedScanJob !== job.jobId) {
      const keys = chunkKeys(job);
      const data = keys.length ? await chrome.storage.local.get(keys) : {};
      const completed = await restoreCache(job.completedResults || keys.flatMap(key => {
        if (!Array.isArray(data[key])) throw new Error(t('checkpointMissing'));
        return data[key];
      }));
      const byUrl = new Map(completed.map(r => [r.url, r]));
      if (job.mode === 'rescan') {
        await mergeRescanResults(byUrl, await chrome.bookmarks.getTree(), job.jobId);
      } else {
        await finalizePartialReport(byUrl, job.startTime, job.jobId);
      }
    }
    await clearCheckpoint(job);
    await closeParser();
  }
  await refreshChapterUpdateBadge();
}

/**
 * 递归获取所有书签（过滤掉文件夹和无效 URL）
 */
function flattenBookmarks(nodes) {
  const bookmarks = [];
  for (const node of nodes) {
    if (node.url && /^https?:\/\//i.test(node.url)) {
      bookmarks.push({ id: node.id, title: node.title, url: node.url });
    }
    if (node.children) {
      bookmarks.push(...flattenBookmarks(node.children));
    }
  }
  return bookmarks;
}

/**
 * 查找重复书签（相同 URL 出现多次）
 */
function findDuplicates(nodes) {
  const allBookmarks = flattenBookmarks(nodes);

  // 按 URL 分组（保留末尾斜杠）
  const urlMap = {};
  for (const bm of allBookmarks) {
    const key = cacheKey(bm.url);
    if (!urlMap[key]) urlMap[key] = [];
    urlMap[key].push(bm);
  }

  // 返回出现 2 次及以上的组
  return Object.values(urlMap).filter((group) => group.length >= 2);
}

// 只列出真正没有子项的普通文件夹。保留系统文件夹和受管理的文件夹。
function findEmptyFolders(nodes) {
  const empty = [];
  function walk(items) {
    for (const node of items) {
      if (!node.children) continue;
      if (!node.children.length && node.title && node.parentId && node.parentId !== '0'
          && !node.folderType && !node.unmodifiable) {
        empty.push({ id: node.id, title: node.title });
      }
      walk(node.children);
    }
  }
  walk(nodes);
  return empty;
}

async function deleteBookmarks(items) {
  const selected = new Map(items.map(item => [item.id, item]));
  const deleted = [], missing = [], failed = [];
  const tree = await chrome.bookmarks.getTree();
  const existing = new Set();
  function index(nodes) {
    for (const node of nodes) {
      existing.add(node.id);
      if (node.children) index(node.children);
    }
  }
  index(tree);
  for (const [id, item] of selected) {
    if (!existing.has(id)) {
      missing.push(id);
      continue;
    }
    try {
      const [node] = await chrome.bookmarks.get(id);
      if ((node.url || '') !== item.url || (!node.url && node.title !== item.title)) {
        throw new Error(t('deleteChanged'));
      }
      if (!node.url && (await chrome.bookmarks.getChildren(id)).length) {
        throw new Error(t('folderNotEmpty'));
      }
      // remove 也会拒绝检查之后刚刚加入了子项的文件夹。
      await chrome.bookmarks.remove(id);
      deleted.push(id);
    } catch (error) {
      failed.push({ id, title: item.title, reason: error.message || t('unknownError') });
    }
  }
  return { deleted, missing, failed };
}

/**
 * 检查标签页是否仍然存在
 */
async function isTabAlive(tabId) {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 向 popup 发送进度更新
 */
let lastProgress = 0;
function sendProgressUpdate() {
  const now = Date.now();
  if (!scanState.isScanning || now - lastProgress < 200) return;
  lastProgress = now;
  // 工具栏角标显示扫描百分比
  const pct = scanState.total > 0 ? Math.round((scanState.progress / scanState.total) * 100) : 0;
  chrome.action.setBadgeText({ text: `${pct}%` });

  chrome.runtime.sendMessage({
    type: 'scanProgress',
    ...scanState,
  }).catch(() => {});
}

/**
 * 创建工作标签页并收进折叠标签组（失败时降级为无组模式）
 */
async function createWorkerTabs(count, workerTabs) {
  const tabIds = [];
  for (let i = 0; i < count; i++) {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    workerTabs.push({ id: tab.id });
    tabIds.push(tab.id);
  }

  try {
    const groupId = await chrome.tabs.group({ tabIds });
    await chrome.tabGroups.update(groupId, {
      title: 'Bookmark Radar',
      color: 'blue',
      collapsed: true,
    });
  } catch (e) {
    console.warn('创建标签组失败，继续无组模式:', e);
  }
}

// 同一网址只扫描一次，进度按书签数累计。
async function runScanQueue(bookmarks, concurrency, results, cache) {
  if (!bookmarks.length) return;
  const copies = new Map();
  const { backupHosts = '' } = await chrome.storage.local.get('backupHosts');
  const hosts = parseBackupHosts(backupHosts) || new Map();
  const groups = new Map();
  for (const bm of bookmarks) {
    const count = copies.get(bm.url) || 0;
    copies.set(bm.url, count + 1);
    if (count) continue;
    const host = new URL(bm.url).hostname;
    if (!groups.has(host)) groups.set(host, []);
    groups.get(host).push(bm);
  }
  const workerCount = Math.min(concurrency, groups.size);
  const workerTabs = [];
  try {
    await createWorkerTabs(workerCount, workerTabs);
    await setWorkerTabs(workerTabs);
    // 每个工作标签领取一个主机，完成后继续领取下一个主机。
    const queues = groups.values();
    const retained = new Set();
    let workerError;
    const check = createScanChecker(hosts, () => scanState.shouldStop || !!workerError);
    const workerPromises = workerTabs.map(async (worker) => {
      async function retain(host) {
        if (retained.has(host)) return worker.id;
        retained.add(host);
        const oldId = worker.id;
        const replacement = await chrome.tabs.create({ url: 'about:blank', active: false });
        worker.id = replacement.id;
        await setWorkerTabs(workerTabs);
        try { await chrome.tabs.ungroup(oldId); } catch { /* 标签未分组或已关闭 */ }
        return worker.id;
      }
      for (const queue of queues) {
        for (const [index, bookmark] of queue.entries()) {
          if (index && !workerError && !scanState.shouldStop) await delay(300);
          if (workerError) return;
          // 检查是否被停止
          if (scanState.shouldStop) throw new Error('SCAN_STOPPED');

          scanState.currentBookmark = bookmark.title;
          sendProgressUpdate();

          const raw = await check(bookmark, worker.id, retain);
          if (scanState.shouldStop) throw new Error('SCAN_STOPPED');
          const result = cache.apply(raw);

          results.set(bookmark.url, result);
          scanState.progress += copies.get(bookmark.url);
          sendProgressUpdate();
          await recordResult(result);
        }
      }
    }).map(task => task.catch(error => { workerError ||= error; }));

    // 等待在途检查结束后再写缓存，其他队列不再领取新书签。
    await Promise.all(workerPromises);
    if (workerError) throw workerError;
  } finally {
    // 关闭所有工作标签
    for (const worker of workerTabs) {
      try {
        await chrome.tabs.remove(worker.id);
      } catch (e) {
        // 标签可能已被手动关闭
      }
    }
  }
}

async function runScan({ urls, concurrency = DEFAULT_CONCURRENCY, force, humanVerify, timeout }) {
  humanVerifyEnabled = !!humanVerify;
  loadTimeoutMs = clampTimeoutSec(timeout);
  scanState = { isScanning: true, shouldStop: false, progress: 0, total: 0,
    currentBookmark: '', startTime: Date.now(), cacheHits: 0 };
  lastProgress = 0;
  chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
  const results = new Map();
  let error;
  try {
    if (recoveryFailed) {
      await recoverInterruptedScan();
      recoveryFailed = false;
    }
    checkpointWrite = Promise.resolve();
    checkpoint = { version: 2, jobId: String(Date.now()), mode: urls ? 'rescan' : 'full',
      startTime: scanState.startTime, chunks: 0, workerTabIds: [] };
    await writeCheckpoint();
    const tree = await chrome.bookmarks.getTree();
    const bookmarks = flattenBookmarks(tree);
    const cache = await loadScanCache();
    const cacheMap = force || urls ? {} : cache.resultCache;
    // 重扫集合为当前消息独有，每个网址只取第一份书签。
    const targets = urls
      ? bookmarks.filter(b => urls.delete(b.url))
      : bookmarks.filter(b => !cacheMap[cacheKey(b.url)]);
    scanState.total = urls ? targets.length : bookmarks.length;
    scanState.progress = scanState.cacheHits = scanState.total - targets.length;
    scanState.currentBookmark = targets[0]?.title || '';
    sendProgressUpdate();
    try {
      await runScanQueue(targets, concurrency, results, cache);
    } catch (e) {
      if (e.message !== 'SCAN_STOPPED') {
        error = e.message === 'TAB_CLOSED' ? t('tabClosedError') : e.message || t('unknownError');
      }
    }
    await flushCheckpoint();
    await cache.flush();
    if (urls) {
      await mergeRescanResults(results, tree, checkpoint.jobId);
    } else if (error || scanState.shouldStop || scanState.progress < scanState.total) {
      await finalizePartialReport(results, scanState.startTime, checkpoint.jobId, cache);
    } else {
      await saveFullReport(tree, bookmarks, cacheMap, results);
    }
    await clearCheckpoint(checkpoint);
  } catch (e) {
    recoveryFailed = true;
    error = e.message || t('unknownError');
    console.error(e);
  } finally {
    await closeParser();
    scanState.isScanning = false;
    const message = error ? { type: 'scanError', error } : { type: 'scanComplete' };
    chrome.runtime.sendMessage(message).catch(() => {});
    await refreshChapterUpdateBadge();
  }
}

async function saveFullReport(tree, bookmarks, cacheMap, workerResults) {
  const results = [];
  // 按原始顺序组装结果（缓存 + 新扫描）
  for (const bookmark of bookmarks) {
    const cached = cacheMap[cacheKey(bookmark.url)];
    if (cached) {
      results.push(forBookmark(cached.result, bookmark));
    } else if (workerResults.has(bookmark.url)) {
      results.push(forBookmark(workerResults.get(bookmark.url), bookmark));
    } else {
      results.push({
        bookmarkId: bookmark.id, bookmarkName: bookmark.title, url: bookmark.url,
        pageTitle: '', isDirectory: false, lastChapter: null,
        status: 'error', message: t('unknownError'),
      });
    }
  }

  // 章节变更对比：与上次快照比较，标记有更新的目录条目
  const oldSnapshotData = await chrome.storage.local.get('chapterSnapshot');
  const oldSnapshot = oldSnapshotData.chapterSnapshot || {};
  const { results: markedResults, snapshot: newSnapshot } = buildChapterSnapshot(results, oldSnapshot);

  // 构建并保存报告数据
  const reportData = buildReportData(markedResults, {
    startTime: scanState.startTime,
    total: scanState.total,
    duplicates: findDuplicates(tree),
    emptyFolders: findEmptyFolders(tree),
  });
  await chrome.storage.local.set({ scanResults: reportData, chapterSnapshot: newSnapshot, savedScanJob: checkpoint.jobId });
}

/**
 * 对比旧章节快照，标记本次扫描中章节发生变化的目录条目，
 * 并构建新快照。
 * @param {Array} results 本次扫描结果
 * @param {Object} oldSnapshot 上次的章节快照
 * @returns {{ results: Array, snapshot: Object }}
 */
function buildChapterSnapshot(results, oldSnapshot) {
  const newSnapshot = {};
  const updatedResults = results.map((r) => {
    if (r.history) {
      newSnapshot[r.url] = oldSnapshot[r.url] || { lastChapter: r.lastChapter, updatedAt: r.history.checkedAt };
      return r;
    }
    if (!hasChapter(r)) return r;
    const url = cacheKey(r.url);
    const old = oldSnapshot[url];
    const updated = { ...r };
    if (chapterChangedSince(old?.lastChapter, r.lastChapter)) {
      updated.chapterChanged = true;
      updated.previousChapter = old.lastChapter;
    }
    newSnapshot[url] = { lastChapter: r.lastChapter, updatedAt: Date.now() };
    return updated;
  });
  return { results: updatedResults, snapshot: newSnapshot };
}

/**
 * 重扫后更新章节快照：对比并标记变更，保存新快照
 */
async function snapshotForRescan(newResults) {
  const data = await chrome.storage.local.get('chapterSnapshot');
  const snapshot = data.chapterSnapshot || {};

  for (const [url, result] of newResults) {
    if (!hasChapter(result)) continue;
    const key = cacheKey(url);
    const old = snapshot[key];
    if (chapterChangedSince(old?.lastChapter, result.lastChapter)) {
      result.chapterChanged = true;
      result.previousChapter = old.lastChapter;
    }
    snapshot[key] = { lastChapter: result.lastChapter, updatedAt: Date.now() };
  }

  return snapshot;
}
