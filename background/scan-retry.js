// 每轮扫描共用主机队列。备用地址和原地址共用同一把锁，切换前先释放。
function createScanChecker(hosts, cancelled) {
  const tails = new Map();
  async function checkOnce(bookmark, tabId, record) {
    const host = new URL(bookmark.url).hostname;
    const previous = tails.get(host);
    let release;
    const turn = new Promise(resolve => { release = resolve; });
    tails.set(host, turn);
    try {
      if (previous) await previous;
      if (cancelled()) throw new Error('SCAN_STOPPED');
      if (!(await isTabAlive(tabId))) throw new Error('TAB_CLOSED');
      return await checkBookmark(bookmark, tabId, record);
    } finally {
      release();
      if (tails.get(host) === turn) tails.delete(host);
    }
  }

  return async (bookmark, tabId, retain = async () => tabId) => {
    const attempts = [];
    async function visit(target, backup = false) {
      const result = await checkOnce(target, tabId, entry => attempts.push({ ...entry, backup }));
      if (!cancelled() && result.status === 'cf_challenge') {
        tabId = await retain(new URL(target.url).hostname);
      }
      return { ...result, attempts };
    }
    let result = await visit(bookmark);
    let retries = 0;
    for (const seconds of [2, 5, 10]) {
      if (!shouldRetryScan(result)) break;
      scanState.currentBookmark = t('retryProgress', [bookmark.title, String(seconds)]);
      sendProgressUpdate();
      for (let i = 0; i < seconds * 5; i++) {
        if (cancelled()) throw new Error('SCAN_STOPPED');
        await delay(200);
      }
      result = await visit(bookmark);
      retries++;
    }
    if (!canTryBackup(result)) return result;

    if (retries) result.message = t('retryFailed', [result.message || t('unknownError'), String(retries)]);
    const url = backupAddress(bookmark.url, hosts);
    if (!url) return result;
    const alternate = await visit({ ...bookmark, url }, true);
    const host = new URL(url).hostname;
    // 备用站没有章节时，不能用普通网页或 404 覆盖原站的故障。
    if (hasChapter(alternate)) {
      return { ...alternate, url: bookmark.url, backupHost: host };
    }
    result.message = t('backupFailed', [result.message, host, alternate.message || t('unknownError')]);
    return result;
  };
}
