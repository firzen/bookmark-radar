// background/service-worker.js
// 入口：消息路由与全局配置。
// 单项检查管道见 checker.js，并发调度见 scan-runner.js，
// 报告存储见 report-store.js，分类规则见 shared/classifier.js

importScripts(
  '../shared/i18n.js',
  '../shared/classifier.js',
  '../shared/backup-hosts.js',
  'static-parser.js',
  'cache-store.js',
  'report-store.js',
  'checker.js',
  'scan-retry.js',
  'scan-runner.js'
);

const DEFAULT_CONCURRENCY = 1; // 默认并发数

let humanVerifyEnabled = false; // 真人验证模式：验证页临时前台激活
let loadTimeoutMs = 30000; // 页面加载超时（默认 30 秒，popup 可配置）

let scanState = {
  isScanning: false,
  shouldStop: false,
  progress: 0,
  total: 0,
  currentBookmark: '',
  cacheHits: 0,
  startTime: null,
};

// SW 意外终止或浏览器退出后，从持久化检查点生成部分报告并清理残留工作标签。
// 所有消息先等待该恢复流程，避免恢复与新扫描并发写入同一份报告。
let recoveryFailed = false;
const scanRuntimeReady = recoverInterruptedScan().catch(error => {
  recoveryFailed = true;
  console.error(error);
});

// 超时秒数钳制：限制在 5~300 秒，非法值回退 30 秒，返回毫秒
function clampTimeoutSec(timeoutSec) {
  const sec = parseInt(timeoutSec, 10);
  return (Number.isFinite(sec) && sec >= 5 ? Math.min(sec, 300) : 30) * 1000;
}

// 只在一次扫描 Promise 存续期间调用轻量扩展 API，防止 MV3 在长任务中间
// 因 30 秒空闲回收 SW。扫描结束立即清除，不做永久后台常驻。
function keepAliveUntil(promise) {
  const ping = () => chrome.runtime.getPlatformInfo().catch(() => {});
  ping();
  const timer = setInterval(ping, 20 * 1000);
  return Promise.resolve(promise).finally(() => clearInterval(timer));
}

function launchScan(promise) {
  keepAliveUntil(promise).catch((error) => {
    console.error('[Bookmark Radar] 扫描任务未处理异常:', error);
  });
}

// 监听来自 popup / 报告页的消息。统一等待启动恢复完成，并保持消息通道到
// sendResponse 调用为止；真正的扫描任务立即确认启动，不让消息事件悬挂数分钟。
let editingReport = false;
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target === 'directoryParser') return;
  scanRuntimeReady.then(async () => {
    if (['startScan', 'rescanBookmarks'].includes(message.action)) {
      if (editingReport || scanState.isScanning) {
        sendResponse({ error: t(editingReport ? 'reportBusy' : 'scanRunning') });
        return;
      }
      const urls = message.action === 'rescanBookmarks' ? new Set(message.urls) : null;
      if (urls && !urls.size) throw new Error(t('deleteChanged'));
      launchScan(runScan({ ...message, urls }));
      sendResponse({ started: true });
    } else if (message.action === 'getScanStatus') {
      sendResponse({ ...scanState });
    } else if (message.action === 'getResults') {
      const data = await chrome.storage.local.get('scanResults');
      const report = data.scanResults;
      if (!report) return sendResponse(null);
      const chapters = report.results.filter(r => r.history || (r.status === 'success' && r.isDirectory))
        .map(({ url, bookmarkName, lastChapter, history, status, message, attemptedAt, chapterChanged, previousChapter }) =>
          ({ url, bookmarkName, lastChapter, history, status, message, attemptedAt, chapterChanged, previousChapter }));
      sendResponse({ chapters, count: report.results.length, total: report.total, partial: report.partial,
        summary: report.summary, dead: report.cleanup?.deadLinks?.length || 0 });
    } else if (['deleteBookmarks', 'releaseDirectory'].includes(message.action)) {
      if (scanState.isScanning || editingReport) {
        sendResponse({ error: t(scanState.isScanning ? 'scanRunning' : 'reportBusy') });
        return;
      }
      editingReport = true;
      try {
        if (message.action === 'releaseDirectory') {
          await releaseDirectory(message.url);
        } else {
          if (!Array.isArray(message.items)) throw new Error(t('deleteChanged'));
          const result = await deleteBookmarks(message.items);
          const removed = [...result.deleted, ...result.missing];
          try {
            if (removed.length) await pruneScanResults(removed);
          } catch (error) {
            result.syncError = error.message || t('unknownError');
          }
          sendResponse(result);
          return;
        }
        sendResponse({ success: true });
      } finally {
        editingReport = false;
      }
    } else if (message.action === 'stopScan') {
      scanState.shouldStop = true;
      for (const stop of scanStops) stop();
      sendResponse({ stopped: true });
    } else {
      sendResponse(undefined);
    }
  }).catch((err) => {
    console.error('[Bookmark Radar] 消息处理失败:', err);
    sendResponse({ error: err.message || t('unknownError') });
  });
  return true;
});
