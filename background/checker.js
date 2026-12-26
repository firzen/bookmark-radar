// background/checker.js
// 单个书签的检查管道：静态抓取 → 标签页导航 → 注入提取 → 验证重试 →
// 兜底决策表。各阶段产出归一化结果，阶段之间不互相嵌套。
// 依赖全局：loadTimeoutMs / humanVerifyEnabled（service-worker 定义），
// shared/i18n.js 与 shared/classifier.js 中的函数。

// 停止时立即结束当前等待，正常结束时移除回调和定时器。
function waitForScan(ms, task) {
  if (scanState.shouldStop) return Promise.resolve(null);
  let stop, timer;
  const timeout = new Promise(resolve => {
    stop = () => resolve(null);
    scanStops.add(stop);
    timer = setTimeout(stop, ms);
  });
  return (task ? Promise.race([task(), timeout]) : timeout).finally(() => {
    clearTimeout(timer);
    scanStops.delete(stop);
  });
}

const delay = ms => waitForScan(ms);

/**
 * 构造真实浏览器 UA。SW 默认 UA 含 ServiceWorker 字样、且缺少 Chrome 版本号
 * 特征，会被 CDN 反爬（如腾讯 EdgeOne 返回 567）直接拦截，
 * 导致 http 跳转预解析拿不到 301 Location、静态抓取被拒
 */
function browserLikeUserAgent() {
  const ua = navigator.userAgent;
  if (/Chrome\/\d/.test(ua)) return ua.replace(/ServiceWorker/g, '');
  return 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
}

// 每次导航拥有独立的文档身份。监听器保留到管道结束，以跟踪验证页刷新。
const scanDocuments = new Map();

function releaseScanDocument(tabId) {
  const state = scanDocuments.get(tabId);
  if (!state) return;
  chrome.webNavigation.onBeforeNavigate.removeListener(state.before);
  chrome.webNavigation.onCommitted.removeListener(state.commit);
  scanDocuments.delete(tabId);
}

function sameDocumentUrl(a, b) {
  if (!a || !b) return false;
  try {
    const left = new URL(a);
    const right = new URL(b);
    left.hash = right.hash = '';
    return left.href === right.href;
  } catch {
    return false;
  }
}

/**
 * 必须看到本次目标的主框架导航开始及新文档提交，才检查 readyState。
 * pendingUrl/loading 仅表示导航请求，不能证明标签中的旧文档已销毁。
 * HTTP 重定向可在不同地址提交，因此以导航事件和 documentId 跟踪身份。
 */
async function navigateAndWaitForTabComplete(tabId, expectedUrl, timeoutMs = 30000, blockedSignal) {
  releaseScanDocument(tabId);
  let previous;
  try { previous = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }); } catch { /* 空标签 */ }
  if (scanState.shouldStop || blockedSignal?.aborted) return false;

  const state = { started: false, documentId: null, url: '', requestedAt: Date.now() };
  state.before = details => {
    if (details.tabId !== tabId || details.frameId !== 0 || details.timeStamp < state.requestedAt) return;
    if (!state.started && !sameDocumentUrl(details.url, expectedUrl)) return;
    state.started = true;
    // 导航开始后不得继续从正在离开的文档提取。
    state.documentId = null;
    state.url = '';
  };
  state.commit = details => {
    if (details.tabId !== tabId || details.frameId !== 0 || !state.started
      || details.timeStamp < state.requestedAt || !details.documentId
      || details.documentId === previous?.documentId || !/^https?:/.test(details.url)) return;
    state.documentId = details.documentId;
    state.url = details.url;
  };
  scanDocuments.set(tabId, state);
  chrome.webNavigation.onBeforeNavigate.addListener(state.before);
  chrome.webNavigation.onCommitted.addListener(state.commit);

  return new Promise(resolve => {
    let finished = false;
    let checking = false;
    const finish = value => {
      if (finished) return;
      finished = true;
      clearInterval(poller);
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.webNavigation.onErrorOccurred.removeListener(failed);
      blockedSignal?.removeEventListener('abort', stopped);
      scanStops.delete(stopped);
      resolve(value);
    };
    const stopped = () => finish(false);
    const check = async () => {
      if (finished || checking || !state.documentId) return;
      checking = true;
      const documentId = state.documentId;
      const url = state.url;
      try {
        const [frame] = await chrome.scripting.executeScript({
          target: { tabId, documentIds: [documentId] },
          injectImmediately: true,
          func: () => ({ readyState: document.readyState, url: location.href }),
        });
        if (state.documentId === documentId && frame?.documentId === documentId
          && sameDocumentUrl(frame.result?.url, url)
          && ['interactive', 'complete'].includes(frame.result?.readyState)) finish(true);
      } catch { /* 提交途中或错误页，保留超时和网络错误诊断。 */ }
      finally { checking = false; }
    };
    const updated = (id, info) => {
      if (id === tabId && info.status === 'complete') void check();
    };
    const failed = details => {
      if (details.tabId !== tabId || details.frameId !== 0
        || details.timeStamp < state.requestedAt || !state.started) return;
      // 取消旧导航也可能迟到；仅接收本次请求或当前文档对应的失败。
      if (sameDocumentUrl(details.url, expectedUrl) || sameDocumentUrl(details.url, state.url)
        || (details.documentId && details.documentId === state.documentId)) finish(false);
    };
    const poller = setInterval(check, 250);
    const timer = setTimeout(stopped, timeoutMs);
    chrome.tabs.onUpdated.addListener(updated);
    chrome.webNavigation.onErrorOccurred.addListener(failed);
    scanStops.add(stopped);
    blockedSignal?.addEventListener('abort', stopped);
    chrome.tabs.update(tabId, { url: expectedUrl }).catch(stopped);
  });
}

