# StealFire Desktop

**StealFire Desktop** 是 `StealFire` 网页端（线上地址：`https://stealfire.fdmxllex.cn`）的 macOS 与 Windows 轻量桌面套壳应用，基于 Electron 构建。仓库里也有 Android 版。

## 为什么做这个桌面端

1. **避免浏览器自动休眠清理**：在 Chrome 等浏览器中，长时间未切回的标签页容易被自动释放内存、降频或断开实时流式输出。桌面壳直接关闭后台节流并支持常驻托盘，保证会话持续活跃。
2. **与网页端功能完全一致**：窗口直接加载服务器上的网页，不重写前端、不内嵌服务端、不改写鉴权 Cookie 和同源校验，所有功能、布局和后续网页迭代都实时保持一致。
3. **跨平台自动更新**：只有桌面壳本身升级时才需要发新版安装包；Windows 走 `electron-updater` 自动下载与静默安装，macOS 同时兼容有签名（原生静默更新）和无签名（下载校验后一键替换重启）两种模式。

## 连接方式

- **SSH 直连（默认）**：应用用本机的 `ssh` 命令连接服务器，再通过这条连接打开网页，不经过 Cloudflare。要求在终端运行 `ssh xtech-server` 时不需要输入密码；主机名可以在“设置”里修改。断开后会自动重连。
- **网址**：打开 `https://stealfire.fdmxllex.cn`。启动后 SSH 一直没有连上时，应用会改用网址，并说明 SSH 失败的原因。

两种方式的登录状态分开保存，第一次换到另一种方式时需要重新登录一次。

## Android 版

代码在 `android/`，安装包 `StealFire-<版本>-android.apk` 和桌面版放在同一个 Release 里（需要 Android 8.0 或更新）。

1. 安装并打开，在“设置”里填写服务器地址、SSH 端口和用户名。
2. 点“复制公钥”。密钥在手机上生成，私钥不离开手机。
3. 在服务器的 `~/.ssh/authorized_keys` 里加一行。这样写，这把钥匙只能打开 Steal Fire，不能执行命令，也不能转发到别的端口：

   ```
   restrict,port-forwarding,permitopen="127.0.0.1:18888",command="/bin/false" <手机上复制的公钥>
   ```

4. app 会自动连上。以后长按图标可以打开“设置”，里面的“更多”可以检查更新。

`android/e2e/run.sh` 在模拟器里走一遍以上流程，每次改动 `android/` 都会在 GitHub 上运行。

## 并行开发规划（两份独立文档）

本仓库已拆分为**文件零重叠、接口已冻结**的两条并行开发线，可分别交给两个独立 Agent 同时执行：

- **Part 1（Agent A）**：[docs/PLAN_PART1_SHELL.md](docs/PLAN_PART1_SHELL.md)
  - 负责桌面壳主进程、配置与 URL 路由策略、防清理保活窗口、登录态持久化、文件下载接管、原生菜单与快捷键透传、系统托盘、断网兜底页、设置弹窗及单元测试。
- **Part 2（Agent B）**：[docs/PLAN_PART2_UPDATER_CI.md](docs/PLAN_PART2_UPDATER_CI.md)
  - 负责跨平台自动更新引擎（Windows 原生 + macOS 签名/无签名双模式）、多平台图标生成、`electron-builder.yml` 打包配置、macOS entitlements、GitHub Actions 自动构建与 Release 发布流水线、`package-lock.json` 及单元测试。

## 并行工作目录与合并流程

1. 两位 Agent 各自基于 `main` 创建独立 worktree，避免互相覆盖：

```bash
# Agent A（Part 1：桌面壳）
git worktree add ../steal-fire-desktop-a -b feat/desktop-shell main

# Agent B（Part 2：自动更新与 CI/CD）
git worktree add ../steal-fire-desktop-b -b feat/updater-ci main
```

2. 两人分别完成并验证各自的单测（`npm run test:shell`、`npm run test:updater`）后，合并回 `main`：

```bash
git checkout main
git merge --no-ff feat/desktop-shell
git merge --no-ff feat/updater-ci
npm ci
npm test
git push origin main
```

3. 打版本标签触发首次 macOS + Windows 跨平台自动打包与 Release 发布：

```bash
git tag v0.1.0-beta.1
git push origin v0.1.0-beta.1
```

## macOS 未签名版本首次安装说明

在未配置 Apple Developer 签名证书前，macOS 首次打开从 GitHub Release 下载的应用时，系统可能会提示“无法验证开发者”。在终端执行一次以下命令清除隔离标记即可正常启动：

```bash
xattr -cr "/Applications/StealFire.app"
```
