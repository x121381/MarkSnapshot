# MarkSnapshot — 多浏览器书签免登录自动备份

免登录浏览器账号，跨 Chrome / Edge / Brave / Vivaldi / Opera / Firefox 自动备份书签，保留历史快照并每日清理 30 天前旧快照。

## 功能特性

- **免登录本地持久化**：监听书签变化，自动导出为 Netscape HTML 格式
- **双层备份**：`latest`（最新状态）+ `history/`（按日归档），防误删隔离快照
- **误删检测**：书签骤降 >20% 且 >15 条时，额外生成 `alert_<timestamp>.html` 隔离快照
- **每日维护**：`chrome.alarms` 周期 24h，无变动也清理 30 天前旧快照
- **任意目录备份**：弹窗里选一次目录，之后每次备份直接写入该目录，**全程无任何弹窗**
- **跨浏览器兼容**：封装 `browser`/`chrome` 与 Promise/callback 双调用形态

## 项目结构

```
MarkSnapshot/
├── manifest.json              Chromium 系 (service_worker)
├── manifest.firefox.json      Firefox (scripts + gecko id)
├── background.js              备份 / 隔离 / 清理主逻辑
├── popup.html                 状态面板 + 目录绑定 UI
├── popup.js                   状态渲染 + 手动备份 + 目录选择
└── selftest/
    └── run-selftest.mjs       离线自检 (232 项)
```

## 安装

### Chrome / Edge / Brave / Vivaldi / Opera

1. 打开 `chrome://extensions`
2. 开启 **开发者模式**
3. 点 **加载已解压的扩展程序**，选择项目根目录

### Firefox

1. 复制 Firefox manifest：
   ```powershell
   Copy-Item manifest.firefox.json manifest.json -Force
   ```
2. 打开 `about:debugging#/runtime/this-firefox`
3. 点 **临时载入附加组件**，选择 `manifest.json`

> Firefox 正式安装需将 `browser_specific_settings.gecko.id` 的占位符换成真实扩展 ID，并用 `web-ext sign` 签名。

## 使用

| 操作 | 说明 |
|---|---|
| 「选择备份目录…」 | 挑任意盘/目录，绑定后备份直接写入，不再弹窗 |
| 「取消目录绑定」 | 解除绑定，改回写下载目录 |
| 「立即备份一次」 | 手动触发备份 |
| 子目录输入框 | 未绑定目录时的落点：`下载目录/<子目录>/` |
| 「忽略此告警」 | 手动关闭误删告警 |

## 两种落盘模式

| 模式 | 触发条件 | 写入方式 | 弹窗 |
|---|---|---|---|
| **fs** | 已绑定目录（IndexedDB 存有句柄且权限为 granted） | File System Access API `createWritable()` 直写 | 无 |
| **downloads** | 未绑定目录，或句柄权限失效 | `downloads.download({saveAs:false})` 写下载目录 | 无 |

绑定目录后的文件布局：

```
<你选的目录>/
├── bookmarks_<browser>_latest.html          最新备份
└── history/
    ├── bookmarks_<browser>_2026-12-01.html  按日归档
    └── bookmarks_<browser>_alert_<ms>.html  误删隔离快照
```

## 自检

```powershell
node selftest/run-selftest.mjs
```

232 项测试覆盖：备份双写、误删隔离、30 天清理、跨浏览器 API 适配、目录校验、FS 直写无弹窗、目录绑定持久化、popup DOM 行为、manifest 双变体字段互斥、下载记录生命周期。

## 技术要点

- **为什么不用 `downloads.onDeterminingFilename`**：把下载重写到下载目录之外时，Chrome 对**每一次**这样的下载都会弹保存确认，用户看到的就是「点备份却弹选择路径」。所以改走 File System Access API。
- **目录句柄持久化**：`showDirectoryPicker` 返回的 `FileSystemDirectoryHandle` 可结构化克隆，直接存进 IndexedDB；弹窗与 service worker 同源共用。后续 `queryPermission({mode:'readwrite'})` 返回 `granted` 即可无手势直接写。
- **权限降级回退**：句柄权限降为 `prompt` 且 service worker 无法重新申请时，自动回退到 downloads 模式（仍是 `saveAs:false`，不弹窗）。
- **跨浏览器 API 适配**：Firefox `browser.*` 严格校验实参，不接受尾部回调；Chrome `chrome.*` 两者皆可。按宿主命名空间二选一。
- **下载记录生命周期**：`latest` 写完即擦记录（不堆积下载列表），`history/` 必须保留记录（30 天后 `removeFile` 才有 id 可用）。
- **MV3 manifest 双变体**：Chrome 121 之前拒绝 `background.scripts`，Firefox 从不支持 `background.service_worker`。

## License

MIT
- **下载记录与实际落点**：v1.6 起改用 FS 直写后不再产生下载记录；历史版本用 `downloads.download` 留下的 `bookmarks_*.html` 记录会自动擦除（只擦记录，不动磁盘文件），避免 `chrome://downloads` 里显示默认下载目录造成误解。弹窗状态栏「上次写入」显示真实落点。
