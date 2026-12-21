# 开发规划 Part 1：桌面壳核心、防清理保活与网页端功能对齐（Agent A）

> 本文档为**完全自包含**的执行规格。你（Agent A）只需阅读本文档即可独立完成 Part 1 的全部开发与测试，无需阅读 Part 2。

---

## 1. 任务定位与背景

- 本仓库（`/home/yijingyang/steal-fire-desktop`，远端公开仓库 `https://github.com/JingyangYi/steal-fire-desktop`）是 **Steal Fire** 网页端（线上地址：`https://stealfire.fdmxllex.cn`）的 macOS + Windows 轻量 Electron 套壳应用。
- 为什么要做它：用户希望在桌面端直接运行网页版，功能与网页端保持 100% 一致，同时彻底规避 Chrome 自动清理闲置标签页、冻结定时器或断开实时回复流（SSE）的问题。
- 网页端关键现状（开发时必须对齐）：
  - 鉴权方式：服务端使用名为 `sf_session` 的 30 天签名 Cookie（`HttpOnly; Secure; SameSite=Lax`），未登录访问 `/` 会 302 跳转到 `/login`；POST/DELETE 接口会校验同源请求头（`sec-fetch-site` 与 `origin`）。
  - 实时回复流：通过长连接 SSE（Server-Sent Events）持续接收输出，服务端每 15 秒发送一次保活心跳。
  - 前端缓存：使用 IndexedDB（库名 `steal-fire`）、`localStorage` 和 Service Worker（`/sw.js`）。
  - 站内/站外链接行为：
    - 外部链接（Markdown 外链、附件外链）应交给系统默认浏览器打开。
    - 站内“新标签页打开 / 附件预览”（如 `/api/fs/raw?...`、`/api/file?path=...`）**必须**在应用内独立子窗口打开，因为系统浏览器没有 `sf_session` Cookie 会返回 401。
  - 文件下载与导出：包括导出会话 Markdown（浏览器 `blob:` 下载）、下载服务器文件（`/api/fs/raw?...&download=1`）、下载附件与原图（`/api/file?...&download=1`）。
  - 网页端已有快捷键：`Cmd/Ctrl+K`（搜索会话）、`Cmd/Ctrl+B`（收起/展开侧栏）、`Cmd/Ctrl+F`（会话内查找）、`Cmd/Ctrl+/`（快捷键面板）、`Cmd/Ctrl+Enter`（发送消息）。
  - 视觉风格：深色主背景 `#101214`，卡片背景 `#181b1f`，边框 `#30363d`，主文字 `#edf1f5`，强调色 `#e8b96e`（与网页端 `login.html` 保持一致）。
- **你的职责（Part 1）**：完成桌面壳主进程、本地配置存储、URL 路由策略、防休眠/防清理保活窗口、登录态持久化、文件下载接管、原生菜单与快捷键透传、系统托盘、断网兜底页、设置弹窗以及对应单元测试。
- **另一位并行 Agent B 的职责（Part 2）**：负责自动更新模块（`src/updater.mjs`、`src/updater-mac.mjs`）、图标生成、`electron-builder.yml`、GitHub Actions 跨平台打包发布、`package-lock.json` 和更新模块的单元测试。

---

## 2. 并行隔离与严格文件归属（红线）

### 工作分支与目录
在开始任何修改前，从 `main` 创建你的独立 worktree，全程只在该目录内工作：

```bash
git -C /home/yijingyang/steal-fire-desktop worktree add ../steal-fire-desktop-a -b feat/desktop-shell main
cd /home/yijingyang/steal-fire-desktop-a
```

### 你独占创建并维护的文件
- `src/main.mjs`
- `src/config.mjs`
- `src/url-policy.mjs`
- `src/window.mjs`
- `src/menu.mjs`
- `src/tray.mjs`
- `src/preload.cjs`
- `renderer/offline.html`
- `renderer/settings.html`
- `test/shell.test.mjs`

### 禁止创建或修改的文件（防止与 Agent B 合并冲突）
- **禁止修改 `package.json`**（依赖与脚本已冻结在 `main`）。
- **禁止提交 `package-lock.json`**（`package-lock.json` 由 Agent B 统一生成并提交；若你需要在本地安装依赖调试，请使用 `npm install --no-package-lock`，并确保 `git status` 中没有 `package-lock.json`）。
- **禁止创建或修改**：`src/updater.mjs`、`src/updater-mac.mjs`、`electron-builder.yml`、`.github/*`、`scripts/*`、`build/*`、`test/updater.test.mjs`。
- **禁止修改** `/home/yijingyang/steal-fire` 或 `/home/yijingyang/steal-fire-ui` 下的任何服务端或网页代码。
- **禁止改用 Tauri** 或自建原生聊天界面、禁止内嵌 Node 服务端、禁止通过自定义协议代理或改写请求头。

