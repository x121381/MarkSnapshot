const api = globalThis.browser || globalThis.chrome;
const DEBOUNCE_ALARM = 'debounced_bookmark_backup';
const DAILY_MAINTENANCE_ALARM = 'daily_history_cleanup';
const DEBOUNCE_MINUTES = 0.2; // 约 12 秒防抖
const DAILY_INTERVAL_MINUTES = 1440; // 每 24 小时执行一次维护
const HISTORY_RETENTION_DAYS = 30;
const RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
// 备份根目录（相对「浏览器下载目录」）。downloads.download 的 filename 只接受下载目录下的相对路径，
// 绝对路径、空路径与含 '..' 的路径都会被浏览器拒绝，故这里只能配置子目录。
const DEFAULT_BACKUP_FOLDER = 'BookmarkBackups';

// 跨浏览器 API 调用适配层。
// Firefox 的 browser.* 是纯 Promise 形态，并按 schema 严格校验实参：多塞一个尾部
// 回调会被当成多余实参；runtime.sendMessage 更会把函数误解析成 extensionId
//（见 MDN runtime.sendMessage 的两参数分派规则）。Chrome 的 chrome.* 同时接受
// Promise 与尾部回调。故按宿主命名空间二选一，绝不给 browser.* 传回调。
const PROMISE_NATIVE = typeof globalThis.browser !== 'undefined';

function callApi(fn, ...args) {
  if (PROMISE_NATIVE) {
    return Promise.resolve().then(() => fn(...args));
  }

  return new Promise((resolve, reject) => {
    try {
      let settledByCallback = false;
      const returnVal = fn(...args, (...cbArgs) => {
        settledByCallback = true;
        const err = api.runtime && api.runtime.lastError;
        if (err) {
          reject(new Error(err.message));
          return;
        }
        resolve(cbArgs.length <= 1 ? cbArgs[0] : cbArgs);
      });

      if (!settledByCallback && returnVal && typeof returnVal.then === 'function') {
        returnVal.then(resolve, reject);
      }
    } catch (error) {
      reject(error);
    }
  });
}

function detectBrowserTag() {
  const ua = navigator.userAgent || '';
  if (ua.includes('Edg/')) return 'edge';
  if (ua.includes('Firefox/')) return 'firefox';
  if (ua.includes('OPR/') || ua.includes('Opera/')) return 'opera';
  if (ua.includes('Vivaldi/')) return 'vivaldi';
  if (navigator.brave && typeof navigator.brave.isBrave === 'function') return 'brave';
  return 'chrome';
}

async function ensureDailyAlarm() {
  if (!api.alarms || !api.alarms.get || !api.alarms.create) return;
  const existing = await callApi(api.alarms.get.bind(api.alarms), DAILY_MAINTENANCE_ALARM);
  if (!existing) {
    api.alarms.create(DAILY_MAINTENANCE_ALARM, {
      delayInMinutes: DAILY_INTERVAL_MINUTES,
      periodInMinutes: DAILY_INTERVAL_MINUTES
    });
  }
}

const BOOKMARK_EVENTS = ['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onImportEnded'];
BOOKMARK_EVENTS.forEach((eventName) => {
  if (api.bookmarks && api.bookmarks[eventName]) {
    api.bookmarks[eventName].addListener(() => {
      api.alarms.create(DEBOUNCE_ALARM, { delayInMinutes: DEBOUNCE_MINUTES });
    });
  }
});

api.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === DEBOUNCE_ALARM) {
    performBackup('auto').catch((err) => console.error('自动备份失败:', err));
  } else if (alarm.name === DAILY_MAINTENANCE_ALARM) {
    runDailyMaintenance().catch((err) => console.error('每日清理失败:', err));
  }
});

api.runtime.onInstalled.addListener(() => {
  ensureDailyAlarm()
    .then(() => performBackup('install'))
    .catch((err) => console.error('初始化失败:', err));
});

api.runtime.onStartup.addListener(() => {
  ensureDailyAlarm()
    .then(() => performBackup('startup'))
    .catch((err) => console.error('启动维护失败:', err));
});

