// background/report-store.js
// 报告数据的组装与存储：摘要统计、报告构建、删除修剪、重扫合并、
// 中断时的部分报告。死链状态清单与构建逻辑只在本文件维护一份。

/**
 * 根据报告数据刷新工具栏角标：显示章节有更新的书签数量。
 * 绿色数字角标，超过 99 显示 99+；无报告或数量为 0 时清空角标。
 * 扫描进行中显示的是蓝色进度百分比角标，此时跳过避免覆盖。
 * 本函数是扫描结束后角标状态的唯一写入口（进度角标由 scan-runner 维护）。
 */
async function refreshChapterUpdateBadge() {
  if (scanState.isScanning) return;
  const data = await chrome.storage.local.get('scanResults');
  const results = (data.scanResults && data.scanResults.results) || [];
  const count = results.filter((r) => r.chapterChanged).length;
  if (count > 0) {
    chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
    chrome.action.setBadgeText({ text: count > 99 ? '99+' : String(count) });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

/**
 * 构建摘要统计
 */
function buildSummary(results) {
  const summary = {
    total: results.length,
    historyCount: 0,
    success: 0,
    successWithDirectory: 0,
    networkError: 0,
    accessError: 0,
    serverError: 0,
    timeout: 0,
    parseError: 0,
    cfChallenge: 0,
    httpConfirm: 0,
  };

  for (const r of results) {
    if (r.history) { summary.historyCount++; continue; }
    switch (r.status) {
      case 'success':
        summary.success++;
        if (r.isDirectory) summary.successWithDirectory++;
        break;
      case 'network_error':
        summary.networkError++;
        break;
      case 'access_denied':
      case 'not_found':
        summary.accessError++;
        break;
      case 'server_error':
        summary.serverError++;
        break;
      case 'timeout':
        summary.timeout++;
        break;
      case 'parse_error':
      case 'error':
        summary.parseError++;
        break;
      case 'http_confirm':
        summary.httpConfirm++;
        break;
      case 'cf_challenge':
        summary.cfChallenge++;
        break;
    }
  }

  return summary;
}

/**
 * 构建清理项（死链 / 超时 / 重复 / 空文件夹）
 */
function buildCleanup(results, duplicates, emptyFolders) {
  return {
    deadLinks: results.filter(r => cleanupCategory(r) === 'deadLinks'),
    unavailable: results.filter(r => cleanupCategory(r) === 'unavailable'),
    historyIssues: results.filter(r => cleanupCategory(r) === 'historyIssues'),
    timeouts: results.filter(r => cleanupCategory(r) === 'timeouts'),
    duplicates: duplicates || [],
    emptyFolders: emptyFolders || [],
  };
}

/**
 * 构建完整报告数据
 * @param {Array} results 结果条目
 * @param {Object} opts { startTime, total, duplicates, emptyFolders, partial }
 */
function buildReportData(results, opts) {
  const data = {
    timestamp: new Date().toISOString(),
    duration: Date.now() - (opts.startTime || Date.now()),
    total: opts.total != null ? opts.total : results.length,
    results,
    summary: buildSummary(results),
    cleanup: buildCleanup(results, opts.duplicates, opts.emptyFolders),
  };
  if (opts.partial) data.partial = true; // 标记为部分结果
  return data;
}

/**
 * 删除书签后同步修剪存储中的报告：移除对应结果条目，
 * 重建摘要与清理列表，并清除对应 URL 的扫描缓存。
 * 不做这一步的话，报告页刷新后已删除的书签会重新出现。
 */
async function pruneScanResults(ids) {
  const idSet = new Set(ids);
  const data = await chrome.storage.local.get(['scanResults', 'resultCache', 'directoryCache']);
  const scanResults = data.scanResults;
  if (!scanResults || !Array.isArray(scanResults.results)) return;

  const removed = scanResults.results.filter((r) => idSet.has(r.bookmarkId));

  const results = scanResults.results.filter((r) => !idSet.has(r.bookmarkId));
  scanResults.results = results;
  scanResults.total = scanResults.partial ? Math.max(results.length, scanResults.total - removed.length) : results.length;
  scanResults.summary = buildSummary(results);

  // 清理列表同步：重复组删到只剩 1 份时不再算重复
  const cleanup = scanResults.cleanup || {};
  cleanup.duplicates = (cleanup.duplicates || [])
    .map((g) => g.filter((bm) => !idSet.has(bm.id)))
    .filter((g) => g.length > 1);
  cleanup.emptyFolders = (cleanup.emptyFolders || []).filter((f) => !idSet.has(f.id));
  scanResults.cleanup = buildCleanup(results, cleanup.duplicates, cleanup.emptyFolders);

  const updates = { scanResults };

  const remaining = new Set(results.map(r => r.url));
  const { chapterSnapshot = {} } = await chrome.storage.local.get('chapterSnapshot');
  for (const r of removed) {
    if (!r.url || remaining.has(r.url)) continue;
    for (const name of ['resultCache', 'directoryCache']) {
      const cache = data[name] || {};
      for (const key of [r.url, r.url.replace(/\/+$/, '')]) {
        if (cache[key]?.result?.url === r.url) {
          delete cache[key];
          updates[name] = cache;
        }
      }
    }
    delete chapterSnapshot[r.url];
  }
  updates.chapterSnapshot = chapterSnapshot;
  await chrome.storage.local.set(updates);

  // 已删条目可能包含章节更新项，同步刷新角标数字
  await refreshChapterUpdateBadge();
}

/**
 * 把重扫结果替换进 scanResults 对应 URL，重建 summary/cleanup
 */
async function mergeRescanResults(newResults, tree, jobId) {
  if (newResults.size === 0) return;
  const data = await chrome.storage.local.get('scanResults');
  const old = data.scanResults;
  if (!old) return;

  const chapterSnapshot = await snapshotForRescan(newResults);
  // 按书签 ID 保留副本，跳过扫描前已删除或改址的旧条目。
  const bookmarks = flattenBookmarks(tree);
  const oldById = new Map(old.results.map(r => [r.bookmarkId, r]));
  const results = [];
  for (const bm of bookmarks) {
    const previous = oldById.get(bm.id);
    const result = newResults.get(bm.url) || (previous?.url === bm.url && previous);
    if (result) results.push(forBookmark(result, bm));
  }

  const reportData = {
    ...old,
    timestamp: new Date().toISOString(),
    results,
    summary: buildSummary(results),
    total: bookmarks.length,
    partial: !!old.partial || results.length < bookmarks.length,
    cleanup: buildCleanup(results, findDuplicates(tree), findEmptyFolders(tree)),
  };
  await chrome.storage.local.set({ scanResults: reportData, chapterSnapshot, savedScanJob: jobId });
}

// 优先使用本轮结果，未扫描的书签从两类缓存补齐。
async function finalizePartialReport(byUrl, startTime, jobId, cache) {
  const tree = await chrome.bookmarks.getTree();
  const bookmarks = flattenBookmarks(tree);
  const duplicates = findDuplicates(tree);
  const emptyFolders = findEmptyFolders(tree);

  cache ||= await loadScanCache();
  const results = [];
  for (const bookmark of bookmarks) {
    const finished = byUrl.get(bookmark.url);
    if (finished) {
      results.push(forBookmark(finished, bookmark));
      continue;
    }
    const fallback = cachedFallback(cache, bookmark);
    if (fallback) results.push(fallback);
  }

  const reportData = buildReportData(results, {
    startTime,
    total: bookmarks.length,
    duplicates,
    emptyFolders,
    partial: true,
  });

  await chrome.storage.local.set({ scanResults: reportData, savedScanJob: jobId });
}

// 取消保护保留本次报告，下一次扫描重新判定。
async function releaseDirectory(url) {
  const { directoryCache, resultCache } = await loadScanCache();
  const { scanResults, chapterSnapshot = {} } = await chrome.storage.local.get(['scanResults', 'chapterSnapshot']);
  if (!scanResults) return;
  delete directoryCache[url];
  delete resultCache[url];
  delete chapterSnapshot[url];
  for (const r of scanResults.results) {
    if (r.url === url) r.protectionReleased = true;
  }
  await chrome.storage.local.set({ directoryCache, resultCache, chapterSnapshot, scanResults });
}
