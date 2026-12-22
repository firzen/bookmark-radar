// background/scan-runner.js
// 扫描调度与书签树操作：全量扫描与条目级重扫共用的 worker 调度，
// 以及书签树遍历、进度角标、缓存读取等。单项检查逻辑见 checker.js。

const ACTIVE_SCAN_KEY = 'activeScan';
let activeScanCheckpoint = null;
let checkpointWrite = Promise.resolve();

function checkpointSnapshot() {
  if (!activeScanCheckpoint) return null;
  return {
    ...activeScanCheckpoint,
    progress: scanState.progress,
    total: scanState.total,
    currentBookmark: scanState.currentBookmark,
    completedResults: [...activeScanCheckpoint.completedResults],
  };
}

function queueCheckpointWrite() {
  const snapshot = checkpointSnapshot();
  if (!snapshot) return checkpointWrite;
  checkpointWrite = checkpointWrite
    .catch(() => {})
    .then(() => chrome.storage.local.set({ [ACTIVE_SCAN_KEY]: snapshot }));
  return checkpointWrite;
}

async function beginScanCheckpoint(mode) {
  activeScanCheckpoint = {
    version: 1,
    // 仅用于区分扫描任务，不需要密码学随机性；避免依赖较新的 randomUUID。
    jobId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    mode,
    startTime: scanState.startTime,
    progress: 0,
    total: 0,
    currentBookmark: '',
    workerTabIds: [],
    completedResults: [],
  };
  await queueCheckpointWrite();
}

async function setCheckpointWorkerTabs(tabIds) {
  if (!activeScanCheckpoint) return;
  activeScanCheckpoint.workerTabIds = [...tabIds];
  await queueCheckpointWrite();
}

async function checkpointCompletedResult(result) {
  if (!activeScanCheckpoint) return;
  const i = activeScanCheckpoint.completedResults.findIndex((r) => r.url === result.url);
  if (i >= 0) activeScanCheckpoint.completedResults[i] = result;
  else activeScanCheckpoint.completedResults.push(result);
  await queueCheckpointWrite();
}

async function clearScanCheckpoint() {
  await checkpointWrite.catch(() => {});
  activeScanCheckpoint = null;
  await chrome.storage.local.remove(ACTIVE_SCAN_KEY);
}

/**
 * SW/浏览器异常退出后的恢复策略：不盲目续跑可能已失效的标签和 Promise，
 * 而是关闭残留工作标签，把持久化的已完成结果落成部分报告（重扫则合并），
 * 让界面从“永远扫描中”恢复为可继续操作的确定状态。
 */
