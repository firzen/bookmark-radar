// 同一轮扫描的并发任务共用一个离屏文档。SW 重启后也可以复用已有文档。
const parserPath = 'offscreen/parser.html';
let parserReady;

async function openParser() {
  const url = chrome.runtime.getURL(parserPath);
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (clients.some(client => client.url === url)) return;
  await chrome.offscreen.createDocument({
    url: parserPath,
    reasons: ['DOM_PARSER'],
    justification: t('parserPurpose'),
  });
}

async function parseStaticDirectory(html, url) {
  if (!chrome.offscreen || !html || scanState.shouldStop) return null;
  let timer;
  try {
    parserReady ||= openParser();
    const response = parserReady.then(() =>
      chrome.runtime.sendMessage({ target: 'directoryParser', html, url }));
    return await Promise.race([
      response,
      new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.min(5000, loadTimeoutMs)); }),
    ]);
  } catch {
    // 创建失败、页面关闭或响应过大时交给真实标签页。
    parserReady = undefined;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function closeParser() {
  if (!chrome.offscreen) return;
  parserReady = undefined;
  try {
    if (!chrome.offscreen.hasDocument || await chrome.offscreen.hasDocument()) {
      await chrome.offscreen.closeDocument();
    }
  } catch {
    // 浏览器已回收文档或本轮没有创建文档。
  }
}
