const api = globalThis.browser || globalThis.chrome;

// 跨浏览器适配：Firefox 的 browser.* 是纯 Promise 形态且严格校验实参，
// 传尾部回调会被当成多余实参；runtime.sendMessage 更会把函数误解析成 extensionId
//（见 MDN runtime.sendMessage 的两参数分派规则）。Chrome 的 chrome.* 两者皆可。
const PROMISE_NATIVE = typeof globalThis.browser !== 'undefined';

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

const STATUS_KEYS = [
  'browserTag',
  'bookmarkCount',
  'lastBackupTime',
  'alertNotice',
  'lastCleanupTime',
  'lastDeletedHistoryCount',
  'backupFolder'
];

const DEFAULT_BACKUP_FOLDER = 'BookmarkBackups';

function showMsg(text, ok) {
  const el = document.getElementById('folderMsg');
  el.textContent = text;
  el.className = 'msg ' + (ok ? 'ok' : 'err');
}

function renderStatus(data = {}) {
  document.getElementById('browserTag').textContent = data.browserTag || '未知';
  document.getElementById('bookmarkCount').textContent =
    typeof data.bookmarkCount === 'number' ? data.bookmarkCount + ' 条' : '-';
  document.getElementById('lastBackupTime').textContent = data.lastBackupTime || '尚未备份';
  document.getElementById('lastCleanupTime').textContent = data.lastCleanupTime || '尚未执行';

  const deleted =
    typeof data.lastDeletedHistoryCount === 'number' ? data.lastDeletedHistoryCount : 0;
  document.getElementById('lastDeletedCount').textContent = deleted + ' 个';

  const folder = data.backupFolder || DEFAULT_BACKUP_FOLDER;
  document.getElementById('folderShow').textContent = '下载目录/' + folder + '/';

  // 只在调用方明确提供 backupFolder 时才覆盖输入框，
  // 避免 performBackup 等不带 backupFolder 的响应把用户刚设的值刷掉。
  // 初始加载（输入框为空）时始终填入默认值。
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
        showMsg('已保存，后续备份写入 下载目录/' + res.backupFolder + '/', true);
        loadStatus();
      } else {
        showMsg((res && res.error) || '保存失败', false);
      }
    })
    .catch((e) => showMsg((e && e.message) || '保存失败', false))
    .then(() => {
      btn.disabled = false;
      btn.textContent = '保存目录设置';
    });
});

// ---- 目录浏览选择 ----
// 优先 showDirectoryPicker（Chrome 86+，支持空目录）；
// 不可用时退回 <input webkitdirectory>（需目录内至少一个文件）。

document.getElementById('browseBtn').addEventListener('click', async () => {
  const input = document.getElementById('folderInput');

  // 1) File System Access API
  if (typeof window.showDirectoryPicker === 'function') {
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      input.value = handle.name;
      showMsg('已选目录名「' + handle.name + '」，点保存生效', true);
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;           // 用户取消
      if (e.name === 'NotAllowedError') {             // 权限问题，走兜底
        showMsg('浏览器限制了目录访问，已切换到文件夹选择器', true);
      }
      // 其余错误也走兜底
    }
  }

  // 2) webkitdirectory 兜底
  document.getElementById('dirPicker').click();
});

document.getElementById('dirPicker').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (file && file.webkitRelativePath) {
    const dirName = file.webkitRelativePath.split('/')[0];
    document.getElementById('folderInput').value = dirName;
    showMsg('已选目录名「' + dirName + '」，点保存生效', true);
  }
  e.target.value = '';                                // 允许重复选同一目录
});
