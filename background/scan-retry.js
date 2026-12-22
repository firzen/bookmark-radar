// 每轮扫描共用主机队列。备用地址和原地址共用同一把锁，切换前先释放。
function createScanChecker(hosts, cancelled) {
  const tails = new Map();
  async function checkOnce(bookmark, tabId) {
    const host = new URL(bookmark.url).hostname;
    const previous = tails.get(host);
    let release;
    const turn = new Promise(resolve => { release = resolve; });
    tails.set(host, turn);
    try {
      if (previous) await previous;
      if (cancelled()) throw new Error('SCAN_STOPPED');
      if (!(await isTabAlive(tabId))) throw new Error('TAB_CLOSED');
      return await checkBookmark(bookmark, tabId);
    } finally {
      release();
      if (tails.get(host) === turn) tails.delete(host);
    }
  }

  return async (bookmark, tabId) => {
    let result = await checkOnce(bookmark, tabId);
    let retries = 0;
    for (const seconds of [2, 5, 10]) {
      if (!shouldRetryScan(result)) break;
      scanState.currentBookmark = t('retryProgress', [bookmark.title, String(seconds)]);
      sendProgressUpdate();
      for (let i = 0; i < seconds * 5; i++) {
        if (cancelled()) throw new Error('SCAN_STOPPED');
        await delay(200);
      }
      result = await checkOnce(bookmark, tabId);
      retries++;
    }
    if (!shouldRetryScan(result)) return result;

    result.message = t('retryFailed', [result.message || t('unknownError'), String(retries)]);
    const url = backupAddress(bookmark.url, hosts);
    if (!url) return result;
    const alternate = await checkOnce({ ...bookmark, url }, tabId);
    const host = new URL(url).hostname;
    // 备用站没有章节时，不能用普通网页或 404 覆盖原站的故障。
    if (hasChapter(alternate)) {
      return { ...alternate, url: bookmark.url, backupHost: host };
    }
    result.message = t('backupFailed', [result.message, host, alternate.message || t('unknownError')]);
    return result;
  };
}
