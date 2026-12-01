# MarkSnapshot — 多浏览器书签免登录自动备份

免登录浏览器账号，跨 Chrome / Edge / Brave / Vivaldi / Opera / Firefox 自动备份书签，保留历史快照并每日清理 30 天前旧快照。

## 功能特性

- **免登录本地持久化**：监听书签变化，自动导出为 Netscape HTML 格式，写入下载目录
- **双层备份**：`latest`（最新状态）+ `history/`（按日归档），防误删隔离快照
- **误删检测**：书签骤降 >20% 且 >15 条时，额外生成 `alert_<timestamp>.html` 隔离快照
- **每日维护**：`chrome.alarms` 周期 24h，无变动也清理 30 天前旧快照
- **目录可配置**：弹窗内浏览选择或手动输入备份子目录，支持嵌套路径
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
    └── run-selftest.mjs       离线自检 (199 项)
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
| 弹窗底部「备份目录」 | 浏览选择或输入子目录，点保存 |
| 弹窗底部「忽略此告警」 | 手动关闭误删告警 |

备份文件写入 `下载目录/<配置目录>/`：

```
下载目录/BookmarkBackups/
├── bookmarks_chrome_latest.html          最新备份
└── history/
    ├── bookmarks_chrome_2026-12-01.html  按日归档
    └── bookmarks_chrome_alert_1796...    误删隔离快照
```

## 自检

```powershell
node selftest/run-selftest.mjs
```

199 项测试覆盖：备份双写、误删隔离、30 天清理、跨浏览器 API 适配、目录校验、popup DOM 行为、manifest 双变体字段互斥、下载记录生命周期。

## 技术要点

- **跨浏览器 API 适配**：Firefox `browser.*` 严格校验实参，不接受尾部回调；Chrome `chrome.*` 两者皆可。按宿主命名空间二选一。
- **下载记录生命周期**：`latest` 写完即擦记录（不堆积下载列表），`history/` 必须保留记录（30 天后 `removeFile` 才有 id 可用）。
- **目录名校验**：拒绝 `..`、盘符、绝对路径、Windows 非法字符；首尾斜杠归一为相对路径。
- **MV3 manifest 双变体**：Chrome 121 之前拒绝 `background.scripts`，Firefox 从不支持 `background.service_worker`。

## License

MIT
