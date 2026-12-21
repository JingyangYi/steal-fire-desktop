# 开发规划 Part 2：自动更新引擎、图标打包与跨平台 CI/CD（Agent B）

> 本文档为**完全自包含**的执行规格。你（Agent B）只需阅读本文档即可独立完成 Part 2 的全部开发与测试，无需阅读 Part 1。

---

## 1. 任务定位与背景

- 本仓库（`/home/yijingyang/steal-fire-desktop`，远端公开仓库 `https://github.com/JingyangYi/steal-fire-desktop`）是 **Steal Fire** 网页端（线上地址：`https://stealfire.fdmxllex.cn`）的 macOS + Windows 轻量 Electron 套壳应用。
- 关键背景：
  - 本项目采用 **两层更新思路**：日常网页功能改动在服务端直接生效，无需重新发桌面包；只有桌面壳本身升级（Electron 升级、菜单/托盘/快捷键/更新器改动）才通过 GitHub Releases 自动分发桌面安装包。
  - 当前尚未购买 Apple Developer ID（\$99/年）和 Windows 商业代码签名证书。因此必须**不阻塞于商业证书**：Windows 端无证书即可使用 `electron-updater` 完整静默下载并安装（仍强制校验 SHA512）；macOS 端需要**同时兼容“有签名”和“无签名”双模式**，无签名时也能自动检测、下载校验并引导/一键替换更新。
  - 仓库已设为 **Public**，GitHub Actions 对 `macos-latest` 和 `windows-latest` Runner 免费不限分钟，`electron-updater` 拉取 Public Release 无需内置任何 Token。
- **你的职责（Part 2）**：完成跨平台自动更新引擎（`src/updater.mjs`、`src/updater-mac.mjs`）、多平台图标资源生成、`electron-builder.yml` 打包配置、`build/entitlements.mac.plist`、GitHub Actions 跨平台自动构建与 Release 发布流水线、`package-lock.json` 锁文件，以及对应单元测试。
- **另一位并行 Agent A 的职责（Part 1）**：负责 Electron 主进程、窗口/菜单/托盘、离线页/设置页（会按冻结契约调用你的 `src/updater.mjs` 并引用你的图标文件）。

---

## 2. 并行隔离与严格文件归属（红线）

### 工作分支与目录
在开始任何修改前，从 `main` 创建你的独立 worktree，全程只在该目录内工作：

```bash
git -C /home/yijingyang/steal-fire-desktop worktree add ../steal-fire-desktop-b -b feat/updater-ci main
cd /home/yijingyang/steal-fire-desktop-b
```

### 你独占创建并维护的文件
- `src/updater.mjs`
- `src/updater-mac.mjs`
- `electron-builder.yml`
- `.github/workflows/release.yml`
- `build/entitlements.mac.plist`
- `scripts/generate-icons.mjs`
- `build/icon.png`
- `build/icon.icns`
- `build/icon.ico`
- `build/trayTemplate.png`
- `build/trayTemplate@2x.png`
- `build/tray.ico`
- `test/updater.test.mjs`
- `package-lock.json`（运行 `npm install` 生成并提交，确保 GitHub Actions `npm ci` 可确定性构建）

### 禁止创建或修改的文件（防止与 Agent A 合并冲突）
- **禁止修改 `package.json`**（依赖与脚本已冻结在 `main`；若发现确有阻断性缺陷，先不要擅自改动，在汇报中明确说明原因和建议）。
- **禁止创建或修改**：`src/main.mjs`、`src/config.mjs`、`src/url-policy.mjs`、`src/window.mjs`、`src/menu.mjs`、`src/tray.mjs`、`src/preload.cjs`、`renderer/*`、`test/shell.test.mjs`。
- **禁止**在 Linux 容器里折腾 Wine 交叉编译 Windows 安装包或强行在本机打包 macOS——跨平台打包全部交给 GitHub Actions。
- **禁止**把任何证书、私钥（`.p12` / `.cer` / `.key` / `.pem`）或个人 Token 提交到仓库。