/**
 * 所有注入阶段锁定同一 documentId。提交新文档时重试，不接收旧文档结果。
 * 验证页刷新由导航监听器更新身份；超时后旧任务不得向后续书签注入。
 */
function injectExtractor(tabId, timeoutMs = 15000) {
  const state = scanDocuments.get(tabId);
  let active = true;
  const run = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!active || scanState.shouldStop || !state || scanDocuments.get(tabId) !== state) return null;
      const documentId = state.documentId;
      const url = state.url;
      if (!documentId) { await delay(250); continue; }
      const current = async () => {
        if (!active || scanState.shouldStop || scanDocuments.get(tabId) !== state || state.documentId !== documentId) return false;
        const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
        return active && !scanState.shouldStop && frame?.documentId === documentId && sameDocumentUrl(frame.url, url)
          && state.documentId === documentId && scanDocuments.get(tabId) === state;
      };
      try {
        if (!await current()) continue;
        const target = { tabId, documentIds: [documentId] };
        const [probe] = await chrome.scripting.executeScript({
          target, injectImmediately: true,
          func: () => ({
            readyState: document.readyState,
            hasExtractor: typeof globalThis.__bookmarkRadarExtractCurrentDocument === 'function',
          }),
        });
        if (!await current()) continue;
        if (!['interactive', 'complete'].includes(probe?.result?.readyState)) {
          await delay(250);
          continue;
        }
        if (!probe.result.hasExtractor) {
          await chrome.scripting.executeScript({
            target, injectImmediately: true, files: ['shared/i18n.js', 'shared/classifier.js', 'content/extractor.js'],
          });
        }
        if (!await current()) continue;
        const results = await chrome.scripting.executeScript({
          target, injectImmediately: true,
          func: () => ({
            url: location.href,
            extracted: typeof globalThis.__bookmarkRadarExtractCurrentDocument === 'function'
              ? globalThis.__bookmarkRadarExtractCurrentDocument() : null,
          }),
        });
        const frame = results?.[0];
        if (frame?.documentId !== documentId || !sameDocumentUrl(frame.result?.url, url)
          || !await current()) continue;
        return [{ ...frame, result: frame.result.extracted }];
      } catch (error) {
        if (state.documentId === documentId) throw error;
      }
    }
    return null;
  };
  return waitForScan(timeoutMs, run).finally(() => { active = false; });
}

/**
 * 临时把标签切到前台：Cloudflare 质询依赖 rAF，后台标签被暂停无法通过
 */
async function activateTabForChallenge(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } catch (e) {
    console.warn('[Bookmark Radar] 激活标签失败:', e.message);
  }
}