---

## 3. 与 Part 2 的冻结接口契约（严格一致）

为了让你的分支在合并前就能独立运行、合并后零改动对接 Agent B 的自动更新模块，必须严格遵守以下两项契约。

### 3.1 `src/updater.mjs` 动态加载与调用签名

在 `src/main.mjs` 中使用动态 `import()` 加载 `./updater.mjs`；当该文件尚未合并进来（抛出 `ERR_MODULE_NOT_FOUND`）时，自动回退到一个空实现（noop updater），确保合并前也能正常启动与测试：

```js
async function loadUpdaterModule() {
  try {
    return await import("./updater.mjs");
  } catch (err) {
    if (err?.code === "ERR_MODULE_NOT_FOUND") {
      return { createUpdater: createNoopUpdater };
    }
    throw err;
  }
}
```

`createUpdater(options)` 约定签名：

- **入参 `options`**：
  - `app`：Electron `app` 实例
  - `dialog`：Electron `dialog` 模块
  - `shell`：Electron `shell` 模块
  - `getMainWindow`：`() => BrowserWindow | null`
  - `getConfig`：`() => DesktopConfig`
  - `onStateChange`：`(state: UpdaterState) => void`（用于刷新菜单文案和通知设置页）
  - `setQuitting`：`() => void`（**关键**：自动更新准备退出安装前会先调用此回调；主进程必须在这里将 `isQuitting` 设为 `true`，否则 macOS 的“点关闭隐藏窗口而非退出”逻辑会拦截更新重启！）
- **返回值**：
  - `startAutoCheck()`：启动定时自动检查
  - `stopAutoCheck()`：停止定时自动检查（在 `before-quit` 中调用）
  - `checkForUpdates({ interactive })`：`Promise<UpdaterState>`（`interactive: true` 为用户手动点击菜单/按钮触发，`false` 为后台静默检查）
  - `installUpdate()`：`Promise<void> | void`（触发安装已下载的新版本）
  - `getState()`：`() => UpdaterState`
- **`UpdaterState` 对象结构**：
  ```js
  {
    status: "idle", // "idle" | "checking" | "available" | "downloading" | "downloaded" | "not-available" | "error"
    currentVersion: "0.1.0",
    availableVersion: null,
    progressPercent: 0,
    releaseUrl: null,
    error: null,
    mode: "disabled" // 例如 "electron-updater" | "mac-unsigned" | "disabled"
  }
  ```

### 3.2 图标文件路径约定（需做存在性兜底）

Agent B 会在 `build/` 目录生成以下图标文件：
- macOS 托盘：`build/trayTemplate.png`（Electron 会自动加载同目录的 `build/trayTemplate@2x.png` 作为 Retina 图标）
- Windows 托盘：`build/tray.ico`（若不存在则回退 `build/icon.png`）
- 应用窗口图标（主要用于 Windows/Linux 窗口栏）：`build/icon.png`

在合并前这些文件可能还不存在。`src/tray.mjs` 与 `src/window.mjs` 加载图标时必须先检查 `fs.existsSync(iconPath)`；若缺失，托盘侧打印一条 `console.warn` 并跳过创建托盘（或使用 `nativeImage.createEmpty()`），**绝对不能抛异常导致启动崩溃**。

---

## 4. 逐模块详细设计规格

### 4.1 `src/config.mjs`
负责桌面壳本地配置持久化，存储路径默认为 `path.join(app.getPath("userData"), "config.json")`。

- 设计为可注入 `filePath` 的工厂函数或辅助方法（例如 `loadConfig(filePath)`、`saveConfig(filePath, nextConfig)`、`DEFAULT_CONFIG`），方便 `test/shell.test.mjs` 直接在临时目录做单元测试，不依赖 Electron 环境。
- 默认字段与校验规则：
  - `serverUrl`: 默认 `"https://stealfire.fdmxllex.cn"`。写入时经 `normalizeServerUrl` 校验，仅允许 `http:` 或 `https:`；非法值拒绝写入或回退默认值。
  - `windowBounds`: `{ width: 1360, height: 880, x: null, y: null, isMaximized: false }`。宽高需设置最小合理下限（如 `width >= 800`、`height >= 600`）。
  - `closeToTray`: 默认 `process.platform === "win32"`（Windows 默认点击关闭最小化到托盘；macOS 无论此项如何，默认点左上角红叉隐藏窗口）。
  - `autoCheckUpdates`: 默认 `true`。
  - `openAtLogin`: 默认 `false`。
