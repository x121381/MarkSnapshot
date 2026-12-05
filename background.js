const api = globalThis.browser || globalThis.chrome;
const DEBOUNCE_ALARM = 'debounced_bookmark_backup';
const DAILY_MAINTENANCE_ALARM = 'daily_history_cleanup';
const DEBOUNCE_MINUTES = 0.2; // 约 12 秒防抖
const DAILY_INTERVAL_MINUTES = 1440; // 每 24 小时执行一次维护
const HISTORY_RETENTION_DAYS = 30;
const RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

// 两种落盘模式：
//   fs        —— 用户在弹窗里选过目录，句柄存在 IndexedDB，用 File System Access API
//                直接写文件，不经过 downloads，因此全程无任何弹窗。
//   downloads —— 未选目录时的默认模式，写「下载目录/<backupFolder>/」，同样无弹窗。
// 绝不能用 downloads.onDeterminingFilename 把下载重写到下载目录之外：
// Chrome 对这类下载每次都会弹保存确认，用户看到的就是「点备份却弹选择路径」。
const DEFAULT_BACKUP_FOLDER = 'BookmarkBackups';
const FS_DB = 'mark-snapshot-fs';
const FS_STORE = 'handles';
const FS_KEY = 'backupDir';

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

// ---- IndexedDB：存放用户选定的目录句柄 ----
// FileSystemDirectoryHandle 可结构化克隆，能直接存进 IndexedDB；
// 弹窗与 service worker 同源，共用这份存储。

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(FS_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(FS_STORE)) {
        req.result.createObjectStore(FS_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FS_STORE, 'readonly');
    const r = tx.objectStore(FS_STORE).get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function idbSet(key, value) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FS_STORE, 'readwrite');
    tx.objectStore(FS_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDel(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(FS_STORE, 'readwrite');
    tx.objectStore(FS_STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// 取出可写的目录句柄。权限已被用户授予时 queryPermission 直接返回 granted，
// 无需任何用户手势；一旦降级为 prompt 就无法在 service worker 里重新申请，
// 只能回退到下载目录模式。
async function getWritableDirHandle() {
  let handle = null;
  try {
    handle = await idbGet(FS_KEY);
  } catch (_) {
    return null;
  }
  if (!handle || typeof handle.queryPermission !== 'function') return null;

  try {
    let perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm === 'granted') return handle;
    perm = await handle.requestPermission({ mode: 'readwrite' });
    if (perm === 'granted') return handle;
  } catch (_) {}
  return null;
}

// 在选定目录下按相对路径写文件，自动创建缺失的子目录。
async function fsWriteFile(rootHandle, relPath, text) {
  const parts = String(relPath).split('/').filter(Boolean);
  const fileName = parts.pop();
  if (!fileName) throw new Error('空文件名');
  let dir = rootHandle;
  for (const part of parts) {
    dir = await dir.getDirectoryHandle(part, { create: true });
  }
  const fileHandle = await dir.getFileHandle(fileName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(text);
  await writable.close();
}

function isExpiredHistoryName(name, cutoffMs) {
  const base = String(name || '');
  const dateMatch = base.match(/(\d{4}-\d{2}-\d{2})/);
  if (dateMatch) {
    const fileDateMs = new Date(`${dateMatch[1]}T00:00:00`).getTime();
    if (!Number.isNaN(fileDateMs)) return fileDateMs < cutoffMs;
  }
  const stampMatch = base.match(/_alert_(\d{10,})\.html$/);
  if (stampMatch) {
    const stampMs = Number(stampMatch[1]);
    if (!Number.isNaN(stampMs)) return stampMs < cutoffMs;
  }
  return false;
}

// 清理选定目录下的 history/ 过期快照。
async function fsCleanupExpired(rootHandle, retentionMs) {
  let historyDir;
  try {
    historyDir = await rootHandle.getDirectoryHandle('history', { create: false });
  } catch (_) {
    return 0;
  }

  const cutoffMs = Date.now() - retentionMs;
  let removed = 0;
  try {
    for await (const [name, entry] of historyDir.entries()) {
      if (!entry || entry.kind !== 'file') continue;
      if (!isExpiredHistoryName(name, cutoffMs)) continue;
      try {
        await historyDir.removeEntry(name);
        removed += 1;
      } catch (err) {
        console.warn('删除过期快照失败:', name, err && err.message);
      }
    }
  } catch (err) {
    console.warn('枚举 history 目录失败:', err && err.message);
  }
  return removed;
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
      .then(() => collectStatus())
      .then((status) => sendResponse({ ok: true, status }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.action === 'setSettings') {
    const clean = sanitizeBackupFolder(message.backupFolder);
    if (!clean) {
      sendResponse({ ok: false, error: '子目录不合法：可用 备份/书签 这类相对路径；不能含 ..、"."、控制字符或 Windows 非法字符' });
      return true;
    }
    callApi(api.storage.local.set.bind(api.storage.local), { backupFolder: clean })
      .then(() => sendResponse({ ok: true, backupFolder: clean }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // 弹窗选完目录后，把句柄与展示名同步进来（句柄本身由弹窗写入 IndexedDB）
  if (message.action === 'setPickedDir') {
    callApi(api.storage.local.set.bind(api.storage.local), { backupDirName: message.dirName || '' })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (message.action === 'clearPickedDir') {
    idbDel(FS_KEY)
      .then(() => callApi(api.storage.local.set.bind(api.storage.local), { backupDirName: '' }))
      .then(() => sendResponse({ ok: true }))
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

// 写入一个备份文件（downloads 模式）。
// keepRecord = true ：必须保留浏览器下载记录。history/ 下的快照在 30 天后要靠
//   downloads.removeFile(id) 才能真正删掉磁盘文件；记录一旦被 erase，
//   downloads.search 找不到它、removeFile 也无从执行，保留期清理会退化成空操作。
// keepRecord = false：latest 只被覆盖、从不删除，写完即可擦除记录，避免下载列表堆积。
async function saveViaDownloads(text, filename, keepRecord = false) {
  const dataUrl = toDataUrl(text);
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

// 统一写入入口：优先 FS 直写（无弹窗），否则回退 downloads（同样无弹窗）。
async function saveBackupFile(text, relPath, keepRecord = false) {
  const dirHandle = await getWritableDirHandle();
  if (dirHandle) {
    try {
      await fsWriteFile(dirHandle, relPath, text);
      return { mode: 'fs', path: relPath };
    } catch (err) {
      console.warn('FS 直写失败，回退下载目录:', err && err.message);
    }
  }
  await saveViaDownloads(text, DEFAULT_BACKUP_FOLDER + '/' + relPath, keepRecord);
  return { mode: 'downloads', path: DEFAULT_BACKUP_FOLDER + '/' + relPath };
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

// 把用户输入的相对子目录清洗成安全路径。
// 只接受相对路径（绝对路径改由「选择目录」的 FS 句柄承担，避免 downloads 弹窗）。
function sanitizeBackupFolder(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s) return null;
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

async function collectStatus() {
  const got = await callApi(api.storage.local.get.bind(api.storage.local), [
    'browserTag',
    'bookmarkCount',
    'lastBackupTime',
    'alertNotice',
    'lastCleanupTime',
    'lastDeletedHistoryCount',
    'backupFolder',
    'backupDirName'
  ]);
  const dirHandle = await getWritableDirHandle();
  const folder = sanitizeBackupFolder(got.backupFolder) || DEFAULT_BACKUP_FOLDER;
  return {
    ...got,
    backupFolder: folder,
    backupMode: dirHandle ? 'fs' : 'downloads',
    backupDirName: dirHandle ? (got.backupDirName || dirHandle.name || '已选目录') : ''
  };
}

// downloads.search 的 query 是纯子串匹配，Windows 下落盘路径用反斜杠，
// 带斜杠的相对路径匹配不上。故只取首段作为查询词，精确匹配交给 endsWith。
function folderQuerySegment(folder) {
  const s = normalizePath(folder || DEFAULT_BACKUP_FOLDER).replace(/\/+$/, '');
  const segs = s.split('/').filter(Boolean);
  return segs[0] || DEFAULT_BACKUP_FOLDER;
}

function isExpiredHistoryItem(item, cutoffMs, folder = DEFAULT_BACKUP_FOLDER) {
  const filename = normalizePath(item.filename);
  if (!filename.includes(normalizePath(folder).replace(/\/+$/, '') + '/history/')) {
    return false;
  }

  const base = filename.slice(filename.lastIndexOf('/') + 1);
  if (isExpiredHistoryName(base, cutoffMs)) return true;
  if (/(\d{4}-\d{2}-\d{2})/.test(base) || /_alert_(\d{10,})\.html$/.test(base)) return false;

  const startTimeMs = item.startTime ? new Date(item.startTime).getTime() : NaN;
  return !Number.isNaN(startTimeMs) && startTimeMs < cutoffMs;
}

async function downloadsCleanupExpired(retentionMs, folder) {
  if (!api.downloads || !api.downloads.search) return 0;

  const cutoffMs = Date.now() - retentionMs;
  let items = [];
  try {
    items = await callApi(api.downloads.search.bind(api.downloads), {
      query: [folderQuerySegment(folder)]
    });
  } catch (_) {
    return 0;
  }

  let removedCount = 0;
  for (const item of items || []) {
    if (!isExpiredHistoryItem(item, cutoffMs, folder)) continue;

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

async function cleanupExpiredHistory(retentionMs = RETENTION_MS, folder = DEFAULT_BACKUP_FOLDER) {
  let removed = 0;
  const dirHandle = await getWritableDirHandle();
  if (dirHandle) {
    removed += await fsCleanupExpired(dirHandle, retentionMs);
  }
  removed += await downloadsCleanupExpired(retentionMs, folder);
  return removed;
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

// 清掉历史版本遗留的备份下载记录。
// v1.4/v1.5 用 downloads.download 写备份，记录会一直躺在 chrome://downloads 里
// 显示默认下载目录，看着像「备份跑到默认地址去了」。v1.6 起改用 FS 直写，
// 不再产生下载记录；这里把旧记录一并擦掉（只擦记录，不动磁盘上的文件）。
async function purgeStaleDownloadRecords() {
  if (!api.downloads || !api.downloads.search || !api.downloads.erase) return 0;

  let items = [];
  try {
    items = await callApi(api.downloads.search.bind(api.downloads), { query: ['bookmarks_'] });
  } catch (_) {
    return 0;
  }

  let purged = 0;
  for (const item of items || []) {
    const name = normalizePath(item.filename);
    const base = name.slice(name.lastIndexOf('/') + 1);
    if (!/^bookmarks_.+\.html$/.test(base)) continue;
    try {
      await callApi(api.downloads.erase.bind(api.downloads), { id: item.id });
      purged += 1;
    } catch (_) {}
  }
  return purged;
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

  const today = formatLocalDate(new Date());
  const folder = await getBackupFolder();
  const latestRel = `bookmarks_${browserTag}_latest.html`;
  const dailyRel = `history/bookmarks_${browserTag}_${today}.html`;

  const droppedCount = prevCount - currentCount;
  const dropRatio = prevCount > 0 ? droppedCount / prevCount : 0;
  let alertNotice = prevState.alertNotice || '';

  if (triggerSource !== 'manual' && prevCount > 0 && droppedCount > 15 && dropRatio > 0.2) {
    const stamp = Date.now();
    const alertRel = `history/bookmarks_${browserTag}_alert_${stamp}.html`;
    await saveBackupFile(htmlContent, alertRel, true);
    alertNotice = `检测到书签从 ${prevCount} 降至 ${currentCount}，已生成隔离快照（${today}）`;
  } else if (currentCount > prevCount) {
    alertNotice = '';
  }

  const latestResult = await saveBackupFile(htmlContent, latestRel, false);
  await saveBackupFile(htmlContent, dailyRel, true);

  // FS 直写模式下，历史版本遗留的下载记录会误导用户以为写到了默认目录，这里清掉
  if (latestResult.mode === 'fs') {
    await purgeStaleDownloadRecords();
  }

  const deletedHistoryCount = await cleanupExpiredHistory(RETENTION_MS, folder);
  const nowStr = new Date().toLocaleString();
  const lastCleanupTime = deletedHistoryCount > 0 ? nowStr : (prevState.lastCleanupTime || nowStr);

  const dirHandle = await getWritableDirHandle();
  // 给用户看真实落点：FS 模式显示「已选目录名/文件名」，下载模式显示「下载目录/相对路径」
  const displayPath = latestResult.mode === 'fs'
    ? '已选目录「' + (dirHandle ? dirHandle.name : '?') + '」/' + latestResult.path
    : '下载目录/' + latestResult.path;

  const nextStatus = {
    lastBackupTime: nowStr,
    bookmarkCount: currentCount,
    browserTag,
    triggerSource,
    alertNotice,
    lastCleanupTime,
    lastDeletedHistoryCount: deletedHistoryCount,
    backupFolder: folder,
    backupMode: latestResult.mode,
    lastBackupPath: displayPath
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
