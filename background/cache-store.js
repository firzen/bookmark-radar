// 每次扫描共用一个实例。旧缓存从结果中的原始网址恢复键。
async function loadScanCache() {
  const data = await chrome.storage.local.get(['resultCache', 'directoryCache', 'chapterSnapshot']);
  const directoryCache = {};
  const resultCache = {};
  const now = Date.now();
  let dirty = false;
  const snapshot = data.chapterSnapshot || {};
  for (const [url, entry] of Object.entries(snapshot)) {
    if (isArchiveDate(entry?.lastChapter)) {
      delete snapshot[url];
      dirty = true;
    }
  }
  function collect(source, target, valid) {
    for (const [key, entry] of Object.entries(source || {})) {
      const url = entry?.result?.url;
      if (!url || !valid(entry) || target[url]?.checkedAt >= entry.checkedAt) {
        dirty = true;
        continue;
      }
      if (key !== url || target[url]) dirty = true;
      target[url] = entry;
    }
  }
  collect(data.directoryCache, directoryCache, e => hasChapter(e.result));
  collect(data.resultCache, resultCache, e => !directoryCache[e.result.url] &&
    isCacheable(e.result) && !isChallengeTitle(e.result.pageTitle) &&
    now - e.checkedAt < cacheLifetime(e.result));
  if (dirty) {
    const updates = { resultCache, directoryCache, chapterSnapshot: snapshot };
    // 旧快照键会去掉末尾斜杠。原始 URL 只从对应目录记录恢复。
    for (const [key, entry] of Object.entries(data.directoryCache || {})) {
      const url = entry?.result?.url;
      if (!url || key === url || directoryCache[url] !== entry) continue;
      if (snapshot[key] && !snapshot[url]) snapshot[url] = snapshot[key];
      if (!directoryCache[key]) delete snapshot[key];
    }
    await chrome.storage.local.set(updates);
  }

  let count = 0;
  let timer;
  let writes = Promise.resolve();
  const changed = new Set();
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!count) return writes;
    const batch = {};
    if (changed.has('resultCache')) batch.resultCache = { ...resultCache };
    if (changed.has('directoryCache')) batch.directoryCache = { ...directoryCache };
    changed.clear();
    count = 0;
    writes = writes.then(() => chrome.storage.local.set(batch));
    return writes;
  }

  function apply(raw) {
    const key = cacheKey(raw.url);
    const time = raw.attemptedAt || Date.now();
    const previous = directoryCache[key];
    let result = { ...raw, attemptedAt: time };
    if (resultCache[key]) {
      delete resultCache[key];
      changed.add('resultCache');
    }
    if (hasChapter(raw)) {
      directoryCache[key] = { result: { ...result }, checkedAt: time, lastAttemptAt: time,
        lastAttemptStatus: raw.status, consecutiveFailures: 0 };
      changed.add('directoryCache');
    } else if (previous) {
      const entry = { ...previous, lastAttemptAt: time, lastAttemptStatus: raw.status,
        lastAttemptMessage: raw.message || '', consecutiveFailures: (previous.consecutiveFailures || 0) + 1 };
      directoryCache[key] = entry;
      changed.add('directoryCache');
      result = withHistory(result, entry);
    } else if (isCacheable(raw)) {
      resultCache[key] = { result, checkedAt: time };
      changed.add('resultCache');
    }
    if (changed.size && ++count >= 10) flush().catch(console.error);
    else if (count && !timer) timer = setTimeout(() => flush().catch(console.error), 3000);
    return result;
  }

  return { resultCache, directoryCache, apply, flush };
}

function withHistory(raw, entry) {
  return { ...raw, isDirectory: true, lastChapter: entry.result.lastChapter,
    pageTitle: entry.result.pageTitle, backupHost: entry.result.backupHost, chapterChanged: false,
    history: { checkedAt: entry.checkedAt, failures: entry.consecutiveFailures } };
}

function forBookmark(result, bm) {
  return { ...result, bookmarkId: bm.id, bookmarkName: bm.title, url: bm.url };
}

function cachedFallback(cache, bm) {
  const entry = cache.directoryCache[bm.url];
  if (entry?.consecutiveFailures) {
    return withHistory(forBookmark({ status: entry.lastAttemptStatus, message: entry.lastAttemptMessage,
      attemptedAt: entry.lastAttemptAt }, bm), entry);
  }
  const saved = entry || cache.resultCache[bm.url];
  return saved && forBookmark(saved.result, bm);
}

// 检查点可能比最近一次批量写入更新。按时间判定，避免重复累计失败。
async function restoreCache(completed) {
  const cache = await loadScanCache();
  const restored = completed.map(r => {
    const old = cache.directoryCache[r.url];
    if (r.attemptedAt && old?.lastAttemptAt >= r.attemptedAt) return r;
    if (r.history) return cache.apply({ ...r, isDirectory: false, lastChapter: null, history: undefined });
    return cache.apply(r);
  });
  await cache.flush();
  return restored;
}