- 写入使用临时文件 + `renameSync`（原子写），避免异常退出写坏配置文件。

### 4.2 `src/url-policy.mjs`
纯函数模块（**禁止 import electron**），方便 `node --test` 直接验证。

导出以下函数：
1. `normalizeServerUrl(input)`：
   - 去除首尾空白，使用 `new URL(input)` 解析。
   - 仅允许 `http:` 和 `https:` 协议；拒绝 `file:`、`javascript:`、`data:`、`ftp:` 等一切其他协议。
   - 返回规范化后的字符串（去掉多余末尾斜杠；保留用户配置的合法路径或仅保留 origin，默认建议返回 `url.origin` + 非根路径）。
2. `classifyNavigation(targetUrl, serverUrl)`：
   - 解析失败或非 `http:`/`https:` 协议（排除 `about:blank` 按需处理）→ 返回 `"blocked"`。
   - `new URL(targetUrl).origin === new URL(serverUrl).origin` → 返回 `"same-origin"`。
   - 其他 `http:`/`https:` 链接 → 返回 `"external"`。
3. `decideWindowOpen(targetUrl, serverUrl)`：
   - `classifyNavigation` 为 `"same-origin"`（例如 `/api/fs/raw?...`、`/api/file?path=...`）→ 返回 `"child-window"`。
   - 为 `"external"` → 返回 `"external"`。
   - 为 `"blocked"` → 返回 `"deny"`。
4. `isLocalAppPage(url)`：
   - 判断 IPC 调用来源是否来自本应用的本地 `file://` 页面（配合路径校验，确保仅 `renderer/offline.html` 与 `renderer/settings.html` 可以调用桌面 IPC）。

### 4.3 `src/main.mjs`
主进程入口，按以下顺序初始化：

1. **单实例锁**：调用 `app.requestSingleInstanceLock()`。若返回 `false`，立即调用 `app.quit()` 并退出；监听 `second-instance` 事件，聚焦并恢复已有主窗口（若最小化或隐藏则 `show()` + `restore()` + `focus()`）。
2. **后台防降频与保活开关**（必须在 `app.whenReady()` 之前调用）：
   ```js
   app.commandLine.appendSwitch("disable-renderer-backgrounding");
   app.commandLine.appendSwitch("disable-background-timer-throttling");
   ```
3. **全局状态**：
   - `isQuitting = false`
   - `setQuitting = () => { isQuitting = true; }`
   - 监听 `before-quit`：设为 `isQuitting = true`，并调用 `updater.stopAutoCheck()`。
4. **启动流程（`app.whenReady()`）**：
   - 读取配置 `config`。
   - 应用开机自启设置（仅在 `app.isPackaged` 时调用 `app.setLoginItemSettings({ openAtLogin: Boolean(config.openAtLogin) })`）。
   - 初始化主窗口、原生菜单、系统托盘（兜底安全创建）。
   - 动态加载并创建 `updater`，调用 `updater.startAutoCheck()`。
   - 监听 `activate`（macOS 点击 Dock 图标）：若无主窗口则重建，若有则显示并聚焦主窗口，**不重载页面**。
   - 监听 `window-all-closed`：由于 macOS 与开启托盘的 Windows 需要在后台常驻，不要在这里直接 `app.quit()`（真正退出只由 `Cmd+Q`、托盘“退出”或 `setQuitting()` 后触发）。
5. **受控 IPC 注册（`ipcMain.handle`）**：
   - 每个 handler 入口都必须调用 `isLocalAppPage(event.senderFrame?.url)` 校验；若来源是远端网页，直接抛错拒绝。
   - 注册通道：
     - `desktop:get-settings`：返回 `{ config, currentVersion: app.getVersion(), platform: process.platform, updaterState }`
     - `desktop:save-settings`：校验并保存设置；若 `serverUrl` 发生变化，让主窗口立即 `loadURL(nextConfig.serverUrl)`；若 `openAtLogin` 发生变化，打包态下同步系统开机自启；更新菜单与托盘状态。
     - `desktop:reload-main`：主窗口重新加载当前配置的 `serverUrl`。
     - `desktop:open-settings`：打开/聚焦设置弹窗。
     - `desktop:check-updates`：调用 `updater.checkForUpdates({ interactive: true })`。
     - `desktop:install-update`：调用 `updater.installUpdate()`。
     - `desktop:get-updater-state`：返回 `updater.getState()`。

