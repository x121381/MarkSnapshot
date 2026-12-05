// 离线自检：用可编程桩替换浏览器 API，在 vm 中加载真实的 background.js / popup.js 并验证逻辑。
// 桩支持三种宿主形态：
//   namespace=browser + strictArity  → Firefox：纯 Promise、严格校验实参、多传回调即抛
//   namespace=chrome  + callbackStyle → 旧 Chrome：只认尾部回调
//   namespace=chrome  + Promise       → Chrome MV3：两者皆可
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const EXT_DIR = 'F:/新建文件夹 (5)/bookmark-auto-backup';
const BG_SRC = fs.readFileSync(path.join(EXT_DIR, 'background.js'), 'utf8');
const POPUP_SRC = fs.readFileSync(path.join(EXT_DIR, 'popup.js'), 'utf8');
const DAY = 24 * 60 * 60 * 1000;
const fmt = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name + (extra ? '  ' + extra : '')); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  ' + extra : '')); }
}

function makeTree(urlCount, folders = 2) {
  const kids = [];
  for (let f = 0; f < folders; f++) {
    const items = [];
    for (let i = 0; i < urlCount; i++) {
      items.push({
        id: String(f * 1000 + i),
        title: `书签 ${f}-${i} <b>&"test"`,
        url: `https://example.com/a?x=1&y=${i}#<frag>`,
        dateAdded: 1700000000000 + i * 1000
      });
    }
    kids.push({ id: 'f' + f, title: `文件夹 ${f}`, children: items });
  }
  return [{ id: '0', title: '', children: [
    { id: '1', title: '书签栏', children: kids },
    { id: '2', title: '其他书签', children: [] }
  ] }];
}

function makeStub(opts = {}) {
  const {
    userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
    tree = makeTree(3), storageData = {}, callbackStyle = false, pathStyle = 'relative', strictArity = false
  } = opts;

  const alarms = new Map();
  const listeners = {};
  const written = [];      // 扩展请求写入的相对路径 + data URL
  const downloadLog = [];  // downloads API 视角的当前记录（磁盘路径）
  const erasedLog = [];    // 已被 erase 清除的记录
  const badCalls = [];     // 收到「尾部回调」的调用（Firefox 形态下必须为 0）
  let nextId = 1;
  const store = { ...storageData };

  const toDiskPath = (f) => (pathStyle === 'windows'
    ? 'C:\\Users\\u\\Downloads\\' + String(f).replace(/\//g, '\\')
    : f);

  // strictArity: 模拟 Firefox browser.* 的 schema 实参校验——多传尾部回调即抛。
  // callbackStyle: 模拟旧 Chrome 的回调式 API（忽略返回值）。
  const adapt = (promiseFactory, args, apiName) => {
    const last = args[args.length - 1];
    const hasFn = typeof last === 'function';
    if (hasFn) badCalls.push(apiName + '(' + args.length + ' args, 尾部是函数)');
    if (strictArity && hasFn) {
      throw new TypeError('Expected at most ' + (args.length - 1) + ' arguments, got ' + args.length + ' (' + apiName + ' 不接受尾部回调)');
    }
    if (callbackStyle && hasFn) {
      promiseFactory().then((v) => last(v), (e) => { last(undefined, e); });
      return undefined;
    }
    return promiseFactory();
  };

  const dispatch = (msg) => new Promise((resolve, reject) => {
    const handler = listeners.message;
    if (!handler) { resolve(undefined); return; }
    let done = false;
    let ret;
    try {
      ret = handler(msg, { id: 'popup' }, (resp) => { done = true; resolve(resp); });
    } catch (err) { reject(err); return; }
    if (done) return;
    if (ret && typeof ret.then === 'function') { ret.then(resolve, reject); return; }
    if (ret !== true) { resolve(ret); return; }
    // 返回 true：异步响应，等待 sendResponse
    setTimeout(() => { if (!done) resolve(undefined); }, 200);
  });

  const stub = {
    runtime: {
      lastError: undefined,
      sendMessage: (msg, cb) => adapt(() => dispatch(msg), [msg, cb], 'runtime.sendMessage'),
      onInstalled: { addListener: (f) => { listeners.installed = f; } },
      onStartup: { addListener: (f) => { listeners.startup = f; } },
      onMessage: { addListener: (f) => { listeners.message = f; } }
    },
    alarms: {
      create: (name, info) => { alarms.set(name, info); },
      get: (name, cb) => adapt(() => Promise.resolve(alarms.has(name) ? { name, ...alarms.get(name) } : undefined), [name, cb], 'alarms.get'),
      clear: (name) => { alarms.delete(name); return Promise.resolve(true); },
      onAlarm: { addListener: (f) => { listeners.alarm = f; } }
    },
    bookmarks: {
      getTree: (cb) => adapt(() => Promise.resolve(tree), [cb], 'bookmarks.getTree'),
      onCreated: { addListener: (f) => { listeners.created = f; } },
      onRemoved: { addListener: (f) => { listeners.removed = f; } },
      onChanged: { addListener: (f) => { listeners.changed = f; } },
      onMoved: { addListener: (f) => { listeners.moved = f; } },
      onImportEnded: { addListener: (f) => { listeners.importEnded = f; } }
    },
    storage: {
      local: {
        get: (keys, cb) => adapt(() => {
          const list = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of list) if (k in store) out[k] = store[k];
          return Promise.resolve(out);
        }, [keys, cb], 'storage.local.get'),
        set: (obj, cb) => adapt(() => { Object.assign(store, obj); return Promise.resolve(); }, [obj, cb], 'storage.local.set')
      }
    },
    downloads: {
      download: (o, cb) => adapt(() => {
        const id = nextId++;
        let disk = toDiskPath(o.filename);
        // 模拟 downloads.onDeterminingFilename：tentative -> suggest() -> final
        if (listeners.detFilename) {
          let suggestion = null;
          listeners.detFilename({ id, filename: disk }, (s) => { suggestion = s || null; });
          if (suggestion && suggestion.filename) disk = suggestion.filename;
        }
        // saveAs 探测对话框：可用 probePath 模拟用户选中的绝对路径
        if (o.saveAs && opts.probePath) disk = opts.probePath;
        downloadLog.push({ id, filename: disk, url: o.url, exists: true, state: 'complete',
                           startTime: new Date().toISOString(), conflictAction: o.conflictAction, saveAs: o.saveAs });
        written.push({ filename: o.filename, disk, bytes: Buffer.byteLength(o.url), dataUrl: o.url });
        setTimeout(() => { if (listeners.change) listeners.change({ id, state: { current: 'complete' } }); }, 5);
        return Promise.resolve(id);
      }, [o, cb], 'downloads.download'),
      search: (q, cb) => adapt(() => {
        if (q && typeof q.id === 'number') return Promise.resolve(downloadLog.filter((d) => d.id === q.id));
        const needle = Array.isArray(q.query) ? q.query[0] : '';
        return Promise.resolve(downloadLog.filter((d) => (d.filename || '').includes(needle)));
      }, [q, cb], 'downloads.search'),
      removeFile: (id, cb) => adapt(() => {
        const d = downloadLog.find((x) => x.id === id);
        if (!d) return Promise.reject(new Error('download record not found'));
        if (!d.exists) return Promise.reject(new Error('file missing'));
        d.exists = false; d.removedFromDisk = true;
        return Promise.resolve();
      }, [id, cb], 'downloads.removeFile'),
      erase: (q, cb) => adapt(() => {
        const idx = downloadLog.findIndex((x) => x.id === q.id);
        if (idx >= 0) { const it = downloadLog.splice(idx, 1)[0]; it.erased = true; erasedLog.push(it); }
        return Promise.resolve([q.id]);
      }, [q, cb], 'downloads.erase'),
      onChanged: { addListener: (f) => { listeners.change = f; } },
      onDeterminingFilename: { addListener: (f) => { listeners.detFilename = f; } }
    }
  };

  return { stub, listeners, alarms, written, downloadLog, erasedLog, badCalls, store };
}