/**
 * http 地址跳转预解析：用 manual 单跳请求逐跳跟随重定向。
 *
 * 浏览器发起的 http 请求可能被 HTTPS-First/HSTS 自动升级为 https，
 * 若原 host 的 https 证书无效（如 *.blog.51cto.com），整个请求链会在
 * 第一跳就失败，拿不到后面的 301 目标；manual 单跳请求不跟随跳转、
 * 不进入跨源 https 目标的证书校验，能稳定拿到 301/302 的 Location。
 * 返回 { url: 最终目标, hops: 跳数, failed: 第一跳是否网络层失败 }
 */
async function resolveHttpRedirects(url) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    // 仅对 http 地址用 manual 单跳：http→https 的跳转响应直接取 Location，
    // 避免对 https 目标重复发起请求（也避免无谓的证书校验）
    if (!/^http:/i.test(current)) break;
    if (scanState.shouldStop) break;
    let resp;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    scanStops.add(cancel);
    const timer = setTimeout(cancel, 10000);
    try {
      resp = await fetch(current, {
        redirect: 'manual',
        credentials: 'omit',
        signal: controller.signal,
        // UA 必须像真实浏览器：CDN 反爬（如腾讯 EdgeOne）会拦截非浏览器
        // UA 返回 567，导致拿不到 301 的 Location
        headers: { 'User-Agent': browserLikeUserAgent() },
      });
    } catch (e) {
      return { url: current, hops: hop, failed: true };
    } finally {
      clearTimeout(timer);
      scanStops.delete(cancel);
    }
    const location = resp.headers.get('location');
    // manual 模式下跳转响应可能是 3xx，也可能是 opaqueredirect（status 0）
    if (!location) return { url: current, hops: hop, failed: false };
    try {
      current = new URL(location, current).href;
    } catch (e) {
      return { url: current, hops: hop, failed: false };
    }
  }
  return { url: current, hops: 5, failed: false };
}

/**
 * 后台抓取静态分析：http 书签的首选路径（不受 HTTPS 优先拦截页影响，且更快），
 * 也是 https 标签页路径不可用（注入失败/超时）时的回退。
 * SW 抓取 HTML，由离屏文档解析 HTTP 书签。静态分析不执行网页 JS，
 * 对服务端渲染的页面有效，JS 渲染的列表识别不出（调用方会视情况用标签页复核）
 */