### 4.4 `src/window.mjs`
负责主窗口、同源预览子窗口、设置弹窗、下载接管、右键菜单和断网兜底。

1. **共享会话分区与安全基线**：
   - 主窗口和同源预览子窗口共用 `partition: "persist:steal-fire"`（确保 30 天 `sf_session` Cookie、IndexedDB `steal-fire`、`localStorage`、Service Worker 全部持久化且跨重启不丢失）。
   - `webPreferences` 固定：`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`、`backgroundThrottling: false`。
   - **远端网页主窗口与同源子窗口不挂载 `preload.cjs`**，保持远端页面零耦合、最小攻击面。
2. **主窗口创建与位置记忆**：
   - 创建时从 `config.windowBounds` 读取宽高与坐标；恢复坐标前使用 `screen.getAllDisplays()` 校验窗口是否仍落在某个可见显示器的工作区内，避免拔掉外接屏后窗口跑到屏幕外。
   - 监听 `resize` / `move` / `maximize` / `unmaximize`，防抖（如 500ms）保存最新 `windowBounds`（最大化时只更新 `isMaximized: true`，不覆盖还原尺寸）。
   - 主窗口标题随网页更新，默认 `"Steal Fire"`。
   - 直接调用 `mainWindow.loadURL(config.serverUrl)`。
3. **关闭拦截与后台常驻**：
   - 监听 `close` 事件：
     - 若 `!isQuitting && process.platform === "darwin"`：`event.preventDefault(); mainWindow.hide();`
     - 若 `!isQuitting && process.platform === "win32" && getConfig().closeToTray`：`event.preventDefault(); mainWindow.hide();`
4. **链接与导航分流**：
   - `webContents.setWindowOpenHandler(({ url }) => ...)`:
     - `"child-window"` → 返回 `{ action: "allow", overrideBrowserWindowOptions: { width: 1120, height: 780, backgroundColor: "#101214", autoHideMenuBar: true, webPreferences: { partition: "persist:steal-fire", contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } } }`（支持原生 PDF 预览、图片预览、HTML 沙箱预览，并自动共享登录 Cookie）。
     - `"external"` → 调用 `shell.openExternal(url)`，返回 `{ action: "deny" }`。
     - `"deny"` → 返回 `{ action: "deny" }`。
   - `webContents.on("will-navigate", (event, url) => ...)`:
     - 若 `url` 是本地 `offline.html` 跳转，或 `classifyNavigation(url, getConfig().serverUrl) === "same-origin"`，则放行（确保 `/login` ↔ `/` 登录流程正常）。
     - 若为 `"external"`，阻止主窗口跳走并调用 `shell.openExternal(url)`。
     - 若为 `"blocked"`，直接 `event.preventDefault()`。
   - 若在主窗口内使用 `setWindowOpenHandler` 打开了同源子窗口，也要给子窗口绑定同样的 `setWindowOpenHandler`、`will-navigate` 和右键菜单。
5. **文件下载接管（`session.fromPartition("persist:steal-fire").on("will-download", ...)`）**：
   - 覆盖 `blob:` 导出 Markdown、`/api/fs/raw?download=1`、`/api/file?download=1` 与原图下载。
   - 使用防重复监听器标记（避免重复注册）。
   - 让 Electron 弹出或使用默认保存位置（默认建议允许系统保存或存入 `Downloads` 目录；完成后通过 `item.once("done", (e, state) => ...)` 判断 `state === "completed"`，若 `Notification.isSupported()` 则发送中文系统通知“下载完成：<文件名>”，点击通知执行 `shell.showItemInFolder(item.getSavePath())`）。
6. **右键上下文菜单（`context-menu` 事件）**：
   - 编辑框内提供：撤销、重做、剪切、复制、粘贴、全选。
   - 选中文字时提供：复制。
   - 点击链接时提供：在默认浏览器中打开（外链）或在新窗口中打开（同源链接）、复制链接地址。
   - 点击图片时提供：复制图片、图片另存为（`webContents.downloadURL(params.srcURL)`）。
   - 末尾提供“检查元素”（方便排查线上问题）。