---

## 3. 与 Part 1 的冻结接口契约（严格一致）

### 3.1 `src/updater.mjs` 导出签名

必须命名导出 `createUpdater(options)`：

- **入参 `options`**：
  - `app`：Electron `app` 实例（含 `app.isPackaged`、`app.getVersion()`、`app.getPath("temp")`、`app.getPath("exe")`、`app.quit()`）
  - `dialog`：Electron `dialog` 模块
  - `shell`：Electron `shell` 模块
  - `getMainWindow`：`() => BrowserWindow | null`
  - `getConfig`：`() => { autoCheckUpdates?: boolean, ... }`
  - `onStateChange`：`(state: UpdaterState) => void`
  - `setQuitting`：`() => void`（**关键**：在执行重启/退出以安装更新之前，**必须**先调用 `setQuitting?.()`，否则 macOS 的“关闭窗口隐藏而非退出”逻辑会拦截更新重启！）
- **返回值**：
  - `startAutoCheck()`：启动定时自动检查
  - `stopAutoCheck()`：停止并清理所有定时器
  - `checkForUpdates({ interactive = false } = {})`：`Promise<UpdaterState>`
  - `installUpdate()`：`Promise<void>`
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
    mode: "disabled" // "electron-updater" | "mac-unsigned" | "disabled"
  }
  ```

### 3.2 图标路径与打包解压约定

- Agent A 会在运行期读取以下图标路径：
  - macOS 托盘：`build/trayTemplate.png`（配合同目录 `build/trayTemplate@2x.png`）
  - Windows 托盘：`build/tray.ico`（回退 `build/icon.png`）
  - 应用图标：`build/icon.png`
- `electron-builder.yml` 中**必须**包含：
  ```yaml
  asarUnpack:
    - "build/**"
  ```
  防止打包后系统托盘无法从 `app.asar` 内部直接读取图标文件。

---

## 4. 逐模块详细设计规格

### 4.1 `src/updater.mjs`
跨平台自动更新统一入口。

1. **开发态保护**：
   - 若 `!app.isPackaged`：不发起网络更新检查，`mode` 设为 `"disabled"`。若用户手动触发 `checkForUpdates({ interactive: true })`，弹提示框告知“当前为开发运行模式，未启用自动更新”。
2. **定时调度**：
   - `startAutoCheck()`：延迟 10 秒进行首次静默检查，随后每 4 小时（`4 * 60 * 60 * 1000`）检查一次；每次定时触发前读取 `getConfig?.()?.autoCheckUpdates`，若为 `false` 则跳过。
   - `stopAutoCheck()`：清理首检 timeout 和周期 interval。
3. **防并发重入**：
   - 若当前 `state.status === "checking"` 或 `"downloading"`，再次调用 `checkForUpdates()` 直接返回当前状态快照，避免重复弹窗或重复下载。
4. **平台路由逻辑**：
   - **Windows（`process.platform === "win32"`）**：
     - 走 `electron-updater`（通过 `import { createRequire } from "node:module"` 或 `import pkg from "electron-updater"; const { autoUpdater } = pkg;` 兼容 ESM/CJS 互操作）。
     - 设置 `autoUpdater.autoDownload = true`、`autoUpdater.autoInstallOnAppQuit = true`、`autoUpdater.allowPrerelease = false`（或当当前版本号自身包含 `-` prerelease 标记时允许 prerelease，方便 `v0.1.0-beta.1` → `v0.1.0-beta.2` 测试！）。
     - 监听事件并同步状态到 `onStateChange`：
       - `checking-for-update` → `status: "checking"`
       - `update-available` → `status: "available"`, `availableVersion: info.version`
       - `update-not-available` → `status: "not-available"`（仅在 `interactive: true` 时弹提示“当前已是最新版本”）
       - `download-progress` → `status: "downloading"`, `progressPercent: Math.round(progress.percent || 0)`
       - `update-downloaded` → `status: "downloaded"`, `availableVersion: info.version`, `progressPercent: 100`，并弹原生对话框询问“新版本 `vX.Y.Z` 已下载完成，是否立即重启更新？”（按钮：“立即重启更新” / “稍后退出时安装”）。
       - `error` → `status: "error"`, `error: err?.message || String(err)`（仅 `interactive: true` 时弹窗，后台静默检查只记录日志和状态）。
     - `installUpdate()`：当 `status === "downloaded"` 时，**先调用 `setQuitting?.()`**，再调用 `autoUpdater.quitAndInstall()`。
   - **macOS（`process.platform === "darwin"`）**：
     - 检测当前 `.app` 是否经过有效 Apple Developer ID 签名（例如执行 `codesign -dv --verbose=2 <appBundlePath>` 检查输出是否包含 `Authority=Developer ID Application:` 且非 ad-hoc）。
     - **已签名**：走与 Windows 相同的 `electron-updater`（Squirrel.Mac）原生路径，`mode: "electron-updater"`。
     - **未签名（默认立即可用路径）**：委托给 `src/updater-mac.mjs`，`mode: "mac-unsigned"`。**绝对不要**在未签名 macOS 包上调用 Squirrel.Mac，否则一定会报错或崩溃。
   - **其他平台（如 Linux 开发测试）**：`mode: "disabled"`。
5. **可测试性**：允许通过可选依赖注入（如 `options._platform`、`options._isSignedMac`、`options._macUpdater`、`options._autoUpdater`）方便 `test/updater.test.mjs` 直接测试所有分支。

### 4.2 `src/updater-mac.mjs`
macOS 无签名自动更新器（复用 GitHub Releases 的同一个 `latest-mac.yml` 清单，**纯 Node 内置模块实现，不引入新依赖**）。

默认清单地址：
```js
export const DEFAULT_MAC_FEED_URL =
  "https://github.com/JingyangYi/steal-fire-desktop/releases/latest/download/latest-mac.yml";