async function fetchAndAnalyze(bookmark, noteResponse = () => {}) {
  // http 地址先解析跳转终点，直接分析最终目标（规避浏览器协议升级
  // 在第一跳失败导致整链不可用，如 51cto 博客 http→https://blog.51cto.com）
  const targetUrl = /^http:/i.test(bookmark.url)
    ? (await resolveHttpRedirects(bookmark.url)).url
    : bookmark.url;

  if (scanState.shouldStop) return { status: 'error', fetchFailed: true };
  const controller = new AbortController();
  const cancel = () => controller.abort();
  scanStops.add(cancel);
  const timer = setTimeout(cancel, Math.min(loadTimeoutMs, 25000));
  try {
    // Chrome 会终止超过 30 秒仍未收到响应的扩展 SW fetch；留出 5 秒余量，
    // 让 AbortController 先收口并回到标签页诊断路径。
    const resp = await fetch(targetUrl, {
      redirect: 'follow',
      credentials: 'omit',
      signal: controller.signal,
      // SW 默认 UA 会被部分站点的反爬直接拒绝（如 51cto/EdgeOne 返回 567）
      headers: { 'User-Agent': browserLikeUserAgent() },
    });
    noteResponse(resp.status);
    const buf = await resp.arrayBuffer();
    // 先用 latin1 无损解码嗅探 charset，再按真实 charset 重新解码（老 http 站点常用 gbk 等）
    const raw = new TextDecoder('latin1').decode(buf);
    const charsetMatch = /charset=["']?([\w-]+)/i.exec(
      (resp.headers.get('content-type') || '') + '|' + raw.slice(0, 2000)
    );
    let html = raw;
    try {
      html = new TextDecoder(charsetMatch?.[1] || 'utf-8').decode(buf);
    } catch (e) {
      // 未知编码保留原始字节。
    }

    // 验证页可能返回 200、403 或自定义状态码。
    const title = html.match(/<title\b[^>]*>([^<]*)<\/title>/i)?.[1] || '';
    if (isChallengeDoc({ title, bodyText: html.slice(0, 500), htmlSnippet: html.slice(0, 1500) })) {
      return { status: 'cf_challenge', message: t('cfMessage'), targetUrl };
    }
    if (!resp.ok) {
      if (resp.status === 404) return { status: 'not_found', message: t('err404'), targetUrl };
      if (resp.status === 403) return { status: 'access_denied', message: t('err403'), targetUrl };
      if (resp.status >= 500) return {
        status: 'server_error',
        message: resp.status === 502 ? t('err502') : t('errServerGeneric', [String(resp.status)]),
        targetUrl,
      };
      return { status: 'access_denied', message: t('errAccessGeneric', [String(resp.status)]), targetUrl };
    }

    const httpOk = /^http:/i.test(resp.url) && resp.status === 200;
    const diagnostic = { httpOk, targetUrl, noCache: true, diagnosticOnly: true };
    if (!/^http:/i.test(bookmark.url) || resp.status !== 200) return diagnostic;

    // 仅确认提取到章节时结束检查。普通页、动态目录和解析失败继续走真实导航。
    const directory = await parseStaticDirectory(html, resp.url || targetUrl);
    if (!directory?.lastChapter) return diagnostic;
    return {
      status: SCAN_STATUS.SUCCESS,
      isDirectory: true,
      pageTitle: directory.title,
      lastChapter: directory.lastChapter,
      message: t('msgDirectory') + t('staticFetchSuffix'),
      targetUrl,
    };
  } catch (e) {
    console.warn('[Bookmark Radar] 后台抓取回退失败:', targetUrl, e.message);
    // 网络层失败不吞掉：转成具体诊断。
    // fetchFailed 标记区分「拿到 HTTP 响应的结论」与「纯网络层失败」，
    // 后者仅在标签页确实落在错误页时才可定论（避免误伤注入失败但网络可达的页面）
    if (e.name === 'AbortError') {
      return { status: 'timeout', fetchFailed: true, message: `${t('loadTimeoutMsg')}${t('staticFetchSuffix')}` };
    }
    // 优先用标签页导航侧捕获的具体 net 错误码（由调用方传入的 message 覆盖），
    // 拿不到才用 fetch 的含糊报错
    return { status: 'network_error', fetchFailed: true, message: `${t('netErrorPrefix')}${t('staticFetchSuffix')}：${e.message || 'Failed to fetch'}`, targetUrl };
  } finally {
    clearTimeout(timer);
    scanStops.delete(cancel);
  }
}

/**
 * 标签页是否落在浏览器错误页（DNS 失败/SSL 错误等导致 chrome-error://）。
 * 错误页是特权页，注入必然失败；此时后台 fetch 的网络诊断可作为定论依据。
 */
async function isTabOnErrorPage(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return /^chrome-error:/.test(tab.url || '');
  } catch (e) {
    return false;
  }
}

// 每个工作标签独立等待。停止扫描时同时唤醒所有等待中的标签。
const scanStops = new Set();

async function resolveChallenge(tabId, extracted, httpTarget = '', looped = () => false) {
  if ((!httpTarget && extracted.status !== 'cf_challenge') || scanState.shouldStop) return extracted;

  const deadline = Date.now() + loadTimeoutMs;
  let stop;
  const stopped = new Promise(resolve => { stop = () => resolve(null); });
  scanStops.add(stop);
  try {
    if (httpTarget || humanVerifyEnabled) await Promise.race([activateTabForChallenge(tabId), stopped]);
    while (!scanState.shouldStop && !looped() && Date.now() < deadline) {
      await Promise.race([delay(Math.min(1000, deadline - Date.now())), stopped]);
      if (scanState.shouldStop || Date.now() >= deadline) break;
      let tab;
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        throw new Error('TAB_CLOSED');
      }
      if (tab.status === 'loading') continue;
      const remaining = deadline - Date.now();
      if (scanState.shouldStop || remaining <= 0) break;
      try {
        // 跳转会销毁旧文档。注入失败或结果为空时保留验证状态，等待新文档。
        if (httpTarget) {
          // 安全提示覆盖在原有文档之上时，不能提取工作标签中的上一份书签。
          const [frame] = await chrome.scripting.executeScript({
            target: { tabId }, func: () => location.href,
          });
          if (frame?.result?.split('#')[0] !== httpTarget.split('#')[0]) continue;
        }
        const retry = await Promise.race([injectExtractor(tabId, remaining), stopped]);
        const result = retry?.[0]?.result;
        if (!result) continue;
        if (result.status === 'cf_challenge') {
          extracted = result;
          httpTarget = '';
          continue;
        }
        if (result.status === 'success' && !result.isDirectory && result.emptyPage) continue;
        return result;
      } catch {
        // 导航可能发生在 tabs.get 和脚本注入之间。
      }
    }
    return extracted;
  } finally {
    scanStops.delete(stop);
  }
}