7. **断网 / Cloudflare Tunnel 抖动兜底**：
   - 监听 `did-fail-load`（仅处理 `isMainFrame === true` 且忽略 `errorCode === -3` 正常导航取消，以及忽略已处于 `offline.html` 自身时的失败）。
   - 加载 `renderer/offline.html`，并通过 query 传入 `code`、`desc`、`target`（当前 `config.serverUrl`）。
8. **清缓存但保留登录态的辅助函数 `clearWebCacheAndReload()`**：
   - 供菜单“清除网页缓存并强刷”调用：
     - `await ses.clearCache()`
     - `await ses.clearStorageData({ storages: ["serviceworkers", "cachestorage"] })`
     - **明确不清除** `cookies`、`localstorage`、`indexdb`，避免把用户踢出登录！
     - 最后调用 `mainWindow.loadURL(getConfig().serverUrl)`。
9. **设置弹窗 `openSettingsWindow()`**：
   - 单例 `BrowserWindow`（宽 520、高 560、`resizable: false`、`parent: mainWindow`、`modal: false`），加载 `renderer/settings.html`，**仅此窗口（和离线页需要时）挂载 `src/preload.cjs`**。

### 4.5 `src/menu.mjs`
负责构建并刷新原生应用菜单。

- **macOS 必须包含标准 `Edit` 菜单**（`undo` / `redo` / `cut` / `copy` / `paste` / `selectAll` / `pasteAndMatchStyle`），否则 `Cmd+C/V/X/A/Z` 在 Mac 输入框和对话文本里全部失效。
- **严禁注册网页端已占用的快捷键**：不要注册 `Cmd/Ctrl+K`、`Cmd/Ctrl+B`、`Cmd/Ctrl+F`、`Cmd/Ctrl+/`、`Cmd/Ctrl+Enter`，确保按键原样透传给网页端 JS。
- 推荐菜单结构：
  - **Steal Fire**（macOS 应用菜单）/ **文件**（Windows）：关于、打开设置（`CmdOrCtrl+,`）、检查更新（动态显示状态，当 `updaterState.status === "downloaded"` 时变为“重启并安装更新 vX.Y.Z”）、退出（`CmdOrCtrl+Q`）。
  - **编辑**：标准编辑角色（Undo / Redo / Cut / Copy / Paste / Select All）。
  - **视图**：重新加载（`CmdOrCtrl+R`）、清除网页缓存并强刷（`CmdOrCtrl+Shift+R`）、实际大小（`CmdOrCtrl+0`）、放大（`CmdOrCtrl+=`）、缩小（`CmdOrCtrl+-`）、全屏、切换开发者工具。
  - **窗口**：最小化、缩放、关闭窗口（隐藏到后台）。
  - **帮助**：打开线上网页（系统浏览器）、检查更新。
- 导出 `rebuildMenu(...)` 供 `updater` 状态变化时刷新菜单文本。

### 4.6 `src/tray.mjs`
负责系统托盘常驻与快速操作。

- 图标选择：
  - `darwin`：查找 `build/trayTemplate.png`（若存在则用 `nativeImage.createFromPath`，并调用 `img.setTemplateImage(true)` 适配浅色/深色菜单栏）。
  - `win32` / 其他：优先 `build/tray.ico`，回退 `build/icon.png`。
  - 若图标文件不存在：打印警告日志并优雅返回 noop 对象 `{ updateMenu() {}, destroy() {} }`，绝不崩溃。
- 托盘右键菜单：
  - 显示 Steal Fire 主窗口
  - 设置…
  - 检查更新 / 重启并安装更新（随 `updaterState` 动态变化）
  - 分隔线
  - 退出 Steal Fire（调用 `setQuitting()` 后执行 `app.quit()`）
- Windows 点击/双击托盘图标切换显示/隐藏并聚焦主窗口。

### 4.7 `src/preload.cjs`
使用 CommonJS（`.cjs`）以兼容 Electron `sandbox: true` 环境下的 preload 机制。

通过 `contextBridge.exposeInMainWorld("sfDesktop", { ... })` 仅暴露以下 7 个方法给本地 `renderer/settings.html` 和 `renderer/offline.html`：
- `getSettings()` → `ipcRenderer.invoke("desktop:get-settings")`
- `saveSettings(patch)` → `ipcRenderer.invoke("desktop:save-settings", patch)`
- `reloadMain()` → `ipcRenderer.invoke("desktop:reload-main")`
- `openSettings()` → `ipcRenderer.invoke("desktop:open-settings")`
- `checkUpdates()` → `ipcRenderer.invoke("desktop:check-updates")`
- `installUpdate()` → `ipcRenderer.invoke("desktop:install-update")`
- `getUpdaterState()` → `ipcRenderer.invoke("desktop:get-updater-state")`

