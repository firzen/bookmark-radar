// shared/classifier.js
// 扫描结果的分类唯一事实源：验证页特征、错误页特征、net 错误码映射、
// 缓存可用性规则。同时供后台 service worker（importScripts）与
// 注入页面的提取脚本（executeScript files）使用。

// 结果状态枚举（UI 分组与报告统计依赖这些取值）
const SCAN_STATUS = {
  SUCCESS: 'success',
  NETWORK_ERROR: 'network_error',
  ACCESS_DENIED: 'access_denied',
  NOT_FOUND: 'not_found',
  SERVER_ERROR: 'server_error',
  TIMEOUT: 'timeout',
  HTTP_CONFIRM: 'http_confirm',
  CF_CHALLENGE: 'cf_challenge',
  PARSE_ERROR: 'parse_error',
  ERROR: 'error',
};

// 人机验证页特征：强特征单独命中即可判定；弱文案（加载占位页也常见）
// 需命中 ≥2 项或标题命中，避免把「请稍候」类过渡页误判为验证页
const CHALLENGE_MARKERS = {
  strong: [
    'cf-chl',
    'cf-turnstile',
    'challenge-platform',
    'teocaptchawidget', // 腾讯 TEO 人机验证（如 51cto）
    'just a moment',
    'checking your browser',
    'verify you are human',
    'attention required! | cloudflare',
    'performing security verification',
    '正在检查您的浏览器',
    '防火墙正在检查您的访问',
    '正在进行人机识别',
    '正在进行人机验证',
    '正在验证您的访问',
    '正在检测您的浏览器',
    '验证您是真人',
    '正在进行安全验证',
    '正在验证连接安全性',
    'verifying the safety of the connection',
  ],
  weak: ['请稍候'],
};

/**
 * 判断文档是否为验证页
 * @param {Object} info { title, bodyText, htmlSnippet }
 */
function isChallengeDoc(info) {
  const title = String(info.title || '').toLowerCase();
  // 只匹配完整标题，避免把讨论人机验证的文章当成拦截页。
  if (title.trim() === '人机验证') return true;
  const bodyText = String(info.bodyText || '');
  const snippet = (
    title + '|' +
    bodyText.slice(0, 500) + '|' +
    String(info.htmlSnippet || '')
  ).toLowerCase();

  if (CHALLENGE_MARKERS.strong.some((m) => snippet.includes(m))) return true;

  const weakHits = CHALLENGE_MARKERS.weak.filter((m) => snippet.includes(m)).length;
  return weakHits >= 2 || CHALLENGE_MARKERS.weak.some((m) => title.includes(m));
}

/**
 * 判断缓存条目的标题是否为验证页（作废旧版误缓存的「成功」记录）
 */
function isChallengeTitle(pageTitle) {
  return isChallengeDoc({ title: pageTitle, bodyText: '', htmlSnippet: '' });
}

/**
 * Chrome 内部错误页特征：ERR_* 模式只出现在 Chrome 自身的错误页中，
 * 正常网页的正文/HTML 不会包含这些字符串，全文匹配始终可靠
 */
const CHROME_ERROR_SIGNATURES = [
  { pattern: /ERR_NAME_NOT_RESOLVED/, status: 'network_error', key: 'errDns' },
  { pattern: /ERR_CONNECTION_REFUSED/, status: 'network_error', key: 'errConnRefused' },
  { pattern: /ERR_CONNECTION_TIMED_OUT/, status: 'timeout', key: 'errConnTimeout' },
  { pattern: /ERR_CONNECTION_RESET/, status: 'network_error', key: 'errConnReset' },
  { pattern: /ERR_INTERNET_DISCONNECTED/, status: 'network_error', key: 'errOffline' },
  { pattern: /ERR_SSL_PROTOCOL_ERROR/, status: 'network_error', key: 'errSsl' },
  { pattern: /ERR_CERT_/i, status: 'network_error', key: 'errCert' },
];

/**
 * HTTP 错误页特征：403/404/5xx 等文本可能出现在正常文章中
 * （代码示例、错误说明等），必须配合小页面门控才判定
 */