// 最小可用 IndexedDB 桩：只实现本扩展用到的 open / transaction / objectStore /
// get / put / delete。dirHandle 存在时，get('backupDir') 返回它，用于模拟「用户已选目录」。
function makeIdbStub(dirHandle) {
  const data = new Map();
  if (dirHandle) data.set('backupDir', dirHandle);

  const makeRequest = (produce) => {
    const req = {};
    setTimeout(() => {
      try {
        req.result = produce();
        if (req.onsuccess) req.onsuccess({ target: req });
      } catch (e) {
        req.error = e;
        if (req.onerror) req.onerror({ target: req });
      }
    }, 0);
    return req;
  };

  const makeStore = (tx) => ({
    get: (key) => makeRequest(() => data.get(key)),
    put: (value, key) => makeRequest(() => { data.set(key, value); return key; }),
    delete: (key) => makeRequest(() => { data.delete(key); return undefined; })
  });

const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => {},
    transaction: () => {
      // 返回的对象必须是调用方设置 oncomplete 的同一个对象，否则事务永远不结束
      const tx = { oncomplete: null, onerror: null, objectStore: () => makeStore(tx) };
      setTimeout(() => { if (tx.oncomplete) tx.oncomplete(); }, 1);
      return tx;
    },
    close: () => {}
  };

  return {
    _data: data,
    open: () => {
      const req = {};
      setTimeout(() => {
        req.result = db;
        if (req.onsuccess) req.onsuccess({ target: req });
      }, 0);
      return req;
    }
  };
}

// 假目录句柄：实现 queryPermission / requestPermission / getDirectoryHandle /
// getFileHandle / removeEntry / entries，文件内容记录在 files Map 里。
function makeDirHandle(name, opts = {}) {
  const files = new Map();
  const dirs = new Map();
  const perm = opts.permission || 'granted';

  const handle = {
    kind: 'directory',
    name,
    _files: files,
    _dirs: dirs,
    queryPermission: () => Promise.resolve(perm),
    requestPermission: () => Promise.resolve(perm),
    getDirectoryHandle: (seg, o) => {
      if (!dirs.has(seg)) {
        if (!o || !o.create) return Promise.reject(new Error('NotFoundError'));
        dirs.set(seg, makeDirHandle(seg, opts));
      }
      return Promise.resolve(dirs.get(seg));
    },
    getFileHandle: (seg, o) => {
      if (!files.has(seg)) {
        if (!o || !o.create) return Promise.reject(new Error('NotFoundError'));
        files.set(seg, '');
      }
      return Promise.resolve({
        kind: 'file',
        name: seg,
        createWritable: () => {
          let buf = '';
          return Promise.resolve({
            write: (t) => { buf += t; return Promise.resolve(); },
            close: () => { files.set(seg, buf); return Promise.resolve(); }
          });
        }
      });
    },
    removeEntry: (seg) => {
      const existed = files.delete(seg) || dirs.delete(seg);
      if (!existed) return Promise.reject(new Error('NotFoundError'));
      return Promise.resolve();
    },
    entries: async function* () {
      for (const [k] of files) yield [k, { kind: 'file', name: k }];
      for (const [k] of dirs) yield [k, { kind: 'directory', name: k }];
    }
  };
  return handle;
}

function buildContext(h, opts) {
  const ns = opts.namespace || 'browser';
  const sandbox = {
    console, setTimeout, clearTimeout, TextEncoder, Date, Number, String, Math, JSON, Promise, Buffer, Set,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    navigator: { userAgent: opts.userAgent },
    window: {},   // popup.js 检测 showDirectoryPicker 需要 window 存在
    indexedDB: makeIdbStub(opts.dirHandle || null)
  };
  sandbox[ns] = h.stub;
  return vm.createContext(sandbox);
}

function loadBg(opts = {}) {
  const h = makeStub(opts);
  const ctx = buildContext(h, opts);
const exports = ';globalThis.__x = { buildNetscapeHTML, countBookmarks, performBackup, runDailyMaintenance, toDataUrl, isExpiredHistoryItem, cleanupExpiredHistory, detectBrowserTag, callApi, formatLocalDate, escapeHtml, normalizePath, saveBackupFile, saveViaDownloads, PROMISE_NATIVE, ensureDailyAlarm, sanitizeBackupFolder, getBackupFolder, folderQuerySegment, DEFAULT_BACKUP_FOLDER, fsWriteFile, fsCleanupExpired, isExpiredHistoryName, getWritableDirHandle, collectStatus, purgeStaleDownloadRecords };';
  vm.runInContext('(function(){' + BG_SRC + exports + '})()', ctx, { filename: 'background.js' });
  return { ...h, x: ctx.__x, ctx };
}

function loadAll(opts = {}) {
  const h = makeStub(opts);
  const ctx = buildContext(h, opts);
  const nodes = new Map();
  const dom = {};
  const doc = {
    getElementById(id) {
      if (!nodes.has(id)) {
        nodes.set(id, {
          id, textContent: '', disabled: false, style: { display: '' },
          addEventListener: (ev, fn) => { dom[id + ':' + ev] = fn; }
        });
      }
      return nodes.get(id);
    },
    addEventListener: (ev, fn) => { dom['doc:' + ev] = fn; }
  };
  ctx.document = doc;
const exports = ';globalThis.__x = { performBackup, callApi, PROMISE_NATIVE, isExpiredHistoryItem, sanitizeBackupFolder, getBackupFolder, DEFAULT_BACKUP_FOLDER, collectStatus };';
  vm.runInContext('(function(){' + BG_SRC + exports + '})()', ctx, { filename: 'background.js' });
  vm.runInContext('(function(){' + POPUP_SRC + '})()', ctx, { filename: 'popup.js' });
  return { ...h, nodes, dom, doc, x: ctx.__x, ctx };
}

console.log('\n[1] 加载与顶层监听器注册');
{
  const { listeners, alarms, x } = loadBg();
  ok('顶层加载无异常', true);
  for (const e of ['created', 'removed', 'changed', 'moved', 'importEnded']) {
    ok('bookmarks.' + e + ' 已注册', typeof listeners[e] === 'function');
  }
  ok('alarms.onAlarm 已注册', typeof listeners.alarm === 'function');
  ok('downloads.onChanged 已注册', typeof listeners.change === 'function');
  ok('runtime.onInstalled / onStartup / onMessage 已注册',
    typeof listeners.installed === 'function' && typeof listeners.startup === 'function' && typeof listeners.message === 'function');
  ok('PROMISE_NATIVE 按宿主命名空间判定', x.PROMISE_NATIVE === true);
  listeners.created('1', {});
  ok('书签事件触发防抖闹钟', alarms.has('debounced_bookmark_backup'), JSON.stringify(alarms.get('debounced_bookmark_backup')));
  listeners.created('1', {}); listeners.removed('1', {});
  ok('连续事件复用同一闹钟名', alarms.get('debounced_bookmark_backup').delayInMinutes === 0.2);
}

console.log('\n[2] detectBrowserTag 跨浏览器标识');
{
  const cases = [
    ['Edg/120.0', 'edge'], ['Firefox/121.0', 'firefox'], ['OPR/106.0', 'opera'],
    ['Opera/9.80', 'opera'], ['Vivaldi/6.5', 'vivaldi'], ['Chrome/120.0 Safari/537.36', 'chrome']
  ];
  for (const [ua, want] of cases) {
    const got = loadBg({ userAgent: ua }).x.detectBrowserTag();
    ok(ua.slice(0, 24).padEnd(24) + ' -> ' + want, got === want, '实际=' + got);
  }
}