```

必须导出以下纯函数（供单元测试直接覆盖）：
1. `compareSemver(a, b)`：
   - 比较两个版本字符串（允许可选 `v` 前缀，如 `"v0.1.2"` 与 `"0.1.10"`；正确支持 prerelease，如 `"0.1.0-beta.1" < "0.1.0-beta.2" < "0.1.0"`）。
   - 返回 `-1` / `0` / `1`。
2. `parseLatestMacYml(yamlText)`：
   - 解析 `electron-builder` 生成的 `latest-mac.yml`，提取 `version`、`releaseDate` 与 `files` 数组（每项包含 `url`、`sha512`、`size`）。
3. `selectMacAsset(manifest, arch = process.arch)`：
   - 根据当前 CPU 架构（`"arm64"` 或 `"x64"`）从 `manifest.files` 中选择最匹配的安装包：
     - 优先匹配对应架构的 `.zip`（用于一键解压替换 `.app`）；
     - 若无 `.zip` 再回退对应架构的 `.dmg`；
     - 架构匹配规则：若 `arch === "arm64"` 优先含 `arm64` 的文件名；若 `arch === "x64"` 优先含 `x64` 或不含 `arm64` 的文件名。
4. `verifyFileSha512(filePath, expectedBase64)`：
   - 流式计算文件 SHA512 摘要（base64），使用 `crypto.timingSafeEqual` 安全比对，返回布尔值。
5. `createMacUnsignedUpdater(options)`：
   - 检查流程：GET `feedUrl`（跟随 GitHub 302 重定向，设置 `User-Agent: steal-fire-desktop-updater` 和合理超时）→ `parseLatestMacYml` → `compareSemver(manifest.version, currentVersion) > 0` → `selectMacAsset`。
   - 下载流程：下载对应资源到 `path.join(app.getPath("temp"), "steal-fire-update", filename)`，实时汇报下载百分比进度到 `onStateChange`；完成后强制执行 `verifyFileSha512`，校验失败立刻删除临时文件并报告错误。
   - 安装流程（`installUpdate()`）：
     - 校验通过后弹窗询问：“发现并已下载新版本 `vX.Y.Z`（已完成 SHA512 校验）”，提供三个清晰选项：
       - **一键更新并重启**（当资产是 `.zip` 且能定位当前运行的 `.app` 包路径且目录可写时可用）：
         - 生成一个独立的临时 shell 脚本，使用 `spawn("/bin/sh", [scriptPath], { detached: true, stdio: "ignore" }).unref()` 启动；
         - 脚本逻辑：等待当前 `process.pid` 退出（最多 30 秒）→ `ditto -xk <zip> <extractDir>` 解压 → 找到解压后的 `*.app` → 备份或直接原子替换为目标 `.app` → 执行 `xattr -cr <targetApp>` 清理隔离属性 → 执行 `open -n <targetApp>` 重新启动应用 → 清理临时文件；
         - 启动脚本后**必须先调用 `setQuitting?.()`**，再调用 `app.quit()`。
       - **打开安装包手动替换**：调用 `shell.openPath(downloadedFilePath)` 打开 `.dmg` 或 `.zip`。
       - **稍后再说**：保留已下载文件，菜单中继续显示“重启并安装更新”。
   - 安全性要求：所有传给 shell 脚本的路径必须严格用单引号转义（或在脚本里通过环境变量传递 `ZIP_PATH` / `APP_PATH` / `OLD_PID`），**严禁**拼接未转义字符串导致命令注入或空格路径报错（注意 `"Steal Fire.app"` 文件名本身包含空格！）。

### 4.3 `scripts/generate-icons.mjs` 与 `build/*`
从仓库已有的 `build/icon.svg`（Steal Fire 暖橙底 `#D97757` + 米白 `W` 火花标）生成全平台标准二进制图标，并**将生成的图标文件一并提交到 Git**（这样 GitHub Actions Runner 无需额外安装图形渲染工具就能直接打包）。

需要产出：
1. `build/icon.png`（512×512 PNG，彩色主图标）
2. `build/icon.ico`（Windows 多尺寸 ICO，至少包含 16/32/48/64/128/256 像素层）
3. `build/icon.icns`（macOS ICNS，至少包含 `icp4`~`ic10` 或 `ic07`/`ic08`/`ic09`/`ic10` PNG chunk，确保 Finder 与 Dock 清晰）
4. `build/trayTemplate.png`（16×16 单色黑 + 透明背景 PNG，用于 macOS 菜单栏 Template 图标）
5. `build/trayTemplate@2x.png`（32×32 单色黑 + 透明背景 PNG，Retina 屏使用）
6. `build/tray.ico`（Windows 托盘 ICO，包含 16/32 尺寸）

实现建议：
- 不要在 `package.json` 新增需要原生编译的依赖。
- 可以优先检测本机已有工具（如 `rsvg-convert` / `inkscape` / `cairosvg` / `PIL`），或用纯 Node 脚本精准按 `build/icon.svg` 的几何矢量（圆角矩形 + 折线 + 圆点）光栅化抗锯齿 RGBA 像素并编码为标准 PNG，再以纯 JS 封装标准的 ICO 与 ICNS 容器格式。只要 `scripts/generate-icons.mjs` 可重复运行（`npm run icons`）且生成的 6 个文件均为合法二进制格式、视觉上忠实还原 `build/icon.svg` 即可。
- 同时创建 `build/entitlements.mac.plist`，包含 Electron 运行及后续公证所需的标准权限：
  - `com.apple.security.cs.allow-jit` (`true`)
  - `com.apple.security.cs.allow-unsigned-executable-memory` (`true`)
  - `com.apple.security.cs.disable-library-validation` (`true`)
  - `com.apple.security.network.client` (`true`)

### 4.4 `electron-builder.yml`
关键配置要点（请确保所有字段符合 `electron-builder` v26 规范）：

```yaml
appId: cn.fdmxllex.stealfire
productName: Steal Fire
copyright: Copyright © 2026 Jingyang Yi

directories:
  buildResources: build
  output: dist

files:
  - "src/**/*"
  - "renderer/**/*"
  - "build/icon.png"
  - "build/icon.ico"
  - "build/tray*"
  - "package.json"
  - "!**/*.test.mjs"
  - "!docs/**/*"
  - "!scripts/**/*"
  - "!.github/**/*"