const HTTP_ERROR_SIGNATURES = [
  { pattern: /403 Forbidden/i, status: 'access_denied', key: 'err403' },
  { pattern: /Access Denied/i, status: 'access_denied', key: 'err403' },
  { pattern: /404 Not Found/i, status: 'not_found', key: 'err404' },
  { pattern: /Page Not Found/i, status: 'not_found', key: 'err404' },
  { pattern: /500 Internal Server Error/i, status: 'server_error', key: 'err500' },
  { pattern: /502 Bad Gateway/i, status: 'server_error', key: 'err502' },
  { pattern: /503 Service Unavailable/i, status: 'server_error', key: 'err503' },
  { pattern: /504 Gateway Timeout/i, status: 'server_error', key: 'err504' },
];

/**
 * 检测页面是否为错误页
 * @param {Object} info { bodyText, outerHtml, linkCount }
 * @param {Function} tfn i18n 翻译函数
 * @returns {{status: string, message: string}|null}
 */
function detectErrorPage(info, tfn) {
  // Chrome 内部错误页（ERR_*）：只出现在 chrome-error:// 页面，
  // 正常网页不会包含这些字符串，全文匹配始终可靠
  for (const sig of CHROME_ERROR_SIGNATURES) {
    if (sig.pattern.test(info.bodyText)
      || sig.pattern.test(info.outerHtml)) {
      return { status: sig.status, message: tfn(sig.key) };
    }
  }

  // HTTP 错误页（403/404/5xx 等）：正常文章可能提及「403 Forbidden」
  // （代码示例、安全说明等），必须限制为内容极少且几乎无链接的典型错误页
  const smallPage = info.bodyText.length < 2000 && info.linkCount < 10;
  if (smallPage) {
    for (const sig of HTTP_ERROR_SIGNATURES) {
      if (sig.pattern.test(info.bodyText)
        || sig.pattern.test(info.outerHtml)) {
        return { status: sig.status, message: tfn(sig.key) };
      }
    }
  }

  return null;
}

/**
 * net 错误码 → 可读诊断。
 * fetch 失败时只会抛含糊的 TypeError('Failed to fetch')，且 webRequest
 * 不会为扩展自身请求触发，具体错误码（DNS/连接/SSL）靠
 * chrome.webNavigation.onErrorOccurred 从标签页导航侧捕获
 */
const NET_ERROR_RULES = [
  { pattern: /ERR_NAME_NOT_RESOLVED/, status: 'network_error', key: 'errDns' },
  { pattern: /ERR_CONNECTION_REFUSED/, status: 'network_error', key: 'errConnRefused' },
  { pattern: /ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT/, status: 'timeout', key: 'errConnTimeout' },
  { pattern: /ERR_CONNECTION_RESET/, status: 'network_error', key: 'errConnReset' },
  { pattern: /ERR_CONNECTION_CLOSED/, status: 'network_error', key: 'errConnClosed' },
  { pattern: /ERR_INTERNET_DISCONNECTED/, status: 'network_error', key: 'errOffline' },
  { pattern: /ERR_ADDRESS_UNREACHABLE/, status: 'network_error', key: 'errUnreachable' },
  { pattern: /ERR_SSL_|ERR_CERT_/, status: 'network_error', key: 'errSsl' },
  { pattern: /ERR_PROXY_|ERR_TUNNEL_CONNECTION_FAILED/, status: 'network_error', key: 'errProxy' },
  { pattern: /ERR_BLOCKED_BY_CLIENT/, status: 'network_error', key: 'errBlocked' },
  { pattern: /ERR_EMPTY_RESPONSE/, status: 'network_error', key: 'errEmptyResponse' },
  { pattern: /ERR_TOO_MANY_REDIRECTS/, status: 'network_error', key: 'errRedirects' },
];

/**
 * 把 net 错误码映射为 { status, text }，text 为「文案（错误码）」
 * @param {Function} tfn i18n 翻译函数
 */
function classifyNetError(netErr, tfn) {
  const code = String(netErr).replace(/^net::/, '');
  for (const rule of NET_ERROR_RULES) {
    if (rule.pattern.test(netErr)) {
      return { status: rule.status, text: `${tfn(rule.key)}（${code}）` };
    }
  }
  return { status: 'network_error', text: code };
}

function isClientBlock(error) {
  return /^(net::)?ERR_BLOCKED_BY_CLIENT$/.test(error);
}