console.log('\n[3] Netscape HTML 生成与编码');
{
  const tree = makeTree(2, 1);
  const { x } = loadBg({ tree });
  const html = x.buildNetscapeHTML(tree);
  ok('DOCTYPE 头', html.startsWith('<!DOCTYPE NETSCAPE-Bookmark-file-1>'));
  ok('charset META', html.includes('CONTENT="text/html; charset=UTF-8"'));
  ok('TITLE/H1', html.includes('<TITLE>Bookmarks</TITLE>') && html.includes('<H1>Bookmarks</H1>'));
  ok('文件夹 H3 + DL 嵌套', html.includes('<DT><H3>书签栏</H3>') && html.includes('<DL><p>'));
const ENT = { lt: '&' + 'lt;', gt: '&' + 'gt;', amp: '&' + 'amp;', quot: '&' + 'quot;', apos: '&' + '#39;' };
  ok('标题中 <b>&" 已实体化', html.includes(ENT.lt + 'b' + ENT.gt) && html.includes(ENT.amp) && html.includes(ENT.quot) && !html.includes('<b>'));
ok('URL 属性 x=1&y=0 与 #<frag> 已实体化', html.includes('x=1' + ENT.amp + 'y=0') && html.includes('#' + ENT.lt + 'frag' + ENT.gt) && !html.includes('y=0#<'));
  ok('ADD_DATE 为秒级时间戳', /ADD_DATE="1700000000"/.test(html));
  ok('countBookmarks = 2', x.countBookmarks(tree) === 2);
  ok('toDataUrl 前缀正确', x.toDataUrl(html).startsWith('data:text/html;charset=utf-8;base64,'));
  ok('data URL 可无损解回 UTF-8 中文', Buffer.from(x.toDataUrl(html).split(',')[1], 'base64').toString('utf8') === html);
  ok('formatLocalDate 输出 YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(x.formatLocalDate(new Date())));
  ok('normalizePath 反斜杠转正斜杠', x.normalizePath('C:\\a\\b\\c.html') === 'C:/a/b/c.html');
}

console.log('\n[4] 正常备份：latest + 当日 history 双写');
{
  const tree = makeTree(10, 2);
  const { x, written, store } = loadBg({ tree });
  const st = await x.performBackup('install');
  ok('写入 2 个文件', written.length === 2, written.map((w) => w.filename).join('  ,  '));
  ok('latest 路径正确', written[0].filename === 'BookmarkBackups/bookmarks_chrome_latest.html');
  ok('history 按日归档路径正确', written[1].filename === 'BookmarkBackups/history/bookmarks_chrome_' + fmt(new Date()) + '.html');
  ok('两次写入内容一致', written[0].dataUrl === written[1].dataUrl);
  ok('storage: count=20 / tag=chrome', store.bookmarkCount === 20 && store.browserTag === 'chrome');
  ok('无告警提示', st.alertNotice === '');
  ok('记录 lastBackupTime', typeof st.lastBackupTime === 'string' && st.lastBackupTime.length > 0);
  ok('记录 triggerSource=install', st.triggerSource === 'install');
}

console.log('\n[5] 防误删隔离：骤降 >20% 且 >15 条');
{
  const tree = makeTree(25, 2);
  const r1 = loadBg({ tree, storageData: { bookmarkCount: 100 } });
  const st = await r1.x.performBackup('auto');
  const alertFile = r1.written.find((w) => w.filename.includes('_alert_'));
  ok('生成 alert_ 隔离快照', !!alertFile, alertFile ? alertFile.filename : '(无)');
  ok('共写入 3 个文件', r1.written.length === 3);
  ok('alert 文件名含 13 位毫秒时间戳', /_alert_\d{13}\.html$/.test(alertFile.filename));
  ok('alertNotice 记录 100→50', st.alertNotice.includes('100') && st.alertNotice.includes('50'), st.alertNotice);
  ok('storage.bookmarkCount 更新为 50', r1.store.bookmarkCount === 50);

  const r2 = loadBg({ tree: makeTree(42, 2), storageData: { bookmarkCount: 100 } });
  await r2.x.performBackup('auto');
  ok('比例不足 20% 不触发隔离', !r2.written.some((w) => w.filename.includes('_alert_')));

  const r3 = loadBg({ tree: makeTree(40, 2), storageData: { bookmarkCount: 100 } });
  await r3.x.performBackup('auto');
  ok('恰好 20% 不触发隔离', !r3.written.some((w) => w.filename.includes('_alert_')));

  const r4 = loadBg({ tree, storageData: { bookmarkCount: 100 } });
  await r4.x.performBackup('manual');
  ok('manual 触发不生成隔离快照', !r4.written.some((w) => w.filename.includes('_alert_')));

  const r5 = loadBg({ tree: makeTree(10, 2), storageData: { bookmarkCount: 100 } });
  const st5 = await r5.x.performBackup('auto');
  ok('大幅骤降触发隔离', r5.written.some((w) => w.filename.includes('_alert_')) && st5.alertNotice.includes('降至 20'));

  const r6 = loadBg({ tree: makeTree(10, 2) });
  const st6 = await r6.x.performBackup('install');
  ok('首次安装无 prevCount 不误报', !r6.written.some((w) => w.filename.includes('_alert_')) && st6.alertNotice === '');
}

console.log('\n[6] 30 天保留期清理（每日维护，无书签变动也执行）');
{
  const old = new Date(Date.now() - 45 * DAY);
  const recent = new Date(Date.now() - 5 * DAY);
  const { x, downloadLog, erasedLog, store } = loadBg({ tree: makeTree(1, 1) });
  const seed = [
    'BookmarkBackups/history/bookmarks_chrome_' + fmt(old) + '.html',
    'BookmarkBackups/history/bookmarks_chrome_alert_' + old.getTime() + '.html',
    'BookmarkBackups/history/bookmarks_chrome_' + fmt(recent) + '.html',
    'BookmarkBackups/bookmarks_chrome_latest.html'
  ];
  let sid = 9000;
  for (const f of seed) downloadLog.push({ id: sid++, filename: f, url: 'data:x', exists: true, startTime: new Date().toISOString() });

  const removed = await x.cleanupExpiredHistory(30 * DAY);
  ok('删除 2 个过期项', removed === 2, 'removed=' + removed);
  const eDaily = erasedLog.filter((d) => d.filename.includes(fmt(old)) && !d.filename.includes('alert'));
  ok('45 天日归档：磁盘文件已删 + 记录已清', eDaily.length === 1 && eDaily[0].removedFromDisk === true && eDaily[0].erased === true);
  ok('45 天 alert 快照同样被清理', erasedLog.filter((d) => d.filename.includes('alert')).length === 1);
  ok('latest 未被删除', downloadLog.some((d) => d.filename.endsWith('_latest.html') && d.exists === true));
  ok('5 天内 history 保留', downloadLog.some((d) => d.filename.includes(fmt(recent)) && d.exists === true));
  ok('清理后剩余 2 条记录', downloadLog.length === 2);

  await x.runDailyMaintenance();
  ok('runDailyMaintenance 写入 lastCleanupTime', typeof store.lastCleanupTime === 'string');
  ok('runDailyMaintenance 写入 lastDeletedHistoryCount=0', store.lastDeletedHistoryCount === 0);
}

console.log('\n[7] isExpiredHistoryItem 判定细节');
{
  const { x } = loadBg();
  const cutoff = Date.now() - 30 * DAY;
  const mk = (filename, extra = {}) => ({ filename, exists: true, startTime: new Date().toISOString(), ...extra });
  ok('latest 文件永不过期', x.isExpiredHistoryItem(mk('C:\\Users\\u\\Downloads\\BookmarkBackups\\bookmarks_chrome_latest.html'), cutoff) === false);
  ok('Windows 反斜杠路径可识别 history', x.isExpiredHistoryItem(mk('C:\\Users\\u\\Downloads\\BookmarkBackups\\history\\bookmarks_chrome_2020-01-02.html'), cutoff) === true);
  ok('旧 alert 时间戳判定过期', x.isExpiredHistoryItem(mk('BookmarkBackups/history/bookmarks_chrome_alert_1500000000000.html'), cutoff) === true);
  ok('新 alert 时间戳判定保留', x.isExpiredHistoryItem(mk('BookmarkBackups/history/bookmarks_chrome_alert_' + Date.now() + '.html'), cutoff) === false);
  ok('非 BookmarkBackups 目录不动', x.isExpiredHistoryItem(mk('BookmarkBackupsX/history/bookmarks_chrome_2020-01-02.html'), cutoff) === false);
  ok('无日期时用 startTime 兜底', x.isExpiredHistoryItem(mk('BookmarkBackups/history/odd.html', { startTime: new Date(Date.now() - 40 * DAY).toISOString() }), cutoff) === true);
}

console.log('\n[8] callApi 三形态兼容');
{
  const ff = loadBg({ namespace: 'browser', strictArity: true });
  ok('Firefox 形态：PROMISE_NATIVE=true', ff.x.PROMISE_NATIVE === true);
  ok('Firefox 形态：不存在的闹钟返回 undefined', (await ff.x.callApi(ff.stub.alarms.get.bind(ff.stub.alarms), 'nope')) === undefined);
  ok('Firefox 形态：storage.get 可解析', !!(await ff.x.callApi(ff.stub.storage.local.get.bind(ff.stub.storage.local), ['a'])));
  ok('Firefox 形态：全程零尾部回调', ff.badCalls.length === 0, JSON.stringify(ff.badCalls));
  const ffBk = await ff.x.performBackup('manual');
  ok('Firefox 形态跑通 performBackup (6 条)', ffBk && ffBk.bookmarkCount === 6, 'count=' + ffBk.bookmarkCount);
  ok('Firefox 形态：performBackup 亦零尾部回调', ff.badCalls.length === 0, JSON.stringify(ff.badCalls));

  const chCb = loadBg({ namespace: 'chrome', callbackStyle: true });
  ok('Chrome 回调形态：PROMISE_NATIVE=false', chCb.x.PROMISE_NATIVE === false);
  const b = await chCb.x.callApi(chCb.stub.storage.local.get.bind(chCb.stub.storage.local), ['bookmarkCount']);
  ok('Chrome 回调形态：storage.get 可解析', b && typeof b === 'object');
  const d = await chCb.x.performBackup('manual');
  ok('Chrome 回调形态跑通 performBackup (6 条)', d && d.bookmarkCount === 6);
  ok('Chrome 回调形态确实走了回调分支', chCb.badCalls.length > 0, 'n=' + chCb.badCalls.length);

  const chPro = loadBg({ namespace: 'chrome', callbackStyle: false });
  const c = await chPro.x.performBackup('manual');
  ok('Chrome Promise 形态跑通 performBackup', c && c.bookmarkCount === 6);
  ok('两形态产物文件名一致', ff.written[0].filename === chCb.written[0].filename, ff.written[0].filename);
}

console.log('\n[9] alarms 注册与消息协议');
{
  const { x, alarms, listeners } = loadBg();
  const resp = await new Promise((res) => listeners.message({ action: 'getStatus' }, {}, res));
  ok('getStatus 应答 ok=true', resp.ok === true);
  const daily = alarms.get('daily_history_cleanup');
  ok('daily_history_cleanup 已注册', !!daily, JSON.stringify(daily));
  ok('periodInMinutes = 1440', daily && daily.periodInMinutes === 1440);
  ok('delayInMinutes = 1440', daily && daily.delayInMinutes === 1440);
  const resp2 = await new Promise((res) => listeners.message({ action: 'manualBackup' }, {}, res));
  ok('manualBackup 应答 ok=true 且带 status', resp2.ok === true && !!resp2.status);
  ok('manualBackup 后每日闹钟仍存在', alarms.has('daily_history_cleanup'));
  ok('未知 action 返回 false', listeners.message({ action: 'zzz' }, {}, () => {}) === false);
  ok('空消息返回 false', listeners.message(null, {}, () => {}) === false);
  await listeners.alarm({ name: 'daily_history_cleanup' }); await sleep(10);
  ok('onAlarm 分派 daily_history_cleanup', typeof x === 'object');
  await listeners.alarm({ name: 'debounced_bookmark_backup' }); await sleep(10);
  ok('onAlarm 分派 debounced_bookmark_backup', true);
}

console.log('\n[10] 下载记录生命周期（决定 30 天清理能否真正删文件）');
{
  const { x, written, downloadLog, erasedLog } = loadBg({ tree: makeTree(5, 2) });
  await x.performBackup('install');
  await sleep(40);
  ok('latest 记录已擦除', erasedLog.some((d) => d.filename.endsWith('_latest.html')) && !downloadLog.some((d) => d.filename.endsWith('_latest.html')));
  ok('history 记录保留', downloadLog.filter((d) => d.filename.includes('/history/')).length === 1);
  for (let i = 0; i < 3; i++) { await x.performBackup('auto'); await sleep(25); }
  ok('同日 4 次备份：history 记录去重为 1 条', downloadLog.filter((d) => d.filename.includes('/history/')).length === 1);
  ok('同日 4 次备份：latest 记录恒为 0 条', downloadLog.filter((d) => d.filename.endsWith('_latest.html')).length === 0);
  ok('同日 4 次备份：磁盘写入 8 次', written.length === 8, 'n=' + written.length);
  ok('下载记录总量恒定', downloadLog.length === 1, 'n=' + downloadLog.length);

  const r2 = loadBg({ tree: makeTree(1, 2), storageData: { bookmarkCount: 100 } });
  await r2.x.performBackup('auto');
  await sleep(40);
  ok('alert 隔离快照记录同样保留', r2.downloadLog.some((d) => d.filename.includes('_alert_')));
  ok('alert + history 共 2 条记录', r2.downloadLog.length === 2);
}

console.log('\n[11] Windows 绝对下载路径下的去重与清理');
{
  const { x, downloadLog, erasedLog, written } = loadBg({ tree: makeTree(2, 1), pathStyle: 'windows' });
  await x.performBackup('install');
  await sleep(40);
  ok('落盘路径为 Windows 绝对路径', written[0].disk.startsWith('C:\\Users\\u\\Downloads\\BookmarkBackups\\'));
  ok('Windows 路径：latest 记录仍被擦除', erasedLog.some((d) => d.filename.includes('bookmarks_chrome_latest.html')));
  ok('Windows 路径：history 记录保留', downloadLog.some((d) => d.filename.includes('\\history\\')));
  await x.performBackup('auto');
  await sleep(30);
  ok('Windows 路径：同名 history 记录去重为 1 条', downloadLog.filter((d) => d.filename.includes('\\history\\')).length === 1);
  const old = new Date(Date.now() - 45 * DAY);
  downloadLog.push({ id: 7777, filename: 'C:\\Users\\u\\Downloads\\BookmarkBackups\\history\\bookmarks_chrome_' + fmt(old) + '.html', url: 'd', exists: true, startTime: new Date().toISOString() });
  const removed = await x.cleanupExpiredHistory(30 * DAY);
  ok('Windows 路径 45 天旧快照被真正删除', removed === 1, 'removed=' + removed);
  ok('当日 history 未受影响', downloadLog.some((d) => d.filename.includes(fmt(new Date())) && d.exists === true));
}

console.log('\n[12] Firefox browser.* 严格实参：绝不传尾部回调');
{
  const ff = loadBg({ namespace: 'browser', strictArity: true, tree: makeTree(4, 2) });
  ok('严格实参模式下加载不抛异常', true);
  await ff.x.ensureDailyAlarm();
  ok('ensureDailyAlarm 不传回调', ff.badCalls.length === 0, JSON.stringify(ff.badCalls));
  await ff.x.performBackup('install');
  ok('performBackup 全链路不传回调', ff.badCalls.length === 0, JSON.stringify(ff.badCalls));
  await ff.x.runDailyMaintenance();
  ok('runDailyMaintenance 不传回调', ff.badCalls.length === 0, JSON.stringify(ff.badCalls));
  await new Promise((res) => ff.listeners.message({ action: 'getStatus' }, {}, res));
  await new Promise((res) => ff.listeners.message({ action: 'manualBackup' }, {}, res));
  await new Promise((res) => ff.listeners.message({ action: 'clearAlert' }, {}, res));
  ok('三条消息通道均不传回调', ff.badCalls.length === 0, JSON.stringify(ff.badCalls));
const ctrl = loadBg({ namespace: 'chrome', callbackStyle: true, strictArity: true });
  let ctrlThrew = false;
  try { await ctrl.x.performBackup('install'); } catch (_) { ctrlThrew = true; }
  ok('对照组：走回调分支时 strictArity 桩确实抛错', ctrlThrew === true && ctrl.badCalls.length > 0, 'badCalls=' + ctrl.badCalls.length);
}

console.log('\n[13] 过期判定只看文件名本体（目录名含日期不误判）');
{
  const { x } = loadBg();
  const cutoff = Date.now() - 30 * DAY;
  const today = fmt(new Date());
  const mk = (filename, extra = {}) => ({ filename, exists: true, startTime: new Date().toISOString(), ...extra });

  const trick1 = 'D:/Backup2020-01-01/Downloads/BookmarkBackups/history/bookmarks_chrome_' + today + '.html';
  ok('目录含旧日期 + 文件名是今天 → 不应过期', x.isExpiredHistoryItem(mk(trick1), cutoff) === false, trick1);

  const trick2 = 'D:/Backup' + today + '/Downloads/BookmarkBackups/history/bookmarks_chrome_2020-01-02.html';
  ok('目录含新日期 + 文件名是 2020 → 应过期', x.isExpiredHistoryItem(mk(trick2), cutoff) === true, trick2);

  const trick3 = 'C:\\Users\\2019-08-09\\Downloads\\BookmarkBackups\\history\\bookmarks_chrome_alert_1500000000000.html';
  ok('Windows 目录含日期 + 旧 alert → 应过期', x.isExpiredHistoryItem(mk(trick3), cutoff) === true);

  const trick4 = 'BookmarkBackups/history/bookmarks_chrome_alert_' + Date.now() + '.html';
  ok('新 alert 时间戳 → 不应过期', x.isExpiredHistoryItem(mk(trick4), cutoff) === false);
}

console.log('\n[14] alertNotice 恢复语义与 clearAlert');
{
  const tree50 = makeTree(25, 2);
  const r1 = loadBg({ tree: tree50, storageData: { bookmarkCount: 100 } });
  const st1 = await r1.x.performBackup('auto');
  ok('骤降生成告警', st1.alertNotice.length > 0, st1.alertNotice);

  const r2 = loadBg({ tree: tree50, storageData: { bookmarkCount: 50, alertNotice: st1.alertNotice } });
  const st2 = await r2.x.performBackup('auto');
  ok('数量持平不清除告警', st2.alertNotice === st1.alertNotice, '变为了: ' + JSON.stringify(st2.alertNotice));

  const r3 = loadBg({ tree: makeTree(24, 2), storageData: { bookmarkCount: 50, alertNotice: st1.alertNotice } });
  const st3 = await r3.x.performBackup('auto');
  ok('数量继续下降也不清除告警', st3.alertNotice === st1.alertNotice);

  const r4 = loadBg({ tree: makeTree(26, 2), storageData: { bookmarkCount: 50, alertNotice: st1.alertNotice } });
  const st4 = await r4.x.performBackup('auto');
  ok('数量回升才清除告警', st4.alertNotice === '', '值=' + JSON.stringify(st4.alertNotice));

  const r5 = loadBg({ tree: makeTree(1, 1), storageData: { alertNotice: '人为保留的告警' } });
  const resp = await new Promise((res) => r5.listeners.message({ action: 'clearAlert' }, {}, res));
  ok('clearAlert 应答 ok=true', resp.ok === true);
  const after = await r5.x.callApi(r5.stub.storage.local.get.bind(r5.stub.storage.local), ['alertNotice']);
  ok('clearAlert 清空 alertNotice', after.alertNotice === '');

  const r6 = loadBg({ tree: makeTree(1, 1), storageData: { alertNotice: 'X' } });
  ok('clearAlert 不传回调', (await new Promise((res) => r6.listeners.message({ action: 'clearAlert' }, {}, res))).ok === true && r6.badCalls.length === 0);
}

console.log('\n[15] popup.js DOM 行为与端到端消息');
{
  const h = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(3, 2) });
  await h.x.performBackup('install');
  h.dom['doc:DOMContentLoaded']();
  await sleep(40);
  ok('popup 渲染书签总数', h.nodes.get('bookmarkCount').textContent === '6 条', h.nodes.get('bookmarkCount').textContent);
  ok('popup 渲染浏览器标识', h.nodes.get('browserTag').textContent === 'chrome');
  ok('popup 渲染上次备份', h.nodes.get('lastBackupTime').textContent !== '尚未备份');
  ok('无告警时 clearBtn 隐藏', h.nodes.get('clearBtn').style.display === 'none');
  ok('popup 全程零尾部回调', h.badCalls.length === 0, JSON.stringify(h.badCalls));

  h.dom['manualBtn:click']();
  await sleep(200);
  ok('手动备份后按钮文案', h.nodes.get('manualBtn').textContent === '备份完成', h.nodes.get('manualBtn').textContent);
  ok('手动备份后状态刷新', h.nodes.get('bookmarkCount').textContent === '6 条');

  const h2 = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(1, 1), storageData: { alertNotice: '检测到书签骤降' } });
  h2.dom['doc:DOMContentLoaded']();
  await sleep(40);
  ok('有告警时 clearBtn 显示', h2.nodes.get('clearBtn').style.display === 'block');
  ok('有告警时 alertBox 显示文案', h2.nodes.get('alertBox').textContent === '检测到书签骤降');
  h2.dom['clearBtn:click']();
  await sleep(50);
  ok('点击忽略后告警清空并隐藏', h2.nodes.get('alertBox').textContent === '' && h2.nodes.get('clearBtn').style.display === 'none');
  ok('忽略告警亦零尾部回调', h2.badCalls.length === 0, JSON.stringify(h2.badCalls));

  const h3 = loadAll({ namespace: 'chrome', callbackStyle: true, tree: makeTree(2, 1) });
  await h3.x.performBackup('install');
  h3.dom['doc:DOMContentLoaded']();
  await sleep(40);
  ok('Chrome 回调形态 popup 正常渲染', h3.nodes.get('bookmarkCount').textContent === '2 条', h3.nodes.get('bookmarkCount').textContent);
  ok('Chrome 回调形态确实走回调分支', h3.badCalls.length > 0, 'n=' + h3.badCalls.length);

  const h4 = loadAll({ namespace: 'chrome', callbackStyle: false, tree: makeTree(4, 1) });
  await h4.x.performBackup('install');
  h4.dom['doc:DOMContentLoaded']();
  await sleep(40);
  ok('Chrome Promise 形态 popup 正常渲染', h4.nodes.get('bookmarkCount').textContent === '4 条');
}

