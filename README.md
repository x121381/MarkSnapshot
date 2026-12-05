# MarkSnapshot — 多浏览器书签免登录自动备份

免登录浏览器账号，跨 Chrome / Edge / Brave / Vivaldi / Opera / Firefox 自动备份书签，保留历史快照并每日清理 30 天前旧快照。

## 功能特性

- **免登录本地持久化**：监听书签变化，自动导出为 Netscape HTML 格式
- **双层备份**：`latest`（最新状态）+ `history/`（按日归档），防误删隔离快照
- **误删检测**：书签骤降 >20% 且 >15 条时，额外生成 `alert_<timestamp>.html` 隔离快照
- **每日维护**：`chrome.alarms` 周期 24h，无变动也清理 30 天前旧快照
- **任意目录备份**：备份目录支持相对路径（写到下载目录下）与**绝对路径**（写到任意盘/目录）
- **目录可选取**：「选绝对目录」用系统另存为对话框挑任意文件夹；「选下载目录子项」挑下载目录下的子目录；也可直接手输路径
- **跨浏览器兼容**：封装 `browser`/`chrome` 与 Promise/callback 双调用形态

## 项目结构

```
MarkSnapshot/
├── manifest.json              Chromium 系 (service_worker)
├── manifest.firefox.json      Firefox (scripts + gecko id)
├── background.js              备份 / 隔离 / 清理主逻辑
├── popup.html                 状态面板 + 目录设置 UI
├── popup.js                   状态渲染 + 手动备份 + 目录浏览
└── selftest/
    └── run-selftest.mjs       离线自检 (218 项)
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
| 点扩展图标 ->「立即备份一次」 | 手动触发备份 |
| 「选绝对目录…」 | 用系统另存为对话框挑任意盘/目录（推荐） |
| 「选下载目录子项…」 | 挑下载目录下的子目录 |
| 直接手输路径 | 相对路径写到下载目录下，绝对路径形如 `D:/MyBackups` |
| 「忽略此告警」 | 手动关闭误删告警 |

备份文件布局（`<目录>` 为所配置的备份目录）：

```
<目录>/
├── bookmarks_<browser>_latest.html          最新备份
└── history/
    ├── bookmarks_<browser>_2026-12-01.html  按日归档
    └── bookmarks_<browser>_alert_<ms>.html  误删隔离快照
```

配置为相对路径时，`<目录>` 在浏览器下载目录下（如 `下载目录/BookmarkBackups/`）；
配置为绝对路径时直接写到该位置（如 `D:/MyBackups/`）。

## 自检

```powershell
node selftest/run-selftest.mjs
```

218 项测试覆盖：备份双写、误删隔离、30 天清理、跨浏览器 API 适配、目录校验、绝对路径重写、popup DOM 行为、manifest 双变体字段互斥、下载记录生命周期。

## 技术要点

- **绝对路径写入**：`downloads.download` 的 `filename` 只接受下载目录下的相对路径；绝对路径先用相对路径占位，再由 `downloads.onDeterminingFilename` 重写为完整限定路径（Chrome 文档明确允许 suggest 一个 fully qualified path）。
- **跨浏览器 API 适配**：Firefox `browser.*` 严格校验实参，不接受尾部回调；Chrome `chrome.*` 两者皆可。按宿主命名空间二选一。
- **下载记录生命周期**：`latest` 写完即擦记录（不堆积下载列表），`history/` 必须保留记录（30 天后 `removeFile` 才有 id 可用）。
- **目录名校验**：拒绝 `..`、"."、控制字符、Windows 非法字符、段尾点/空格；盘符冒号仅允许出现在绝对路径开头。
- **MV3 manifest 双变体**：Chrome 121 之前拒绝 `background.scripts`，Firefox 从不支持 `background.service_worker`。
- **目录选取的浏览器限制**：`showDirectoryPicker` / `webkitdirectory` 只暴露目录名、不给绝对路径；要写到下载目录之外，用「选绝对目录」（另存为对话框能拿到完整路径）或手输绝对路径。

## License

MIT