// Chrome 不提供确认框状态。只有 HTTP 正常且 HTTPS 探测失败才提示检查确认框。
function blockedHttpStatus(response, httpsFailed) {
  if (response?.status === SCAN_STATUS.CF_CHALLENGE) return SCAN_STATUS.CF_CHALLENGE;
  if (response?.httpOk && httpsFailed) return SCAN_STATUS.HTTP_CONFIRM;
  return SCAN_STATUS.NETWORK_ERROR;
}

// 只有明确的普通页面和未找到页面可以跳过下次扫描。
function isCacheable(result) {
  return !!result && !result.noCache && !result.isDirectory &&
    [SCAN_STATUS.SUCCESS, SCAN_STATUS.NOT_FOUND].includes(result.status);
}

function cacheLifetime(result) {
  return (result.status === SCAN_STATUS.NOT_FOUND ? 3 : 30) * 86400000;
}

// 只排除完整的日期/归档标签，保留「第12章 12月」等真实章节名。
function isArchiveDate(text) {
  if (typeof text !== 'string') return false;
  const label = text.normalize('NFKC').replace(/\s+/g, '').replace(/\(\d+\)$/, '');
  return /^(?:19|20)\d{2}年$/.test(label)
    || /^(?:(?:19|20)\d{2}年)?(?:0?[1-9]|1[0-2])月份?(?:(?:0?[1-9]|[12]\d|3[01])[日号])?$/.test(label)
    || /^(?:19|20)\d{2}[-/.](?:0?[1-9]|1[0-2])(?:[-/.](?:0?[1-9]|[12]\d|3[01]))?$/.test(label);
}

function hasChapter(r) {
  return r?.status === SCAN_STATUS.SUCCESS && r.isDirectory && typeof r.lastChapter === 'string' && !!r.lastChapter.trim() && !isArchiveDate(r.lastChapter) && !r.history;
}

function cleanupCategory(r) {
  if (r.history) return 'historyIssues';
  if (r.status === SCAN_STATUS.HTTP_CONFIRM) return null;
  if (r.status === SCAN_STATUS.NOT_FOUND) return 'deadLinks';
  if (r.status === SCAN_STATUS.TIMEOUT) return 'timeouts';
  if (r.status !== SCAN_STATUS.SUCCESS) return 'unavailable';
  return null;
}

// 路径和查询参数末尾的斜杠可能改变页面内容。
function cacheKey(url) {
  return String(url || '');
}

// 弹窗将网络错误和超时统一排到章节列表末尾。
function isNetworkFailure(result) {
  return result.status === SCAN_STATUS.NETWORK_ERROR || result.status === SCAN_STATUS.TIMEOUT;
}

// 仅临时故障可以切换备用地址。确认页、权限错误、证书错误和明确不存在的页面不切换。
function isTransientScanFailure(result) {
  if (result.noCache) return false;
  if (result.status === SCAN_STATUS.TIMEOUT || result.status === SCAN_STATUS.SERVER_ERROR) return true;
  return result.status === SCAN_STATUS.NETWORK_ERROR &&
    (!result.netError || /ERR_(?:CONNECTION_(?:CLOSED|RESET|REFUSED|TIMED_OUT)|EMPTY_RESPONSE|TIMED_OUT|PROXY_|TUNNEL_CONNECTION_FAILED|NETWORK_CHANGED)/.test(result.netError));
}

// 同一主文档在短时间内反复提交。普通单次刷新和 URL 片段变化不计为循环。
function repeatedNavigation() {
  const events = [];
  return (url, now) => {
    const key = url.split('#')[0];
    while (events.length && now - events[0].time > 8000) events.shift();
    events.push({ key, time: now });
    return events.filter(event => event.key === key).length >= 4;
  };
}

function canTryBackup(result) {
  return isTransientScanFailure(result) || result.status === SCAN_STATUS.CF_CHALLENGE || result.redirectLoop;
}

// 特别篇可单独形成目录，但不参与正篇序号竞争。
function isSupplement(text) {
  return /番外|小剧场|小劇場|特別篇|特别篇|剧场版|劇場版|外传|外傳|附录|附錄|おまけ|\b(?:bonus|extra|special|side story|appendix)\b/i.test(text);
}

function chapterChangedSince(previous, current) {
  if (!previous || previous === current) return false;
  // 旧版曾把特别篇的年份当成最大话数。首次恢复正篇只替换基准。
  return !(isSupplement(previous) && !isSupplement(current));
}