/**
 * 单地址检查管道（不负责创建/关闭标签页）：
 * 1. 静态抓取（http 首选）：仅「确认目录」直接定论，其余交标签页复核
 * 2. 标签页导航 + 注入提取
 * 3. 验证页重试
 * 4. 兜底决策表：静态结果可信则采用；纯网络失败仅在错误页确认时定论
 * @param {string} target 实际导航/抓取的地址（http 升级重试时可能与书签 URL 不同）
 */
async function checkUrlPipeline(bookmark, target, tabId) {
  let httpStatus;
  const noteResponse = status => { httpStatus = status; };
  let redirectLoop = false;
  const repeated = repeatedNavigation();
  const onCommit = details => {
    if (details.tabId !== tabId || details.frameId !== 0 || !/^https?:/.test(details.url)) return;
    if (repeated(details.url, Date.now())) {
      redirectLoop = true;
      blocked.abort();
    }
  };
  // 统一补齐结果外壳，避免各返回点重复字段（url 保留书签原地址）
  const done = (r) => ({
    bookmarkId: bookmark.id,
    bookmarkName: bookmark.title,
    url: bookmark.url,
    pageTitle: r.pageTitle || '',
    isDirectory: !redirectLoop && !!r.isDirectory,
    lastChapter: redirectLoop ? null : r.lastChapter || null,
    status: redirectLoop ? SCAN_STATUS.ERROR : r.status,
    message: redirectLoop ? t('redirectLoop') : r.message,
    redirectLoop,
    httpStatus,
    noCache: redirectLoop || !!r.noCache,
    netError: r.netError,
  });

  // http 地址优先后台抓取：不受 HTTPS 优先拦截页影响，且更快。
  // 仅「静态确认目录」可直接定论；
  // 其余结论（非目录/HTTP 错误）一律交标签页复核——
  // 列表可能靠 JS 渲染，或站点反爬拒绝 fetch 但放行真实浏览器。
  const isHttp = /^http:/i.test(target);
  let staticResult = null;
  if (isHttp) {
    staticResult = await fetchAndAnalyze({ ...bookmark, url: target }, noteResponse);
    if (hasChapter(staticResult) || scanState.shouldStop) return done(staticResult);
  }

  // 标签导航优先用静态阶段解析出的跳转终点（如 http→https://blog.51cto.com）：
  // 直接导航原 http 地址可能被浏览器协议升级拦截（证书无效 host 的
  // HTTPS-First 拦截页），永远到不了真实页面
  let navTarget = target;
  if (staticResult && staticResult.targetUrl && staticResult.targetUrl !== target) {
    navTarget = staticResult.targetUrl;
  }

  // 监听工作标签页导航的网络层错误：webNavigation.onErrorOccurred 会报告
  // 具体 net 错误码（DNS/连接/SSL）。webRequest 不会为扩展自身的 fetch 触发，
  // 只能从标签页导航侧捕获
  let navNetError = '';
  const blocked = new AbortController();
  const navErrListener = (details) => {
    if (details.tabId !== tabId || details.frameId !== 0) return;
    if (blocked.signal.aborted) return;
    navNetError = details.error || navNetError;
    const failedUrl = details.url?.split('#')[0];
    const expected = navTarget.split('#')[0];
    if (isClientBlock(navNetError) &&
        (failedUrl === expected || failedUrl === expected.replace(/^http:/i, 'https:'))) {
      blocked.abort();
    }
  };
  if (chrome.webNavigation && chrome.webNavigation.onErrorOccurred) {
    try {
      chrome.webNavigation.onErrorOccurred.addListener(navErrListener);
      chrome.webNavigation.onCommitted?.addListener(onCommit);
    } catch (e) { /* 无 webNavigation 权限时退化为通用诊断 */ }
  }
  // 导航捕获到 net 错误时，给出带错误码的具体诊断
  const navDiag = () => {
    if (!navNetError) return null;
    const d = classifyNetError(navNetError, t);
    return { status: d.status, netError: navNetError, message: `${t('netErrorPrefix')}：${d.text}` };
  };

  // 兜底决策表（扁平）：
  // - 标签页路径不可用时复用已有 staticResult，避免重复抓取
  // - 纯网络层失败（fetchFailed）仅在标签页确实落在浏览器错误页时定论，
  //   否则返回 null 由调用方保留原错误
  // - HTTP 错误响应（403/5xx 等）同样不可直接定论：站点反爬可能拒绝
  //   ServiceWorker 的 fetch（返回 403）但放行真实浏览器，只有标签页也
  //   确认落在错误页时才采用该结论，否则交还标签页侧的结论（如超时）
  // 注：无 tabs 权限且 <all_urls> 不覆盖 chrome-error:// 时 tab.url 读不到，
  // 调用方可通过注入异常文案（showing error page）传入判定结果
  const tryFetchFallback = async (tabShowsErrorPage = false) => {
    if (!staticResult) staticResult = await fetchAndAnalyze({ ...bookmark, url: target }, noteResponse);
    if (!staticResult || staticResult.diagnosticOnly) return null;
    if (!staticResult.fetchFailed) {
      // 静态抓取拿到了 HTTP 错误响应（如 403/5xx）：
      // 站点反爬可能仅拒绝 ServiceWorker 的 fetch 而放行真实浏览器，
      // 只有标签页也确认落在错误页时才采用该结论
      if (tabShowsErrorPage || (await isTabOnErrorPage(tabId))) {
        if (staticResult.status === SCAN_STATUS.SERVER_ERROR &&
            (!navNetError || navNetError === 'net::ERR_HTTP_RESPONSE_CODE_FAILURE')) return done(staticResult);
        return done(navDiag() || staticResult);
      }
      return null; // 标签页未确认错误页，不定论为 HTTP 错误
    }
    if (tabShowsErrorPage || (await isTabOnErrorPage(tabId))) {
      // 优先用导航侧捕获的具体 net 错误码，拿不到才用 fetch 的含糊报错
      return done(navDiag() || staticResult);
    }
    return null;
  };

  const handleBlock = async () => {
    if (redirectLoop) return done({});
    const generic = { ...navDiag(), noCache: true };
    if (!isHttp || !/^http:/i.test(navTarget)) return done(generic);
    let httpsFailed = false;
    if (staticResult?.httpOk && !scanState.shouldStop) {
      // 只探测 HTTPS 连接。任何 HTTP 响应（包括 405）都证明连接已建立。
      const controller = new AbortController();
      const cancel = () => controller.abort();
      scanStops.add(cancel);
      const timer = setTimeout(cancel, Math.min(5000, loadTimeoutMs));
      try {
        await fetch(navTarget.replace(/^http:/i, 'https:'), {
          method: 'HEAD', credentials: 'omit', redirect: 'manual', signal: controller.signal,
        });
      } catch (error) {
        httpsFailed = error.name !== 'AbortError';
      } finally {
        clearTimeout(timer);
        scanStops.delete(cancel);
      }
    }
    const status = blockedHttpStatus(staticResult, httpsFailed);
    if (status === SCAN_STATUS.NETWORK_ERROR) return done(generic);
    const message = t(status === SCAN_STATUS.HTTP_CONFIRM ? 'httpConfirmMessage' : 'cfMessage');
    const result = await resolveChallenge(tabId, { status, message }, navTarget, () => redirectLoop);
    return done({ ...result, pageTitle: result.title });
  };

  try {
    // 导航并等待本次导航对应的文档完成，避免读取复用标签页中的上一页。
    const loaded = await navigateAndWaitForTabComplete(tabId, navTarget, loadTimeoutMs, blocked.signal);
    if (scanState.shouldStop) throw new Error('SCAN_STOPPED');
    if (blocked.signal.aborted) return await handleBlock();

    if (!loaded) {
      // 导航侧捕获到 net 错误时归为网络错误（带具体错误码），否则才是真超时
      return (await tryFetchFallback())
        || done(navDiag() || { status: 'timeout', message: t('loadTimeoutMsg') });
    }

    // 短暂延迟，确保 JS 渲染完成
    await delay(800);

    // 注入提取脚本（带超时保护）；
    // 特权拦截页（如 HTTPS 优先模式）注入会直接抛错，单独 catch。
    // 保留真实异常信息，避免用固定文案掩盖真实原因
    let results = null;
    let injectFailed = false;
    let injectErrMsg = '';
    try {
      results = await injectExtractor(tabId);
    } catch (e) {
      injectFailed = true;
      injectErrMsg = (e && e.message) || String(e);
    }

    if (scanState.shouldStop) throw new Error('SCAN_STOPPED');
    if (blocked.signal.aborted) return await handleBlock();
    if (results === null || injectFailed) {
      // 「Frame with ID 0 is showing error page」是 Chrome 的明确信号：
      // 标签正在显示错误页（DNS/SSL/连接失败），比读 tab.url 可靠
      // （无 tabs 权限时错误页的 url 读不到）
      const tabShowsErrorPage = /showing error page/i.test(injectErrMsg);
      const fb = await tryFetchFallback(tabShowsErrorPage);
      if (fb) return fb;
      if (!injectFailed) return done({ status: 'timeout', message: t('injectTimeoutMsg') });
      // 导航侧捕获到 net 错误时直接给出具体诊断（典型：DNS 失败导致的错误页）
      const nav = navDiag();
      if (nav) return done(nav);
      // 注入与后台抓取双双失败：合并两路诊断，
      // 不再用固定的「特权页」文案误导（真实原因多为网络不可达）
      const netHint = staticResult && staticResult.fetchFailed ? staticResult.message : '';
      return done({
        status: 'error',
        message: netHint
          ? t('extractFailMsg', [injectErrMsg, netHint])
          : `${t('injectErrorMsg')}: ${injectErrMsg}`,
      });
    }

    const extracted = results && results[0] && results[0].result;

    if (!extracted) {
      return (await tryFetchFallback()) || done({ status: 'parse_error', message: t('parseErrorMsg') });
    }

    let final = await resolveChallenge(tabId, extracted, '', () => redirectLoop);

    // 反爬误判兜底重试：
    // 当提取器报告错误（如 403）且静态抓取也是非 200 时，说明站点反爬同时
    // 拒绝了 ServiceWorker fetch 和标签页导航。若导航目标被 resolveHttpRedirects
    // 改写（http→https），用原始书签 URL 重新导航——浏览器自行处理协议升级与
    // 重定向的行为可能与预解析后直接导航 HTTPS 不同，有机会绕过反爬
    if (final.status !== 'success' && final.status !== 'cf_challenge'
      && staticResult && !staticResult.diagnosticOnly && !staticResult.fetchFailed
      && navTarget !== target) {
      const retryLoaded = await navigateAndWaitForTabComplete(tabId, target, loadTimeoutMs);
      if (retryLoaded) {
        await delay(800);
        try {
          const retryResults = await injectExtractor(tabId);
          const retryExtracted = retryResults && retryResults[0] && retryResults[0].result;
          if (retryExtracted) {
            final = await resolveChallenge(tabId, retryExtracted, '', () => redirectLoop);
          }
        } catch (e) {
          if (e.message === 'TAB_CLOSED') throw e;
          // 重试注入失败，保留第一次结论
        }
      }
    }

    // 反爬误判最终守卫：
    // 静态 fetch 和标签页都拿到 HTTP 错误（如 403），且标签页内容很少
    // （典型反爬页特征：bodyText < 2000 且 linkCount < 10），
    // 说明站点反爬同时拒绝了两种路径。此时无法区分「真的不可访问」和
    // 「反爬误判」，返回 error 而非确认 access_denied/not_found 等具体结论，
    // 避免将用户能正常打开的页面误报为死链
    if (final.status !== 'success' && final.status !== 'cf_challenge'
      && final.status !== 'network_error' && final.status !== 'timeout'
      && staticResult && !staticResult.diagnosticOnly && !staticResult.fetchFailed) {
      // 通过注入检查当前标签页页面大小：反爬页通常内容极少
      let tabPageSmall = false;
      try {
        const [sizeCheck] = await chrome.scripting.executeScript({
          target: { tabId },
          func: () => ({
            textLen: (document.body ? document.body.innerText : '').length,
            linkCount: document.querySelectorAll('a[href]').length,
          }),
        });
        if (sizeCheck && sizeCheck.result) {
          tabPageSmall = sizeCheck.result.textLen < 2000 && sizeCheck.result.linkCount < 10;
        }
      } catch (e) { /* 注入失败时不触发守卫 */ }

      if (tabPageSmall && final.status !== SCAN_STATUS.SERVER_ERROR) {
        return done({
          pageTitle: final.pageTitle,
          isDirectory: false,
          lastChapter: null,
          status: 'error',
          message: t('unknownError'),
        });
      }
    }

    // 空白网关响应没有正文可供提取。不能将它缓存为普通网页。
    if (final.emptyPage && staticResult?.status === SCAN_STATUS.SERVER_ERROR) return done(staticResult);
    if (final.emptyPage && !final.isDirectory) return done({ status: 'parse_error', message: t('parseErrorMsg') });
    return done({
      pageTitle: final.title,
      isDirectory: final.isDirectory,
      lastChapter: final.lastChapter,
      status: final.status,
      message: final.message,
    });
  } catch (error) {
    if (error.message === 'TAB_CLOSED') throw error;
    return done({ status: 'error', message: error.message || t('unknownError') });
  } finally {
    releaseScanDocument(tabId);
    chrome.webNavigation.onCommitted?.removeListener(onCommit);
    if (redirectLoop) {
      // 终止脚本触发的持续刷新，不让旧页面在下一个书签的重试间隔内继续请求。
      try { await chrome.tabs.update(tabId, { url: 'about:blank' }); } catch { /* 已关闭 */ }
    }
    try { chrome.webNavigation.onErrorOccurred.removeListener(navErrListener); } catch (e) { /* 已移除 */ }
  }
}