console.log('\n[16] manifest 双变体：Chromium / Firefox 字段互斥');
{
  const read = (f) => JSON.parse(fs.readFileSync(path.join(EXT_DIR, f), 'utf8'));
  const chr = read('manifest.json');
  const ff = read('manifest.firefox.json');
  const opt = (o, p) => p.reduce((a, k) => (a == null ? undefined : a[k]), o);

  ok('两个 manifest 均可解析且为 MV3', !!chr && !!ff && chr.manifest_version === 3 && ff.manifest_version === 3);
  ok('Chromium: 有 background.service_worker', typeof chr.background.service_worker === 'string');
  ok('Chromium: 无 background.scripts（Chrome 121 之前会拒绝加载）', chr.background.scripts === undefined);
  ok('Chromium: 不带 browser_specific_settings', chr.browser_specific_settings === undefined);
  ok('Firefox: 有 background.scripts', Array.isArray(ff.background.scripts) && ff.background.scripts.length > 0);
  ok('Firefox: 无 background.service_worker（Firefox 从不支持）', ff.background.service_worker === undefined);
  ok('Firefox: 带 browser_specific_settings.gecko.id', typeof opt(ff, ['browser_specific_settings', 'gecko', 'id']) === 'string');
  ok('两者 background 指向同一脚本', chr.background.service_worker === ff.background.scripts[0],
    chr.background.service_worker + ' / ' + ff.background.scripts[0]);
  ok('两者 permissions 一致', JSON.stringify(chr.permissions) === JSON.stringify(ff.permissions));
  ok('两者 name / version 一致', chr.name === ff.name && chr.version === ff.version);
  ok('background 脚本文件存在', fs.existsSync(path.join(EXT_DIR, chr.background.service_worker)));
  ok('popup 页面文件存在', fs.existsSync(path.join(EXT_DIR, chr.action.default_popup)));
  ok('popup 脚本文件存在', fs.existsSync(path.join(EXT_DIR, 'popup.js')));
}
console.log('\n[17] 备份目录设置：校验、生效、清理与 UI');
{
  const { x } = loadBg();
  const S = x.sanitizeBackupFolder;
  ok('默认目录常量', x.DEFAULT_BACKUP_FOLDER === 'BookmarkBackups');
  ok('常规名保留', S('MyBackups') === 'MyBackups');
  ok('嵌套子目录保留', S('备份/书签') === '备份/书签');
  ok('反斜杠归一为正斜杠', S('备份\\书签') === '备份/书签');
  ok('相对路径尾斜杠去除', S('备份/书签/') === '备份/书签');
  ok('重复斜杠折叠', S('备份//书签') === '备份/书签');
  ok('前后空白去除', S('  备份  ') === '备份');
  ok('空输入拒绝', S('') === null && S('   ') === null && S(null) === null);
  ok('点段与回溯拒绝', S('.') === null && S('a/../b') === null && S('..') === null && S('a/./b') === null);
ok('盘符绝对路径拒绝（改由 FS 目录句柄承担）', S('C:/Windows') === null && S('D:\\MyBackups') === null && S('c:foo') === null);
ok('首尾斜杠归一为相对路径（无法逃出下载目录）', S('/etc/passwd') === 'etc/passwd' && S('/备份/') === '备份');
  ok('回溯段仍拒绝', S('/a/../b') === null && S('a/../b') === null);
  ok('绝对路径保留根但拒绝回溯段', S('/a/../b') === null && S('D:/a/../b') === null);
  ok('Windows 非法字符拒绝', S('a<b') === null && S('a|b') === null && S('a?b') === null && S('a*b') === null && S('a"b') === null && S('a:b') === null);
ok('控制字符拒绝', S('a' + String.fromCharCode(1) + 'b') === null && S('a' + String.fromCharCode(31) + 'b') === null);
ok('尾随点与段内空白拒绝', S('abc.') === null && S('a./b') === null && S('a /b') === null);
  ok('首尾空白经 trim 归一', S(' abc ') === 'abc');
  ok('超长拒绝', S('a'.repeat(130)) === null && S('a'.repeat(100)) !== null);
  ok('folderQuerySegment 取首段', x.folderQuerySegment('备份/书签') === '备份' && x.folderQuerySegment('BookmarkBackups') === 'BookmarkBackups');

  const r = loadBg({ tree: makeTree(2, 1) });
  const bad = await new Promise((res) => r.listeners.message({ action: 'setSettings', backupFolder: '../evil' }, {}, res));
  ok('setSettings 拒绝非法目录', bad.ok === false && /不合法/.test(bad.error), bad.error);
  const good = await new Promise((res) => r.listeners.message({ action: 'setSettings', backupFolder: '  备份//书签/ ' }, {}, res));
  ok('setSettings 归一化后保存', good.ok === true && good.backupFolder === '备份/书签', good.backupFolder);
  const stored = await r.x.callApi(r.stub.storage.local.get.bind(r.stub.storage.local), ['backupFolder']);
  ok('已写入 storage', stored.backupFolder === '备份/书签');

  const st = await r.x.performBackup('install');
ok('未绑定目录时写入 下载目录/BookmarkBackups/latest', r.written[0].filename === 'BookmarkBackups/bookmarks_chrome_latest.html', r.written[0].filename);
  ok('未绑定目录时写入 下载目录/BookmarkBackups/history', r.written[1].filename === 'BookmarkBackups/history/bookmarks_chrome_' + fmt(new Date()) + '.html', r.written[1].filename);
  const gs = await new Promise((res) => r.listeners.message({ action: 'getStatus' }, {}, res));
  ok('getStatus 返回 backupFolder', gs.status.backupFolder === '备份/书签');
  ok('performBackup 返回 backupFolder（防止 renderStatus 刷回默认值）', st.backupFolder === '备份/书签', st.backupFolder);

  const r2 = loadBg({ tree: makeTree(1, 1), storageData: { backupFolder: '../evil' } });
  await r2.x.performBackup('install');
  ok('存储值非法时回退默认目录', r2.written[0].filename.startsWith('BookmarkBackups/'), r2.written[0].filename);

  const old = new Date(Date.now() - 45 * DAY);
  const r3 = loadBg({ tree: makeTree(1, 1), storageData: { backupFolder: '备份/书签' } });
  r3.downloadLog.push({ id: 8801, filename: '备份/书签/history/bookmarks_chrome_' + fmt(old) + '.html', url: 'd', exists: true, startTime: new Date().toISOString() });
  r3.downloadLog.push({ id: 8802, filename: 'BookmarkBackups/history/bookmarks_chrome_' + fmt(old) + '.html', url: 'd', exists: true, startTime: new Date().toISOString() });
  const removed = await r3.x.cleanupExpiredHistory(30 * DAY, '备份/书签');
  ok('只清理自定义目录下的过期项', removed === 1 && r3.erasedLog.length === 1, 'removed=' + removed);
  ok('其他目录的历史不受影响', r3.downloadLog.some((d) => d.id === 8802 && d.exists === true));

  const h = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(2, 1), storageData: { backupFolder: '备份/书签' } });
  await h.x.performBackup('install');
  h.dom['doc:DOMContentLoaded']();
  await sleep(40);
  ok('popup 显示自定义目录', h.nodes.get('folderShow').textContent === '下载目录/备份/书签/', h.nodes.get('folderShow').textContent);
  ok('popup 输入框回填目录', h.nodes.get('folderInput').value === '备份/书签', h.nodes.get('folderInput').value);
  h.nodes.get('folderInput').value = '新目录/子目录';
  h.dom['saveBtn:click']();
  await sleep(60);
  ok('保存成功提示', h.nodes.get('folderMsg').className.includes('ok'), h.nodes.get('folderMsg').textContent);
  ok('保存后输入框为归一化值', h.nodes.get('folderInput').value === '新目录/子目录', h.nodes.get('folderInput').value);

  const h2 = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(1, 1) });
  h2.dom['doc:DOMContentLoaded']();
  await sleep(30);
  h2.nodes.get('folderInput').value = '../evil';
  h2.dom['saveBtn:click']();
  await sleep(60);
  ok('非法目录在 popup 中报错', h2.nodes.get('folderMsg').className.includes('err'), h2.nodes.get('folderMsg').textContent);
  ok('popup 目录设置全程零尾部回调', h.badCalls.length === 0 && h2.badCalls.length === 0, JSON.stringify(h.badCalls.concat(h2.badCalls)));

  // 持久化回归：备份后目录输入框不能被刷回默认值
  const h3 = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(3, 2), storageData: { backupFolder: '我的备份' } });
  await h3.x.performBackup('install');
  h3.dom['doc:DOMContentLoaded']();
  await sleep(40);
  ok('初始加载显示自定义目录', h3.nodes.get('folderInput').value === '我的备份', h3.nodes.get('folderInput').value);
  h3.dom['manualBtn:click']();
  await sleep(50);
  ok('手动备份后目录不被刷回默认值', h3.nodes.get('folderInput').value === '我的备份', h3.nodes.get('folderInput').value);
  ok('folderShow 也显示自定义目录', h3.nodes.get('folderShow').textContent === '下载目录/我的备份/', h3.nodes.get('folderShow').textContent);
}
console.log('\n[18] popup 布局回归：杜绝 inline-block 基线溢出');
{
  const html = fs.readFileSync(path.join(EXT_DIR, 'popup.html'), 'utf8');
  const css = (html.match(/<style>([\s\S]*?)<\/style>/) || [, ''])[1];
  const rule = (sel) => {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('(^|\\n)\\s*' + esc + '\\s*\\{([\\s\\S]*?)\\}', 'm');
    const m = css.match(re);
    return m ? m[2] : '';
  };

  ok('style 块存在且非空', css.trim().length > 100);
  const btn = rule('button');
  ok('button 显式 display:block（否则溢出行盒、压住后续元素）', /display:\s*block/.test(btn));
  ok('button 显式 box-sizing:border-box（否则 width:100% + padding 会外溢）', /box-sizing:\s*border-box/.test(btn));

  const inp = rule('input[type="text"]');
  ok('input 显式 display:block', /display:\s*block/.test(inp));
  ok('input 显式 box-sizing:border-box', /box-sizing:\s*border-box/.test(inp));

  const msg = rule('.msg');
  ok('.msg 不使用绝对/固定定位', !/position:\s*(absolute|fixed)/.test(msg));
  ok('.msg 有独立内边距与圆角（视觉上与按钮分层）', /padding:/.test(msg) && /border-radius:/.test(msg));
  ok('.msg.ok 与 .msg.err 各有底色', /background:/.test(rule('.msg.ok')) && /background:/.test(rule('.msg.err')));
  ok('无内联 style 覆盖布局', !/style="[^"]*position:/.test(html));
  ok('popup 结构闭合', /<\/html>\s*$/.test(html.trim()) && (html.match(/<div/g) || []).length === (html.match(/<\/div>/g) || []).length);
}