asar: true
asarUnpack:
  - "build/**"

publish:
  - provider: github
    owner: JingyangYi
    repo: steal-fire-desktop
    releaseType: release

mac:
  category: public.app-category.developer-tools
  icon: build/icon.icns
  hardenedRuntime: true
  gatekeeperAssess: false
  entitlements: build/entitlements.mac.plist
  entitlementsInherit: build/entitlements.mac.plist
  artifactName: "${productName}-${version}-mac-${arch}.${ext}"
  target:
    - target: dmg
      arch:
        - arm64
        - x64
    - target: zip
      arch:
        - arm64
        - x64

dmg:
  sign: false

win:
  icon: build/icon.ico
  artifactName: "${productName}-Setup-${version}-win-${arch}.${ext}"
  target:
    - target: nsis
      arch:
        - x64

nsis:
  oneClick: false
  allowToChangeInstallationDirectory: true
  createDesktopShortcut: true
  createStartMenuShortcut: true
  shortcutName: Steal Fire
```

注意：
- `win` 下故意**不设置 `publisherName`**，确保无证书时 `electron-updater` 只校验 `latest.yml` 的 SHA512 哈希而不因缺商业签名拒绝自动更新。
- 文件名中使用 `${arch}` 清晰区分 `arm64` 与 `x64`，避免产物覆盖并方便 `selectMacAsset` 精准识别。
- `artifactName` 包含空格时 `electron-builder` 会自动处理 URL 编码；如果担心 GitHub URL 中空格差异，建议改用 `Steal-Fire-${version}-mac-${arch}.${ext}` 与 `Steal-Fire-Setup-${version}-win-${arch}.${ext}`，对 `latest-mac.yml` 和脚本最稳妥！

### 4.5 `.github/workflows/release.yml`
设计干净可靠的跨平台 CI/CD 流水线：

- **触发方式**：
  - `push` → `tags: ["v*"]`
  - `workflow_dispatch`：提供手动选项 `publish_mode`（`draft` / `release`，默认 `draft`），方便试跑打包而不影响正式 `latest` Release。
- **权限**：`permissions: contents: write`
- **两个并行 Job**：
  1. `build-mac`（`runs-on: macos-latest`）：
     - `actions/checkout@v4`
     - `actions/setup-node@v4`（`node-version: 22`, `cache: "npm"`）
     - `npm ci`
     - `npm test`（前置测试门禁）
     - 动态签名判断步骤：若 `secrets.CSC_LINK` 非空，则传入 `CSC_LINK`、`CSC_KEY_PASSWORD` 及可选公证环境变量（`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`）；若为空，则显式设置 `CSC_IDENTITY_AUTO_DISCOVERY: "false"`，保证零证书也能顺利产出 `.dmg`、`.zip`、`latest-mac.yml` 和 `.blockmap`。
     - 执行 `npx electron-builder --mac --config electron-builder.yml --publish always`（当 tag 包含 `-` 预发布标记或手动指定 `draft` 时按需设置，确保正式 `v*.*.*` 发布到 latest Release；`GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`）。
     - 若只是 `workflow_dispatch` 不想自动发正式版，也可支持上传 Actions Artifacts 作为检查产物。
  2. `build-win`（`runs-on: windows-latest`）：
     - `actions/checkout@v4`
     - `actions/setup-node@v4`（`node-version: 22`, `cache: "npm"`）
     - `npm ci`
     - `npm test`
     - 执行 `npx electron-builder --win --config electron-builder.yml --publish always`（`GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`）。
- 并发安全建议：两个 Job 同时往同一个 GitHub Release 上传资产时，通常 `electron-builder` 能正常处理；为稳妥起见，也可以在 Job 中设置 `publish: never` 配合 `actions/upload-artifact@v4`，再增加一个 `release` 汇聚 Job 用 `softprops/action-gh-release@v2`（或 `gh release create/upload`）一次性创建 Release 并上传两平台的全部产物（`.dmg`, `.zip`, `latest-mac.yml`, `.exe`, `.blockmap`, `latest.yml`）！**推荐这种“并行构建 + 汇聚发布”模式**，彻底避免 Mac/Win 两个并发 Job 抢先创建 Release 时的竞态报错。

### 4.6 生成 `package-lock.json`
在你的 worktree 中运行一次 `npm install` 生成完整的 `package-lock.json` 并提交（不要修改 `package.json`）。确保 GitHub Actions 的 `npm ci` 可以顺利执行。

---

## 5. 单元测试与验收标准

### `test/updater.test.mjs`
使用 Node 内置 `node:test` 与 `node:assert/strict`，至少覆盖：
1. `compareSemver`：正式版比较（`0.1.0` vs `0.1.1`、`0.1.2` vs `0.1.10`、`v0.2.0` vs `0.2.0`）、预发布版比较（`0.1.0-beta.1` vs `0.1.0-beta.2` vs `0.1.0`）。
2. `parseLatestMacYml`：解析标准多文件 `latest-mac.yml`（含 `version`、`url`、`sha512`、`size`、引号包裹/无引号）。
3. `selectMacAsset`：在 `arm64` 和 `x64` 下分别精准选择对应的 `.zip`；没有 `.zip` 时正确回退到对应架构的 `.dmg`。
4. `verifyFileSha512`：临时文件正确 SHA512 返回 `true`，内容被篡改或哈希不匹配返回 `false`。
5. `createUpdater`：
   - 开发态（`app.isPackaged: false`）下 `mode === "disabled"`，静默检查不发起网络请求。
   - 状态机防并发重入检查。
   - 模拟安装更新时确认 `setQuitting()` 在 `quitAndInstall()` / `app.quit()` 之前被调用。
6. 静态资产与配置校验：
   - 校验 `build/icon.png`、`build/icon.icns`、`build/icon.ico`、`build/trayTemplate.png`、`build/trayTemplate@2x.png`、`build/tray.ico`、`build/entitlements.mac.plist` 均存在且非空，并校验魔数（PNG 头 `89 50 4E 47`、ICO 头 `00 00 01 00`、ICNS 头 `icns`）。
   - 校验 `electron-builder.yml` 与 `.github/workflows/release.yml` 存在且基本 YAML 结构合法（若可用 `python3 -c 'import yaml; ...'` 做严格 YAML 解析校验）。

### 交付验收命令
```bash
npm run icons
node --check src/updater.mjs src/updater-mac.mjs scripts/generate-icons.mjs
npm run test:updater
git status
```
必须满足：
- 全部单元测试通过；
- YAML 校验通过（`electron-builder.yml` 和 `.github/workflows/release.yml`）；
- 6 个二进制图标头信息合法且大小合理；
- `git status` 中**不包含** `package.json` 改动，**不包含**任何属于 Part 1 的文件（`src/main.mjs` 等）；
- 在你的分支 `feat/updater-ci` 上提交干净的 commit（含 `package-lock.json`），并汇报改动摘要与测试输出。
