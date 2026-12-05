const api = globalThis.browser || globalThis.chrome;

// 跨浏览器适配：Firefox 的 browser.* 是纯 Promise 形态且严格校验实参，
// 传尾部回调会被当成多余实参；runtime.sendMessage 更会把函数误解析成 extensionId
//（见 MDN runtime.sendMessage 的两参数分派规则）。Chrome 的 chrome.* 两者皆可。
const PROMISE_NATIVE = typeof globalThis.browser !== 'undefined';

const FS_DB = 'mark-snapshot-fs';
const FS_STORE = 'handles';
const FS_KEY = 'backupDir';
const DEFAULT_BACKUP_FOLDER = 'BookmarkBackups';

function callApi(fn, ...args) {
  if (PROMISE_NATIVE) {
    return Promise.resolve().then(() => fn(...args));
  }

  return new Promise((resolve, reject) => {
    try {
      let settled = false;
      const ret = fn(...args, (result) => {
        settled = true;
        const err = api.runtime && api.runtime.lastError;
        if (err) {
          reject(new Error(err.message));
          return;
        }
        resolve(result);
      });
      if (!settled && ret && typeof ret.then === 'function') ret.then(resolve, reject);
    } catch (error) {
      reject(error);
    }
  });
}

// ---- IndexedDB：与 background 共用，用来存目录句柄 ----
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

const STATUS_KEYS = [
  'browserTag',
  'bookmarkCount',
  'lastBackupTime',
  'alertNotice',
  'lastCleanupTime',
  'lastDeletedHistoryCount',
  'backupFolder',
  'backupDirName',
  'backupMode',
  'lastBackupPath'
];

function showMsg(text, ok) {
  const el = document.getElementById('folderMsg');
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'err');
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function renderStatus(data = {}) {
  setText('browserTag', data.browserTag || '未知');
  setText('bookmarkCount', typeof data.bookmarkCount === 'number' ? data.bookmarkCount + ' 条' : '-');
  setText('lastBackupTime', data.lastBackupTime || '尚未备份');

  const deleted =
    typeof data.lastDeletedHistoryCount === 'number' ? data.lastDeletedHistoryCount : 0;
  setText('lastDeletedCount', deleted + ' 个');

  const isFs = data.backupMode === 'fs';
  const folder = data.backupFolder || DEFAULT_BACKUP_FOLDER;
  const target = isFs
    ? (data.backupDirName || '已绑定目录')
    : '下载目录/' + folder + '/';
  setText('folderShow', target);

  // 上次实际写入位置：让用户一眼确认文件到底落哪了
  const lastPath = document.getElementById('lastPathShow');
  if (lastPath) {
    if (data.lastBackupPath) {
      lastPath.textContent = '上次写入：' + data.lastBackupPath;
      lastPath.style.display = 'block';
    } else {
      lastPath.textContent = '';
      lastPath.style.display = 'none';
    }
  }

  const input = document.getElementById('folderInput');
  if (input && document.activeElement !== input) {
    if (data.backupFolder !== undefined || !input.value) {
      input.value = folder;
    }
  }

  const alertBox = document.getElementById('alertBox');
  const clearBtn = document.getElementById('clearBtn');
  if (data.alertNotice) {
    alertBox.textContent = data.alertNotice;
    alertBox.style.display = 'block';
    clearBtn.style.display = 'block';
  } else {
    alertBox.textContent = '';
    alertBox.style.display = 'none';
    clearBtn.style.display = 'none';
  }
}

function readStorageStatus() {
  return callApi(api.storage.local.get.bind(api.storage.local), STATUS_KEYS).then(renderStatus);
}

function loadStatus() {
  return callApi(api.runtime.sendMessage.bind(api.runtime), { action: 'getStatus' })
    .then((res) => {
      if (res && res.ok && res.status) {
        renderStatus(res.status);
      } else {
        return readStorageStatus();
      }
    })
    .catch(() => readStorageStatus().catch(() => {}));
}

document.addEventListener('DOMContentLoaded', loadStatus);

document.getElementById('manualBtn').addEventListener('click', () => {
  const btn = document.getElementById('manualBtn');
  btn.disabled = true;
  btn.textContent = '正在备份...';

  callApi(api.runtime.sendMessage.bind(api.runtime), { action: 'manualBackup' })
    .then((response) => {
      if (response && response.ok && response.status) {
        renderStatus(response.status);
        btn.textContent = '备份完成';
      } else {
        btn.textContent = '备份失败，请重试';
      }
    })
    .catch(() => {
      btn.textContent = '备份失败，请重试';
    })
    .then(() => {
      setTimeout(() => {
        btn.textContent = '立即备份一次';
        btn.disabled = false;
      }, 1500);
    });
});

document.getElementById('clearBtn').addEventListener('click', () => {
  const btn = document.getElementById('clearBtn');
  btn.disabled = true;
  callApi(api.runtime.sendMessage.bind(api.runtime), { action: 'clearAlert' })
    .then(() => loadStatus())
    .catch(() => {})
    .then(() => {
      btn.disabled = false;
    });
});

document.getElementById('saveBtn').addEventListener('click', () => {
  const btn = document.getElementById('saveBtn');
  const input = document.getElementById('folderInput');
  btn.disabled = true;
  btn.textContent = '正在保存...';

  callApi(api.runtime.sendMessage.bind(api.runtime), {
    action: 'setSettings',
    backupFolder: input.value
  })
    .then((res) => {
      if (res && res.ok) {
        input.value = res.backupFolder;
        showMsg('已保存：下载目录/' + res.backupFolder + '/（未选目录时的落点）', true);
        loadStatus();
      } else {
        showMsg((res && res.error) || '保存失败', false);
      }
    })
    .catch((e) => showMsg((e && e.message) || '保存失败', false))
    .then(() => {
      btn.disabled = false;
      btn.textContent = '保存子目录设置';
    });
});

// ---- 选择备份目录 ----
// showDirectoryPicker 是唯一能拿到「目录句柄」的入口，选中后把句柄存进 IndexedDB，
// 后台就用 File System Access API 直接写文件，不经过 downloads，因此备份时不会弹窗。
document.getElementById('pickBtn').addEventListener('click', async () => {
  const btn = document.getElementById('pickBtn');

  if (typeof window.showDirectoryPicker !== 'function') {
    showMsg('当前浏览器不支持目录选择，请用下方的子目录设置', false);
    return;
  }

  btn.disabled = true;
  btn.textContent = '请选择目录…';

  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    await idbSet(FS_KEY, handle);

    await callApi(api.runtime.sendMessage.bind(api.runtime), {
      action: 'setPickedDir',
      dirName: handle.name
    }).catch(() => {});

    showMsg('已选定「' + handle.name + '」：之后每次备份直接写入该目录，不会再弹任何窗口', true);
    await loadStatus();
  } catch (e) {
    if (e && e.name === 'AbortError') {
      showMsg('已取消选择', false);
    } else {
      showMsg('选择目录失败：' + ((e && e.message) || '未知错误'), false);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '选择备份目录…';
  }
});

document.getElementById('resetDirBtn').addEventListener('click', () => {
  const btn = document.getElementById('resetDirBtn');
  btn.disabled = true;

  idbDel(FS_KEY)
    .then(() => callApi(api.runtime.sendMessage.bind(api.runtime), { action: 'clearPickedDir' }).catch(() => {}))
    .then(() => {
      showMsg('已取消目录绑定，改回写下载目录', true);
      return loadStatus();
    })
    .catch(() => {})
    .then(() => {
      btn.disabled = false;
    });
});