async function recoverInterruptedScan() {
  try {
    const data = await chrome.storage.local.get(ACTIVE_SCAN_KEY);
    const checkpoint = data[ACTIVE_SCAN_KEY];
    if (!checkpoint) {
      await refreshChapterUpdateBadge();
      return;
    }

    for (const tabId of (checkpoint.workerTabIds || [])) {
      try { await chrome.tabs.remove(tabId); } catch (e) { /* 标签已不存在 */ }
    }

    scanState.startTime = checkpoint.startTime || Date.now();
    scanState.total = checkpoint.total || 0;
    scanState.progress = checkpoint.progress || 0;
    scanState.currentBookmark = checkpoint.currentBookmark || '';
    const completed = await restoreCache(checkpoint.completedResults || []);

    if (checkpoint.mode === 'rescan') {
      const tree = await chrome.bookmarks.getTree();
      await mergeRescanResults(new Map(completed.filter((r) => r && r.url).map((r) => [r.url, r])), tree);
    } else {
      await finalizePartialReport(completed, scanState.startTime);
    }
    console.warn('[Bookmark Radar] 检测到上次扫描异常中断，已恢复部分结果');
  } catch (error) {
    console.error('[Bookmark Radar] 恢复中断扫描失败:', error);
  } finally {
    await closeParser();
    scanState.isScanning = false;
    scanState.shouldStop = false;
    await clearScanCheckpoint();
    await refreshChapterUpdateBadge();
  }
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
function sendProgressUpdate() {
  // 扫描已停止/结束后不再发送进度，避免残留 worker 覆盖 UI
  if (!scanState.isScanning) return;

  // 工具栏角标显示扫描百分比
  const pct = scanState.total > 0 ? Math.round((scanState.progress / scanState.total) * 100) : 0;
  chrome.action.setBadgeText({ text: `${pct}%` });

  chrome.runtime.sendMessage({
    type: 'scanProgress',
    progress: scanState.progress,
    total: scanState.total,
    currentBookmark: scanState.currentBookmark,
  }).catch(() => {
    // popup 可能已关闭，忽略
  });
}

/**
 * 向 popup 发送扫描完成通知
 */
function notifyScanComplete() {
  chrome.runtime.sendMessage({
    type: 'scanComplete',
    results: scanState.results,
  }).catch(() => {
    // popup 可能已关闭，忽略
  });
}

/**
 * 向 popup 发送扫描错误通知
 */
function notifyScanError(message) {
  chrome.runtime.sendMessage({
    type: 'scanError',
    error: message,
  }).catch(() => {
    // popup 可能已关闭，忽略
  });
}

/**
 * 创建工作标签页并收进折叠标签组（失败时降级为无组模式）
 */
async function createWorkerTabs(count) {
  const workerTabs = [];
  if (count <= 0) return workerTabs;

  const tabIds = [];
  for (let i = 0; i < count; i++) {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    workerTabs.push({ id: tab.id, index: i });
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

  return workerTabs;
}

/**
 * 并发扫描队列（全量扫描与条目级重扫共用）：
 * 工作标签 + 标签组、轮询分队、进度角标、停止/标签关闭处理、
 * 缓存写入（单一规则 isCacheable）与请求间隔均只在此实现一份
 * @param {Array} bookmarks 待扫书签
 * @param {Object} opts { concurrency, onResult }
 * @returns {Promise<{results: Map, interrupted: string|null}>}
 *   results: url -> result；interrupted: 'SCAN_STOPPED' | 'TAB_CLOSED' | null
 */
async function runScanQueue(bookmarks, { concurrency, onResult, cache }) {
  if (!bookmarks.length) return { results: new Map(), interrupted: null };
  cache = cache || await loadScanCache();
  const copies = new Map();
  for (const bm of bookmarks) copies.set(bm.url, (copies.get(bm.url) || 0) + 1);
  bookmarks = [...new Map(bookmarks.map(bm => [bm.url, bm])).values()];
  const { backupHosts = '' } = await chrome.storage.local.get('backupHosts');
  const hosts = parseBackupHosts(backupHosts) || new Map();
  const groups = new Map();
  for (const bm of bookmarks) {
    const host = new URL(bm.url).hostname;
    if (!groups.has(host)) groups.set(host, []);
    groups.get(host).push(bm);
  }
  const workerCount = Math.min(concurrency, groups.size);
  const workerTabs = await createWorkerTabs(workerCount);
  await setCheckpointWorkerTabs(workerTabs.map((worker) => worker.id));
  const results = new Map();
  let interrupted = null;

  try {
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
        await setCheckpointWorkerTabs(workerTabs.map(tab => tab.id));
        try { await chrome.tabs.ungroup(oldId); } catch { /* 标签未分组或已关闭 */ }
        return worker.id;
      }
      for (const queue of queues) {
        for (const bookmark of queue) {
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
          if (onResult) await onResult(result);
          await checkpointCompletedResult(result);

          // 请求间隔
          await delay(300);
        }
      }
    }).map(task => task.catch(error => { workerError ||= error; }));

    // 等待在途检查结束后再写缓存，其他队列不再领取新书签。
    await Promise.all(workerPromises);
    if (workerError) throw workerError;
  } catch (error) {
    if (error.message === 'SCAN_STOPPED' || error.message === 'TAB_CLOSED') {
      interrupted = error.message;
    } else {
      throw error;
    }
  } finally {
    // 关闭所有工作标签
    for (const worker of workerTabs) {
      try {
        await chrome.tabs.remove(worker.id);
      } catch (e) {
        // 标签可能已被手动关闭
      }
    }
    await cache.flush();
  }

  return { results, interrupted };
}

