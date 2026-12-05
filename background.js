const api = globalThis.browser || globalThis.chrome;
const DEBOUNCE_ALARM = 'debounced_bookmark_backup';
const DAILY_MAINTENANCE_ALARM = 'daily_history_cleanup';
const DEBOUNCE_MINUTES = 0.2; // 约 12 秒防抖
const DAILY_INTERVAL_MINUTES = 1440; // 每 24 小时执行一次维护
const HISTORY_RETENTION_DAYS = 30;
const RETENTION_MS = HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;

// 备份根目录两种形态：
//   相对路径（如 BookmarkBackups、备份/书签）-> 写到「浏览器下载目录」下
//   绝对路径（如 D:/MyBackups、/home/x/bm） -> 直接写到该目录
// downloads.download 的 filename 只接受下载目录下的相对路径，绝对路径会被拒绝；
// 因此绝对路径一律先用相对路径占位，再由 downloads.onDeterminingFilename 重写为
// 完整限定路径（Chrome 文档明确允许 suggest 一个 fully qualified path）。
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
      sendResponse({ ok: false, error: '目录不合法：可用相对下载目录的子路径（如 备份/书签），或绝对路径（如 D:/MyBackups）；不能含 ..、"."、控制字符或 Windows 非法字符' });
      return true;
    }
    callApi(api.storage.local.set.bind(api.storage.local), { backupFolder: clean })
      .then(() => sendResponse({ ok: true, backupFolder: clean }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // 用系统「另存为」对话框挑任意目录，拿到完整绝对路径。
  // 注意：对话框会夺焦，扩展弹窗通常会关闭；结果写入 storage，重开弹窗即可看到。
  if (message.action === 'pickAbsoluteFolder') {
    pickAbsoluteFolder()
      .then((res) => sendResponse(res))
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

function isAbsolutePath(p) {
  const s = normalizePath(p);
  return /^[a-zA-Z]:(\/|$)/.test(s) || s.startsWith('/');
}

function eraseDownloadRecord(id) {
  if (!api.downloads || !api.downloads.erase || typeof id !== 'number') return;
  pendingEraseIds.delete(id);
  callApi(api.downloads.erase.bind(api.downloads), { id }).catch(() => {});
}

// 归一化相对路径 -> 归一化绝对路径，供 onDeterminingFilename 重写。
const pendingRewrite = new Map();

// 把「备份目录 + 相对文件名」解析成 { rel, abs }：
//   rel = downloads.download 的占位路径（永远在下载目录下，浏览器必收）
//   abs = 真正要写入的完整路径（由 onDeterminingFilename 重写），为 null 表示就写 rel
function resolveBackupPaths(folder, relName) {
  const f = normalizePath(folder);
  if (isAbsolutePath(f)) {
    return {
      rel: DEFAULT_BACKUP_FOLDER + '/' + relName,
      abs: f.replace(/\/+$/, '') + '/' + relName
    };
  }
  return { rel: f.replace(/\/+$/, '') + '/' + relName, abs: null };
}

// 写入一个备份文件。
// keepRecord = true ：必须保留浏览器下载记录。history/ 下的快照在 30 天后要靠
//   downloads.removeFile(id) 才能真正删掉磁盘文件；记录一旦被 erase，
//   downloads.search 找不到它、removeFile 也无从执行，保留期清理会退化成空操作。
// keepRecord = false：latest 只被覆盖、从不删除，写完即可擦除记录，避免下载列表堆积。
async function saveBackupFile(dataUrl, filename, keepRecord = false, absFilename = null) {
  const relKey = normalizePath(filename);
  const absKey = absFilename ? normalizePath(absFilename) : null;
  if (absKey) {
    if (pendingRewrite.size > 32) pendingRewrite.clear();
    pendingRewrite.set(relKey, absKey);
  }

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
    for (const item of items || []) {
      const n = normalizePath(item.filename);
      const same = n.endsWith(relKey) || (absKey && n.endsWith(absKey));
      if (item.id !== downloadId && same) {
        eraseDownloadRecord(item.id);
      }
    }
  } catch (err) {
    console.warn('下载记录去重失败:', err && err.message);
  }

  return downloadId;
}

// 绝对路径写入的关键环节：downloads.download 只收下载目录下的相对路径，
// 这里把占位相对路径重写成用户配置的完整绝对路径（Chrome 文档允许 suggest
// fully qualified path 并以此覆盖默认相对路径行为）。
if (api.downloads && api.downloads.onDeterminingFilename) {
  api.downloads.onDeterminingFilename.addListener((item, suggest) => {
    const tentRaw = item && item.filename;
    const tent = normalizePath(tentRaw);
    // 未命中重写则原样回填，保留平台原始路径分隔符
    let target = tentRaw;
    for (const [rel, abs] of pendingRewrite) {
      if (tent === rel || tent.endsWith('/' + rel)) {
        target = abs;
        pendingRewrite.delete(rel);
        break;
      }
    }
    try {
      suggest({ filename: target, conflictAction: 'overwrite' });
    } catch (err) {
      console.warn('onDeterminingFilename 重写失败，回退默认路径:', err && err.message);
    }
  });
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

// 把用户输入的备份目录清洗成安全路径。
// 支持两种形态：
//   相对路径：BookmarkBackups、备份/书签（写到下载目录下）
//   绝对路径：D:/MyBackups、/home/x/bm（直接写到该目录）
// 非法输入一律返回 null：含 '..'、"."、控制字符、Windows 非法字符、
// 盘符后无路径、段尾带点或空格、超长。
function sanitizeBackupFolder(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s) return null;
  s = s.replace(/\\/g, '/');
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 240) return null;

  let isAbs = false;
  let prefix = '';
  const winDrive = s.match(/^([a-zA-Z]:)(\/|$)/);
  if (winDrive) {
    isAbs = true;
    prefix = winDrive[1];
    s = s.slice(winDrive[1].length);
  } else if (s.startsWith('/')) {
    isAbs = true;
    prefix = '';
  }

  // 非法字符检查（盘符冒号已剥离，此处出现 ':' 即非法）
  if (/[\x00-\x1f<>:"|?*]/.test(s)) return null;

  s = s.replace(/^\/+|\/+$/g, '');
  if (!s) return null;
  const segs = s.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return null;
    if (seg.endsWith('.') || seg.endsWith(' ')) return null;
  }
  const rel = segs.join('/');
  return isAbs ? (prefix ? prefix + '/' + rel : '/' + rel) : rel;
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
// 带斜杠的路径匹配不上。取「最后一段」作查询词，对相对/绝对路径都成立
//（BookmarkBackups、备份/书签、D:/MyBackups 分别取到 BookmarkBackups、书签、MyBackups）。
function folderQuerySegment(folder) {
  const s = normalizePath(folder || DEFAULT_BACKUP_FOLDER).replace(/\/+$/, '');
  const segs = s.split('/').filter(Boolean);
  return segs[segs.length - 1] || DEFAULT_BACKUP_FOLDER;
}

function isExpiredHistoryItem(item, cutoffMs, folders) {
  const list = Array.isArray(folders) ? folders : [folders || DEFAULT_BACKUP_FOLDER];
  const filename = normalizePath(item.filename);
  const hit = list.some((f) => filename.includes(normalizePath(f).replace(/\/+$/, '') + '/history/'));
  if (!hit) {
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

  // 绝对路径模式下，重写失败的文件会落在默认目录，故两处都扫
  const roots = [folder];
  if (isAbsolutePath(folder)) roots.push(DEFAULT_BACKUP_FOLDER);

  const cutoffMs = Date.now() - retentionMs;
  const seen = new Set();
  const items = [];
  for (const root of roots) {
    let found = [];
    try {
      found = await callApi(api.downloads.search.bind(api.downloads), {
        query: [folderQuerySegment(root)]
      });
    } catch (_) {}
    for (const it of found || []) {
      if (!seen.has(it.id)) {
        seen.add(it.id);
        items.push(it);
      }
    }
  }

  let removedCount = 0;
  for (const item of items) {
    if (!isExpiredHistoryItem(item, cutoffMs, roots)) {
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
  const latest = resolveBackupPaths(folder, `bookmarks_${browserTag}_latest.html`);
  const daily = resolveBackupPaths(folder, `history/bookmarks_${browserTag}_${today}.html`);

  const droppedCount = prevCount - currentCount;
  const dropRatio = prevCount > 0 ? droppedCount / prevCount : 0;
  let alertNotice = prevState.alertNotice || '';

  if (triggerSource !== 'manual' && prevCount > 0 && droppedCount > 15 && dropRatio > 0.2) {
    const stamp = Date.now();
    const alert = resolveBackupPaths(folder, `history/bookmarks_${browserTag}_alert_${stamp}.html`);
    await saveBackupFile(dataUrl, alert.rel, true, alert.abs);
    alertNotice = `检测到书签从 ${prevCount} 降至 ${currentCount}，已生成隔离快照（${today}）`;
  } else if (currentCount > prevCount) {
    alertNotice = '';
  }

  await saveBackupFile(dataUrl, latest.rel, false, latest.abs);
  await saveBackupFile(dataUrl, daily.rel, true, daily.abs);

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

// 用系统「另存为」对话框挑一个目录，读回完整绝对路径后作为备份目录。
// 之所以用 saveAs 探测而不是 showDirectoryPicker：后者只暴露目录名，
// 浏览器刻意不给扩展绝对路径，无法满足「写到任意目录」的需求。
async function pickAbsoluteFolder() {
  const probeRel = DEFAULT_BACKUP_FOLDER + '/__pick_dir_probe.html';
  const id = await callApi(api.downloads.download.bind(api.downloads), {
    url: toDataUrl('<!doctype html><meta charset="utf-8"><title>选择备份目录</title><p>这是目录探测文件，可安全删除。</p>'),
    filename: probeRel,
    conflictAction: 'overwrite',
    saveAs: true
  });
  if (typeof id !== 'number') {
    return { ok: false, error: '未能打开目录选择对话框' };
  }

  const deadline = Date.now() + 120000;
  let item = null;
  while (Date.now() < deadline) {
    const list = await callApi(api.downloads.search.bind(api.downloads), { id });
    item = list && list[0];
    if (item && (item.state === 'complete' || item.state === 'interrupted')) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  try { await callApi(api.downloads.removeFile.bind(api.downloads), id); } catch (_) {}
  try { await callApi(api.downloads.erase.bind(api.downloads), { id }); } catch (_) {}

  if (!item || item.state !== 'complete' || !item.filename) {
    return { ok: false, error: '未完成目录选择（已取消或超时）' };
  }

  const abs = normalizePath(item.filename);
  const dir = abs.slice(0, abs.lastIndexOf('/'));
  const clean = sanitizeBackupFolder(dir);
  if (!clean) return { ok: false, error: '所选目录不合法' };

  await callApi(api.storage.local.set.bind(api.storage.local), { backupFolder: clean });
  return { ok: true, backupFolder: clean };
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
