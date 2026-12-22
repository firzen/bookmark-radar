// 只分析分离的文档，不把远程 HTML 插入扩展页面。翻译由 Service Worker 完成。
function parseDirectory(html, url) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const base = doc.querySelector('base[href]') || doc.createElement('base');
  base.href = new URL(base.getAttribute('href') || '', url).href;
  doc.head.prepend(base);
  const result = analyzeBookmarkDocument(doc, url, key => key);
  if (!hasChapter(result)) return null;
  return { title: result.title, lastChapter: result.lastChapter };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.target !== 'directoryParser' || sender.id !== chrome.runtime.id || sender.tab) return;
  try {
    respond(parseDirectory(message.html, message.url));
  } catch {
    respond(null);
  }
});