/**
 * 主扫描流程
 * @param {number} concurrency - 并发标签页数
 */
async function startScan(concurrency, force, humanVerify, timeoutSec) {
  scanState.isScanning = true;
  scanState.shouldStop = false;
  humanVerifyEnabled = !!humanVerify;
  loadTimeoutMs = clampTimeoutSec(timeoutSec);
  scanState.results = [];
  scanState.startTime = Date.now();

  // 角标样式
  chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
  chrome.action.setBadgeText({ text: '0%' });

  try {
    await beginScanCheckpoint('full');

    // 获取所有书签
    const tree = await chrome.bookmarks.getTree();
    const bookmarks = flattenBookmarks(tree);

    // 同时分析清理项（重复书签、空文件夹）
    const duplicates = findDuplicates(tree);
    const emptyFolders = findEmptyFolders(tree);

    scanState.total = bookmarks.length;
    scanState.progress = 0;
    await queueCheckpointWrite();
    sendProgressUpdate();

    // 强制扫描仍读取目录历史，但不跳过任何书签。
    const cache = await loadScanCache();
    const cacheMap = force ? {} : { ...cache.resultCache };
    console.log(`[Bookmark Radar] 缓存命中: ${Object.keys(cacheMap).length}, 并发数: ${concurrency}${force ? '（强制重扫）' : ''}`);

    // 分离缓存和未缓存书签
    const uncachedBookmarks = bookmarks.filter((b) => !cacheMap[cacheKey(b.url)]);

    // 缓存跳过的书签直接计入进度，避免进度条卡住
    scanState.progress = bookmarks.length - uncachedBookmarks.length;
    await queueCheckpointWrite();
    sendProgressUpdate();

    // 内存累积本次已完成结果：目录结果不进缓存，中断后
    // 部分报告靠它补齐，避免停止扫描丢失目录条目
    const completed = [];
    const { results: workerResults, interrupted } = await runScanQueue(uncachedBookmarks, {
      concurrency,
      cache,
      onResult: (r) => completed.push(r),
    });

    if (interrupted === 'SCAN_STOPPED') {
      console.log('[Bookmark Radar] 扫描已手动停止');
      await finalizePartialReport(completed);
      return;
    }
    if (interrupted === 'TAB_CLOSED') {
      console.warn('[Bookmark Radar] 扫描中断：标签页被关闭');
      await finalizePartialReport(completed);
      notifyScanError(t('tabClosedError'));
      return;
    }

    // 按原始顺序组装结果（缓存 + 新扫描）
    for (const bookmark of bookmarks) {
      const cached = cacheMap[cacheKey(bookmark.url)];
      if (cached) {
        scanState.results.push(forBookmark(cached.result, bookmark));
      } else if (workerResults.has(bookmark.url)) {
        scanState.results.push(forBookmark(workerResults.get(bookmark.url), bookmark));
      } else {
        scanState.results.push({
          bookmarkId: bookmark.id, bookmarkName: bookmark.title, url: bookmark.url,
          pageTitle: '', isDirectory: false, lastChapter: null,
          status: 'error', message: t('unknownError'),
        });
      }
    }

    // 章节变更对比：与上次快照比较，标记有更新的目录条目
    const oldSnapshotData = await chrome.storage.local.get('chapterSnapshot');
    const oldSnapshot = oldSnapshotData.chapterSnapshot || {};
    const { results: markedResults, snapshot: newSnapshot } = buildChapterSnapshot(scanState.results, oldSnapshot);

    // 构建并保存报告数据
    const reportData = buildReportData(markedResults, {
      startTime: scanState.startTime,
      total: scanState.total,
      duplicates,
      emptyFolders,
    });
    await chrome.storage.local.set({ scanResults: reportData, chapterSnapshot: newSnapshot });
    notifyScanComplete();
  } catch (error) {
    console.error('[Bookmark Radar] 扫描过程出错:', error);
    const completed = activeScanCheckpoint ? activeScanCheckpoint.completedResults : [];
    await finalizePartialReport(completed, scanState.startTime);
    notifyScanError(error.message || t('unknownError'));
  } finally {
    await closeParser();
    scanState.isScanning = false;
    await clearScanCheckpoint();
    // 角标切换为章节更新数（无更新时清空）
    await refreshChapterUpdateBadge();
  }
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
    if (old && old.lastChapter && old.lastChapter !== r.lastChapter) {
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
async function updateSnapshotForRescan(newResults) {
  const data = await chrome.storage.local.get('chapterSnapshot');
  const snapshot = data.chapterSnapshot || {};
  let snapshotChanged = false;

  for (const [url, result] of newResults) {
    if (!hasChapter(result)) continue;
    const key = cacheKey(url);
    const old = snapshot[key];
    if (old && old.lastChapter && old.lastChapter !== result.lastChapter) {
      result.chapterChanged = true;
      result.previousChapter = old.lastChapter;
    }
    snapshot[key] = { lastChapter: result.lastChapter, updatedAt: Date.now() };
    snapshotChanged = true;
  }

  if (snapshotChanged) {
    await chrome.storage.local.set({ chapterSnapshot: snapshot });
  }
}

/**
 * 重扫指定书签（忽略缓存，用于纠正误判条目）
 * 复用统一调度与 checkBookmark 流程，新结果写回缓存并合并进现有报告
 * @param {string[]} urls - 勾选的书签 URL
 * @param {number} concurrency - 并发标签页数
 * @param {number} timeoutSec - 页面加载超时秒数
 * @param {boolean} humanVerify - 真人验证模式（验证页临时前台激活）
 */
async function rescanUrls(urls, concurrency, timeoutSec, humanVerify) {
  const uniqueUrls = Array.from(new Set(urls));
  if (uniqueUrls.length === 0) return { success: false };

  humanVerifyEnabled = !!humanVerify;
  loadTimeoutMs = clampTimeoutSec(timeoutSec);

  scanState.isScanning = true;
  scanState.shouldStop = false;
  scanState.results = [];
  scanState.startTime = Date.now();
  chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
  chrome.action.setBadgeText({ text: '0%' });

  let tree = null;

  try {
    await beginScanCheckpoint('rescan');

    tree = await chrome.bookmarks.getTree();
    const urlMap = new Map();
    for (const bm of flattenBookmarks(tree)) {
      if (!urlMap.has(bm.url)) urlMap.set(bm.url, bm);
    }
    const targets = uniqueUrls.map((u) => urlMap.get(u)).filter(Boolean);

    scanState.total = targets.length;
    scanState.progress = 0;
    await queueCheckpointWrite();
    sendProgressUpdate();

    const { results: newResults, interrupted } = await runScanQueue(targets, {
      concurrency: concurrency || DEFAULT_CONCURRENCY,
    });

    if (interrupted === 'SCAN_STOPPED') {
      console.log('[Bookmark Radar] 重扫已手动停止');
      await mergeRescanResults(newResults, tree); // 保留已完成条目
      notifyScanComplete();
      return { success: false, stopped: true };
    }
    if (interrupted === 'TAB_CLOSED') {
      console.warn('[Bookmark Radar] 重扫中断：标签页被关闭');
      await mergeRescanResults(newResults, tree);
      notifyScanComplete();
      notifyScanError(t('tabClosedError'));
      return { success: false };
    }

    // 新结果合并进现有报告
    await mergeRescanResults(newResults, tree);
    notifyScanComplete();
    return { success: true };
  } catch (error) {
    console.error('[Bookmark Radar] 重扫出错:', error);
    const completed = activeScanCheckpoint ? activeScanCheckpoint.completedResults : [];
    await mergeRescanResults(new Map(completed.filter((r) => r && r.url).map((r) => [r.url, r])), tree);
    notifyScanError(error.message || t('unknownError'));
    return { success: false };
  } finally {
    await closeParser();
    scanState.isScanning = false;
    await clearScanCheckpoint();
    // 角标切换为章节更新数（重扫可能使部分条目更新标记消失，数字随之减少）
    await refreshChapterUpdateBadge();
  }
}