/**
 * 单个书签检查入口（不负责创建/关闭标签页）。
 * http 书签在检查结论为网络层失败/超时（而非拿到 HTTP 响应的具体结论）时，
 * 升级成 https 重试一次：Chrome 全站 HTTPS 化后大量站点只保留 https 服务
 * （或强制跳转），用户手动打开时浏览器会自动升级协议所以能正常访问，
 * 而扩展按原 http 地址导航会直接拿到连接层错误（如 cnblogs 的
 * ERR_CONNECTION_CLOSED），不应误报为死链
 */
async function checkBookmark(bookmark, tabId, record = () => {}) {
  async function visit(url) {
    const started = Date.now();
    const result = await checkUrlPipeline(bookmark, url, tabId);
    record({ origin: url.split('/').slice(0, 3).join('/').replace(/\/\/.*@/, '//'),
      started, elapsed: Date.now() - started, status: result.status, httpStatus: result.httpStatus,
      detail: (result.message || result.netError || '').slice(0, 240) });
    return result;
  }
  const result = await visit(bookmark.url);

  if (scanState.shouldStop || result.noCache || !/^http:/i.test(bookmark.url)) return result;

  // 已拿到 HTTP 响应的具体结论（404/403/5xx/验证页/成功等）不做升级重试，
  // 说明 http 通道可用；仅连接层失败（network_error/timeout）才值得升级再试
  if (result.status !== 'network_error' && result.status !== 'timeout') return result;

  const upgraded = await visit(bookmark.url.replace(/^http:/i, 'https:'));
  if (upgraded.status === 'network_error' || upgraded.status === 'timeout') {
    // https 也不可达时保留 http 侧的原始诊断（更贴近书签本身的问题）
    return result;
  }
  return upgraded;
}