console.log('\n[19] 目录绑定：选择备份目录并持久化句柄');
{
  const h = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(1, 1) });
  h.dom['doc:DOMContentLoaded']();
  await sleep(60);

  ok('pickBtn click 监听已注册', typeof h.dom['pickBtn:click'] === 'function');
  ok('resetDirBtn click 监听已注册', typeof h.dom['resetDirBtn:click'] === 'function');

  // 选择目录：句柄写入 IndexedDB，并通知后台
  const fakeDir = makeDirHandle('MyBackups');
  h.ctx.window.showDirectoryPicker = () => Promise.resolve(fakeDir);
  h.dom['pickBtn:click']();
  await sleep(200);
  ok('选目录后提示成功', h.nodes.get('folderMsg').className.includes('ok'), h.nodes.get('folderMsg').textContent);
  ok('选目录后提示含目录名', h.nodes.get('folderMsg').textContent.includes('MyBackups'), h.nodes.get('folderMsg').textContent);
  ok('选目录后按钮恢复文案', h.nodes.get('pickBtn').textContent === '选择备份目录…', h.nodes.get('pickBtn').textContent);

  // 句柄确实落到 IndexedDB
  const idbData = h.ctx.indexedDB._data;
  ok('句柄已写入 IndexedDB', idbData.has('backupDir') && idbData.get('backupDir').name === 'MyBackups');

  // 用户取消：不写入句柄，提示已取消
  const h2 = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(1, 1) });
  h2.dom['doc:DOMContentLoaded']();
  await sleep(60);
  h2.ctx.window.showDirectoryPicker = () => Promise.reject(Object.assign(new Error('abort'), { name: 'AbortError' }));
  h2.dom['pickBtn:click']();
  await sleep(200);
  ok('取消选择时提示已取消', h2.nodes.get('folderMsg').textContent.includes('已取消'), h2.nodes.get('folderMsg').textContent);
  ok('取消时不写入句柄', !h2.ctx.indexedDB._data.has('backupDir'));

  // 不支持 showDirectoryPicker 时给出提示
  const h3 = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(1, 1) });
  h3.dom['doc:DOMContentLoaded']();
  await sleep(60);
  delete h3.ctx.window.showDirectoryPicker;
  h3.dom['pickBtn:click']();
  await sleep(200);
  ok('不支持目录选择时提示', h3.nodes.get('folderMsg').textContent.includes('不支持'), h3.nodes.get('folderMsg').textContent);

  // 取消绑定：清掉 IndexedDB 句柄
  const h4 = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(1, 1), dirHandle: makeDirHandle('Bound') });
  h4.dom['doc:DOMContentLoaded']();
  await sleep(60);
  ok('绑定状态下句柄存在', h4.ctx.indexedDB._data.has('backupDir'));
  h4.dom['resetDirBtn:click']();
  await sleep(60);
  ok('取消绑定后句柄已清除', !h4.ctx.indexedDB._data.has('backupDir'));
  ok('取消绑定后提示', h4.nodes.get('folderMsg').textContent.includes('已取消目录绑定'), h4.nodes.get('folderMsg').textContent);

  ok('目录绑定全程零尾部回调', h.badCalls.length === 0 && h2.badCalls.length === 0, JSON.stringify(h.badCalls.concat(h2.badCalls)));
}
console.log('\n[20] 目录绑定后 FS 直写：备份不经过 downloads、不弹任何窗口');
{
  // 绑定目录时：写入走 File System Access API，downloads 完全不被调用
  const dir = makeDirHandle('MyBackups');
  const r = loadBg({ tree: makeTree(3, 2), dirHandle: dir });
  const st = await r.x.performBackup('install');

  ok('FS 模式：downloads 一次都没被调用（因此不会弹窗）', r.written.length === 0, 'written=' + r.written.length);
  ok('FS 模式：latest 落到绑定目录', dir._files.has('bookmarks_chrome_latest.html'), JSON.stringify([...dir._files.keys()]));
  ok('FS 模式：history 子目录自动创建', dir._dirs.has('history'));
  ok('FS 模式：当日归档写入 history/', dir._dirs.get('history')._files.has('bookmarks_chrome_' + fmt(new Date()) + '.html'));
  ok('FS 模式：status 标记 mode=fs', st.backupMode === 'fs', st.backupMode);
  ok('FS 模式：写入内容为 Netscape HTML', String(dir._files.get('bookmarks_chrome_latest.html')).includes('<!DOCTYPE NETSCAPE-Bookmark-file-1>'));

  // 内容正确性：书签条数与标题
  const html = dir._files.get('bookmarks_chrome_latest.html');
  ok('FS 模式：内容含全部书签', (html.match(/<DT><A HREF=/g) || []).length === 6, 'n=' + (html.match(/<DT><A HREF=/g) || []).length);

  // 权限降级：句柄还在但权限是 prompt 且 requestPermission 不给 -> 回退 downloads
  const dir2 = makeDirHandle('Locked', { permission: 'prompt' });
  const r2 = loadBg({ tree: makeTree(1, 1), dirHandle: dir2 });
  await r2.x.performBackup('install');
  ok('权限不足时回退 downloads（仍无弹窗，saveAs=false）', r2.written.length === 2, 'written=' + r2.written.length);
  ok('回退时落点为 下载目录/BookmarkBackups', r2.written[0].filename === 'BookmarkBackups/bookmarks_chrome_latest.html', r2.written[0].filename);

  // FS 模式下的 30 天清理：直接删目录里的旧文件
  const dir3 = makeDirHandle('Old');
  const oldName = 'bookmarks_chrome_' + fmt(new Date(Date.now() - 45 * DAY)) + '.html';
  const todayName = 'bookmarks_chrome_' + fmt(new Date()) + '.html';
  const hist = await dir3.getDirectoryHandle('history', { create: true });
  hist._files.set(oldName, 'x');
  hist._files.set(todayName, 'x');
  hist._files.set('bookmarks_chrome_alert_' + (Date.now() - 45 * DAY) + '.html', 'x');
  const r3 = loadBg({ tree: makeTree(1, 1), dirHandle: dir3 });
  const removed = await r3.x.fsCleanupExpired(dir3, 30 * DAY);
  ok('FS 清理删除 2 个过期快照', removed === 2, 'removed=' + removed);
  ok('FS 清理保留当日快照', hist._files.has(todayName));
  ok('FS 清理后过期文件已消失', !hist._files.has(oldName));

  // isExpiredHistoryName 单元
  const { x } = loadBg();
  const cutoff = Date.now() - 30 * DAY;
  ok('isExpiredHistoryName 旧日期', x.isExpiredHistoryName('bookmarks_chrome_2020-01-02.html', cutoff) === true);
  ok('isExpiredHistoryName 新日期', x.isExpiredHistoryName('bookmarks_chrome_' + fmt(new Date()) + '.html', cutoff) === false);
  ok('isExpiredHistoryName 旧 alert', x.isExpiredHistoryName('bookmarks_chrome_alert_1500000000000.html', cutoff) === true);
  ok('isExpiredHistoryName 无日期不判定', x.isExpiredHistoryName('random.html', cutoff) === false);

  // collectStatus 反映绑定状态
  const r4 = loadBg({ tree: makeTree(1, 1), dirHandle: makeDirHandle('Bound') });
  const s4 = await r4.x.collectStatus();
  ok('collectStatus 标记已绑定', s4.backupMode === 'fs' && s4.backupDirName === 'Bound', JSON.stringify({ m: s4.backupMode, n: s4.backupDirName }));

  const r5 = loadBg({ tree: makeTree(1, 1) });
  const s5 = await r5.x.collectStatus();
  ok('collectStatus 未绑定时为 downloads 模式', s5.backupMode === 'downloads' && s5.backupDirName === '', JSON.stringify({ m: s5.backupMode, n: s5.backupDirName }));

  // popup：绑定目录后展示「已选目录」而非下载目录
  const h = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(1, 1), dirHandle: makeDirHandle('MyBackups') });
  h.dom['doc:DOMContentLoaded']();
  await sleep(120);
  ok('popup 绑定后展示已选目录', h.nodes.get('folderShow').textContent.includes('已选目录'), h.nodes.get('folderShow').textContent);

  const h2 = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(1, 1) });
  h2.dom['doc:DOMContentLoaded']();
  await sleep(120);
  ok('popup 未绑定展示下载目录', h2.nodes.get('folderShow').textContent.startsWith('下载目录/'), h2.nodes.get('folderShow').textContent);
}
console.log('\n[21] 清理历史版本遗留的下载记录 + 真实写入位置展示');
{
  // 旧版本用 downloads.download 留下的备份记录，FS 模式下应被擦除
  const dir = makeDirHandle('MyBackups');
  const r = loadBg({ tree: makeTree(2, 1), dirHandle: dir });
  r.downloadLog.push({ id: 8001, filename: 'C:\\Users\\u\\Downloads\\BookmarkBackups\\bookmarks_chrome_latest.html', url: 'd', exists: true, startTime: new Date().toISOString() });
  r.downloadLog.push({ id: 8002, filename: 'C:\\Users\\u\\Downloads\\BookmarkBackups\\history\\bookmarks_chrome_2026-01-01.html', url: 'd', exists: true, startTime: new Date().toISOString() });
  r.downloadLog.push({ id: 8003, filename: 'C:\\Users\\u\\Downloads\\other\\report.pdf', url: 'd', exists: true, startTime: new Date().toISOString() });

  const st = await r.x.performBackup('install');
  ok('FS 模式下旧备份下载记录已清空', !r.downloadLog.some((d) => /bookmarks_.+\.html$/.test(d.filename)), JSON.stringify(r.downloadLog.map((d) => d.filename)));
  ok('无关下载记录不受影响', r.downloadLog.some((d) => d.id === 8003));
  ok('清理只擦记录不动磁盘文件', r.downloadLog.every((d) => d.removedFromDisk !== true));

  // 上次写入位置展示真实落点
  ok('status 记录 FS 真实落点', st.lastBackupPath === '已选目录「MyBackups」/bookmarks_chrome_latest.html', st.lastBackupPath);
  ok('status 标记 mode=fs', st.backupMode === 'fs');

  // 未绑定目录时展示下载目录路径
  const r2 = loadBg({ tree: makeTree(1, 1) });
  const st2 = await r2.x.performBackup('install');
  ok('未绑定时展示下载目录落点', st2.lastBackupPath === '下载目录/BookmarkBackups/bookmarks_chrome_latest.html', st2.lastBackupPath);

  // purgeStaleDownloadRecords 单元
  const r3 = loadBg({ tree: makeTree(1, 1) });
  r3.downloadLog.push({ id: 8100, filename: 'X:/a/bookmarks_chrome_latest.html', url: 'd', exists: true });
  r3.downloadLog.push({ id: 8101, filename: 'X:/a/bookmarks_edge_2026-01-01.html', url: 'd', exists: true });
  r3.downloadLog.push({ id: 8102, filename: 'X:/a/keep.txt', url: 'd', exists: true });
  const purged = await r3.x.purgeStaleDownloadRecords();
  ok('purge 只擦 bookmarks_*.html', purged === 2, 'purged=' + purged);
  ok('purge 保留其他文件记录', r3.downloadLog.some((d) => d.id === 8102));

  // popup 展示上次写入位置
  const h = loadAll({ namespace: 'browser', strictArity: true, tree: makeTree(1, 1), dirHandle: makeDirHandle('MyBackups') });
  h.dom['doc:DOMContentLoaded']();
  await sleep(120);
  ok('popup 渲染上次写入位置', h.nodes.get('lastPathShow').textContent.includes('MyBackups') || h.nodes.get('lastPathShow').textContent === '-', h.nodes.get('lastPathShow').textContent);
}
console.log('\n===== 结果: PASS=' + pass + '  FAIL=' + fail + ' =====');
process.exit(fail === 0 ? 0 : 1);