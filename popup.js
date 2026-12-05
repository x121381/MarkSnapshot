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

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/');
}

function isAbsolutePath(p) {
  const s = normalizePath(p);
  return /^[a-zA-Z]:(\/|$)/.test(s) || s.startsWith('/');
}

// 展示真实落盘位置：绝对路径原样显示，相对路径标注「下载目录/」前缀
function describeFolder(folder) {
  const f = normalizePath(folder || DEFAULT_BACKUP_FOLDER).replace(/\/+$/, '');
  return isAbsolutePath(f) ? f + '/' : '下载目录/' + f + '/';
}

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
  document.getElementById('folderShow').textContent = describeFolder(folder);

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
        showMsg('已保存，后续备份写入 ' + describeFolder(res.backupFolder), true);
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
// showDirectoryPicker / webkitdirectory 浏览器只暴露「目录名」，拿不到绝对路径，
// 因此这条路只用于挑选下载目录下的子目录。要写到下载目录之外，
// 用下面的「选绝对目录」（另存为对话框能拿到完整绝对路径）或直接手输绝对路径。

document.getElementById('browseBtn').addEventListener('click', async () => {
  const input = document.getElementById('folderInput');

  if (typeof window.showDirectoryPicker === 'function') {
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      input.value = handle.name;
      showMsg('已选「' + handle.name + '」作为下载目录下的子目录；若要写到别的盘/目录，请用「选绝对目录」或手输绝对路径', true);
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }

  document.getElementById('dirPicker').click();
});

document.getElementById('dirPicker').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (file && file.webkitRelativePath) {
    const dirName = file.webkitRelativePath.split('/')[0];
    document.getElementById('folderInput').value = dirName;
    showMsg('已选「' + dirName + '」作为下载目录下的子目录；若要写到别的盘/目录，请用「选绝对目录」或手输绝对路径', true);
  }
  e.target.value = '';
});

// ---- 绝对目录选择（另存为对话框）----
// 弹出系统保存对话框，用户挑任意目录后点保存；后台读回完整绝对路径并保存为备份目录。
// 对话框会夺焦导致本弹窗关闭，结果写入 storage，重新打开弹窗即可看到。
document.getElementById('pickBtn').addEventListener('click', () => {
  const btn = document.getElementById('pickBtn');
  btn.disabled = true;
  btn.textContent = '请在对话框中选目录…';
  showMsg('已打开「另存为」对话框：请进入目标文件夹后点保存。本弹窗可能会关闭，选完重新打开即可看到结果。', true);

  callApi(api.runtime.sendMessage.bind(api.runtime), { action: 'pickAbsoluteFolder' })
    .then((res) => {
      if (res && res.ok) {
        const input = document.getElementById('folderInput');
        input.value = res.backupFolder;
        showMsg('已保存，后续备份写入 ' + describeFolder(res.backupFolder), true);
        loadStatus();
      } else if (res) {
        showMsg(res.error || '未完成目录选择', false);
      }
    })
    .catch(() => {})
    .then(() => {
      btn.disabled = false;
      btn.textContent = '选绝对目录…';
    });
});