（**注意**：不要在 `main.mjs` 的主窗口远端网页加载时挂载该 preload；只挂载在 `settings.html` 和 `offline.html` 两个本地窗口/页面加载路径上。若离线页直接在主窗口里加载，为了避免主窗口挂载高权限 preload，可在 `offline.html` 中通过纯导航重试 `location.href = targetUrl` 并用一个轻量安全策略处理“切换服务器地址”——例如通过拦截特定 `stealfire-action://open-settings` 或 `will-navigate` 触发打开设置弹窗，这样主窗口**永远无需挂载 preload**，安全边界最干净！）

### 4.8 `renderer/offline.html` 与 `renderer/settings.html`
视觉风格与 Steal Fire 网页端 `login.html` 统一：深色背景 `#101214`、卡片 `#181b1f`、边框 `#30363d`、主文字 `#edf1f5`、次文字 `#98a1ad`、强调按钮 `#e8b96e`（文字 `#241a0c`）。

- **`renderer/offline.html`**：
  - 读取 URL query 中的 `code`、`desc`、`target`。
  - 展示友好中文提示：“暂时无法连接到 Steal Fire 服务”，并列出可能原因（本机网络断开、Cloudflare Tunnel 波动或服务器重启中）及具体错误码。
  - **10 秒自动重试倒计时**（支持暂停/立即重试，倒计时归零后跳回 `target`）。
  - 提供“切换服务器地址”按钮（若主窗口无 preload，通过导航到约定拦截链接如 `app-action://settings` 由 `window.mjs` 的 `will-navigate` 拦截并调用 `openSettingsWindow()`）。
- **`renderer/settings.html`**：
  - 通过 `window.sfDesktop.getSettings()` 加载当前配置和更新状态。
  - 表单项：
    - 服务器地址（默认 `https://stealfire.fdmxllex.cn`，下方附快捷填充提示：线上地址 / 自定义本地开发地址）。
    - 关闭主窗口时最小化到托盘（仅 Windows 显示或说明在 macOS 上关闭红叉默认隐藏到后台）。
    - 启动后自动检查更新（checkbox）。
    - 开机自启（checkbox，提示仅打包版生效）。
  - 版本与更新卡片：显示当前版本号、更新状态文案、“检查更新”按钮；当状态为 `downloaded` 时显示“重启并安装更新”按钮。
  - “保存并应用”按钮提交 `saveSettings`，给出清晰的中文成功/错误反馈。

---

## 5. 单元测试与验收标准

### `test/shell.test.mjs`
使用 Node 内置 `node:test` 与 `node:assert/strict`（无第三方测试框架依赖），至少覆盖：
1. `config.mjs`：
   - 文件不存在时返回完整默认配置（含 `https://stealfire.fdmxllex.cn`）。
   - `saveConfig` + `loadConfig` 在临时目录正常持久化往返。
   - 非法 `serverUrl`（如 `javascript:alert(1)`、`file:///etc/passwd`、`not-a-url`）被正确拒绝或回退。
   - 窗口尺寸下限校验与缺失字段补全。
2. `url-policy.mjs`：
   - `normalizeServerUrl` 合法/非法输入判定。
   - `classifyNavigation` 对同源 `/`、`/login`、`/api/fs/raw?path=a` 返回 `"same-origin"`；对 `https://example.com` 返回 `"external"`；对 `file://`、`javascript:`、`data:` 返回 `"blocked"`。
   - `decideWindowOpen` 对同源预览链接返回 `"child-window"`、对外部链接返回 `"external"`、对非法协议返回 `"deny"`。
   - `isLocalAppPage` 对 `file://.../renderer/settings.html` 放行、对 `https://stealfire.fdmxllex.cn/` 拒绝。
3. 语法与契约检查：
   - 校验所有 `src/*.mjs` 语法无误（`node --check`）。
   - 校验 `renderer/offline.html`、`renderer/settings.html` 文件存在且非空。

### 交付验收命令
```bash
node --check src/main.mjs src/config.mjs src/url-policy.mjs src/window.mjs src/menu.mjs src/tray.mjs
npm run test:shell
git status
```
必须满足：
- 所有测试通过；
- `git status` 中**不包含** `package.json` 改动、**不包含** `package-lock.json`、**不包含**任何属于 Part 2 的文件；
- 在你的分支 `feat/desktop-shell` 上提交干净的 commit，并汇报改动摘要与测试输出。