api.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.action) return false;

  if (message.action === 'manualBackup') {
    ensureDailyAlarm()
      .then(() => performBackup('manual'))
      .then((status) => sendResponse({ ok: true, status }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.action === 'getStatus') {
    ensureDailyAlarm()
      .then(() =>
        callApi(api.storage.local.get.bind(api.storage.local), [
          'browserTag',
          'bookmarkCount',
          'lastBackupTime',
          'alertNotice',
          'lastCleanupTime',
          'lastDeletedHistoryCount',
          'backupFolder'
        ])
      )
      .then((status) => sendResponse({ ok: true, status }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.action === 'setSettings') {
    const clean = sanitizeBackupFolder(message.backupFolder);
    if (!clean) {
      sendResponse({ ok: false, error: '目录不合法：请用相对下载目录的子路径，可含中文与嵌套子目录，不能含 ..、盘符、绝对路径或 Windows 非法字符' });
      return true;
    }
    callApi(api.storage.local.set.bind(api.storage.local), { backupFolder: clean })
      .then(() => sendResponse({ ok: true, backupFolder: clean }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.action === 'clearAlert') {
    callApi(api.storage.local.set.bind(api.storage.local), { alertNotice: '' })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  return false;
});

const pendingEraseIds = new Set();

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/');
}

function eraseDownloadRecord(id) {
  if (!api.downloads || !api.downloads.erase || typeof id !== 'number') return;
  pendingEraseIds.delete(id);
  callApi(api.downloads.erase.bind(api.downloads), { id }).catch(() => {});
}

// 写入一个备份文件。
// keepRecord = true ：必须保留浏览器下载记录。history/ 下的快照在 30 天后要靠
//   downloads.removeFile(id) 才能真正删掉磁盘文件；记录一旦被 erase，
//   downloads.search 找不到它、removeFile 也无从执行，保留期清理会退化成空操作。
// keepRecord = false：latest 只被覆盖、从不删除，写完即可擦除记录，避免下载列表堆积。
async function saveBackupFile(dataUrl, filename, keepRecord = false) {
  const downloadId = await callApi(api.downloads.download.bind(api.downloads), {
    url: dataUrl,
    filename,
    conflictAction: 'overwrite',
    saveAs: false
  });

  if (!keepRecord) {
    pendingEraseIds.add(downloadId);
    return downloadId;
  }

  // 同名旧记录去重：一天内多次备份只留最新一条，
  // 否则下载记录会随每次书签变动无限增长。
  try {
    const items = await callApi(api.downloads.search.bind(api.downloads), { query: [folderQuerySegment(filename)] });
    const target = normalizePath(filename);
    for (const item of items || []) {
      if (item.id !== downloadId && normalizePath(item.filename).endsWith(target)) {
        eraseDownloadRecord(item.id);
      }
    }
  } catch (err) {
    console.warn('下载记录去重失败:', err && err.message);
  }

  return downloadId;
}

// 用顶层 downloads.onChanged 代替 setTimeout 擦除记录：
// MV3 service worker 随时可能被回收，定时器一丢下载列表就会越堆越长；
// 顶层监听在 worker 重启后依然生效。
if (api.downloads && api.downloads.onChanged) {
  api.downloads.onChanged.addListener((delta) => {
    if (!delta || !delta.state || delta.state.current !== 'complete') return;

    if (pendingEraseIds.has(delta.id)) {
      eraseDownloadRecord(delta.id);
      return;
    }

    // 兜底：worker 重启导致 pendingEraseIds 丢失时，按文件名判定
    callApi(api.downloads.search.bind(api.downloads), { id: delta.id })
      .then((items) => {
        const item = items && items[0];
        if (!item) return;
        const name = normalizePath(item.filename);
        const cut = name.lastIndexOf('/');
        const base = name.slice(cut + 1);
        const parent = cut > 0 ? name.slice(name.lastIndexOf('/', cut - 1) + 1, cut) : '';
        if (parent !== 'history' && /^bookmarks_.+_latest\.html$/.test(base)) {
          eraseDownloadRecord(item.id);
        }
      })
      .catch(() => {});
  });
}


// 把用户输入的备份目录清洗成「下载目录下的安全相对路径」。
// 非法输入一律返回 null，绝不让 '..'、盘符、绝对路径进到 downloads.download 里。
function sanitizeBackupFolder(input) {
  let s = String(input == null ? '' : input).trim();
  s = s.replace(/\\/g, '/');
  s = s.replace(/\/{2,}/g, '/');
  s = s.replace(/^\/+|\/+$/g, '');
  if (!s) return null;
  if (s.length > 120) return null;
  if (/[\x00-\x1f<>:"|?*]/.test(s)) return null;
  if (/^[a-zA-Z]:/.test(s)) return null;
  const segs = s.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (seg.endsWith('.') || seg.endsWith(' ')) return null;
  }
  return segs.join('/');
}

async function getBackupFolder() {
  try {
    const got = await callApi(api.storage.local.get.bind(api.storage.local), ['backupFolder']);
    return sanitizeBackupFolder(got && got.backupFolder) || DEFAULT_BACKUP_FOLDER;
  } catch (_) {
    return DEFAULT_BACKUP_FOLDER;
  }
}

// downloads.search 的 query 是纯子串匹配，Windows 下落盘路径用反斜杠，
// 带斜杠的相对路径匹配不上。故只取首段作为查询词，精确匹配交给 endsWith。
function folderQuerySegment(folder) {
  return String(folder || DEFAULT_BACKUP_FOLDER).split('/')[0] || DEFAULT_BACKUP_FOLDER;
}
function isExpiredHistoryItem(item, cutoffMs, folder = DEFAULT_BACKUP_FOLDER) {
  const filename = normalizePath(item.filename);
  if (!filename.includes(folder + '/history/')) {
    return false;
  }

  // 只在文件名本体上取日期/时间戳：下载目录名里若含 2020-01-01 这类片段，
  // 匹配整条路径会取错日期，导致当天快照被误判为过期而删除。
  const base = filename.slice(filename.lastIndexOf('/') + 1);
  const dateMatch = base.match(/(\d{4}-\d{2}-\d{2})/);
  if (dateMatch) {
    const fileDateMs = new Date(`${dateMatch[1]}T00:00:00`).getTime();
    if (!Number.isNaN(fileDateMs)) {
      return fileDateMs < cutoffMs;
    }
  }

  const stampMatch = base.match(/_alert_(\d{10,})\.html$/);
  if (stampMatch) {
    const stampMs = Number(stampMatch[1]);
    if (!Number.isNaN(stampMs)) {
      return stampMs < cutoffMs;
    }
  }

  const startTimeMs = item.startTime ? new Date(item.startTime).getTime() : NaN;
  return !Number.isNaN(startTimeMs) && startTimeMs < cutoffMs;
}

async function cleanupExpiredHistory(retentionMs = RETENTION_MS, folder = DEFAULT_BACKUP_FOLDER) {
  if (!api.downloads || !api.downloads.search) {
    return 0;
  }

  const cutoffMs = Date.now() - retentionMs;
  const items = await callApi(api.downloads.search.bind(api.downloads), {
    query: [folderQuerySegment(folder)]
  });

  let removedCount = 0;
  for (const item of items || []) {
    if (!isExpiredHistoryItem(item, cutoffMs, folder)) {
      continue;
    }

    if (item.exists && api.downloads.removeFile) {
      try {
        await callApi(api.downloads.removeFile.bind(api.downloads), item.id);
        removedCount += 1;
      } catch (err) {
        console.warn('移除过期历史文件失败:', item.filename, err);
      }
    }

    if (api.downloads.erase) {
      try {
        await callApi(api.downloads.erase.bind(api.downloads), { id: item.id });
      } catch (_) {}
    }
  }

  return removedCount;
}

// 独立每日维护：即使没有修改书签，也会按天清理超过 30 天的旧快照
async function runDailyMaintenance() {
  const folder = await getBackupFolder();
  const deletedCount = await cleanupExpiredHistory(RETENTION_MS, folder);
  const nowStr = new Date().toLocaleString();
  await callApi(api.storage.local.set.bind(api.storage.local), {
    lastCleanupTime: nowStr,
    lastDeletedHistoryCount: deletedCount
  });
}

async function performBackup(triggerSource = 'auto') {
  const tree = await callApi(api.bookmarks.getTree.bind(api.bookmarks));
  const currentCount = countBookmarks(tree);
  const browserTag = detectBrowserTag();
  const prevState = await callApi(api.storage.local.get.bind(api.storage.local), [
    'bookmarkCount',
    'alertNotice',
    'lastCleanupTime',
    'lastDeletedHistoryCount'
  ]);

  const prevCount = typeof prevState.bookmarkCount === 'number' ? prevState.bookmarkCount : currentCount;
  const htmlContent = buildNetscapeHTML(tree);
  const dataUrl = toDataUrl(htmlContent);

  const today = formatLocalDate(new Date());
  const folder = await getBackupFolder();
  const latestPath = `${folder}/bookmarks_${browserTag}_latest.html`;
  const dailyPath = `${folder}/history/bookmarks_${browserTag}_${today}.html`;

  const droppedCount = prevCount - currentCount;
  const dropRatio = prevCount > 0 ? droppedCount / prevCount : 0;
  let alertNotice = prevState.alertNotice || '';

  if (triggerSource !== 'manual' && prevCount > 0 && droppedCount > 15 && dropRatio > 0.2) {
    const stamp = Date.now();
    const alertPath = `${folder}/history/bookmarks_${browserTag}_alert_${stamp}.html`;
    await saveBackupFile(dataUrl, alertPath, true);
    alertNotice = `检测到书签从 ${prevCount} 降至 ${currentCount}，已生成隔离快照（${today}）`;
  } else if (currentCount > prevCount) {
    alertNotice = '';
  }

  await saveBackupFile(dataUrl, latestPath, false);
  await saveBackupFile(dataUrl, dailyPath, true);

  const deletedHistoryCount = await cleanupExpiredHistory(RETENTION_MS, folder);
  const nowStr = new Date().toLocaleString();
  const lastCleanupTime = deletedHistoryCount > 0 ? nowStr : (prevState.lastCleanupTime || nowStr);

  const nextStatus = {
    lastBackupTime: nowStr,
    bookmarkCount: currentCount,
    browserTag,
    triggerSource,
    alertNotice,
    lastCleanupTime,
    lastDeletedHistoryCount: deletedHistoryCount,
    backupFolder: folder
  };

  await callApi(api.storage.local.set.bind(api.storage.local), nextStatus);
  return nextStatus;
}

function toDataUrl(text) {
  const utf8Bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < utf8Bytes.length; i++) {
    binary += String.fromCharCode(utf8Bytes[i]);
  }
  return `data:text/html;charset=utf-8;base64,${btoa(binary)}`;
}

function formatLocalDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function escapeHtml(str) {
  return String(str || '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function buildNetscapeHTML(rootNodes) {
  function walkChildren(nodes, depth) {
    let out = '';
    const indent = '    '.repeat(depth);

    for (const node of nodes || []) {
      if (node.url) {
        const addDate = Math.floor((node.dateAdded || Date.now()) / 1000);
        out += `${indent}<DT><A HREF="${escapeHtml(node.url)}" ADD_DATE="${addDate}">${escapeHtml(node.title || node.url)}</A>\n`;
      } else if (Array.isArray(node.children)) {
        const folderTitle = node.title || '未命名文件夹';
        out += `${indent}<DT><H3>${escapeHtml(folderTitle)}</H3>\n`;
        out += `${indent}<DL><p>\n`;
        out += walkChildren(node.children, depth + 1);
        out += `${indent}</DL><p>\n`;
      }
    }
    return out;
  }

  const topChildren = (rootNodes && rootNodes[0] && rootNodes[0].children) || rootNodes || [];
  return `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
${walkChildren(topChildren, 1)}</DL><p>`;
}

function countBookmarks(nodes) {
  let total = 0;
  for (const node of nodes || []) {
    if (node.url) total += 1;
    if (Array.isArray(node.children)) total += countBookmarks(node.children);
  }
  return total;
}