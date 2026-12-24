import { join } from "node:path";
import { app, dialog, ipcMain, powerMonitor, shell } from "electron";
import { loadConfig, saveConfig } from "./config.mjs";
import { isLocalAppPage, normalizeServerUrl } from "./url-policy.mjs";
import { TUNNEL_URL, createTunnel, needsSetup, normalizeSshHost } from "./tunnel.mjs";
import { createWindowManager } from "./window.mjs";
import { rebuildMenu } from "./menu.mjs";
import { createTray } from "./tray.mjs";
import { createNotices } from "./notices.mjs";

function createNoopUpdater({ app }) {
  const state = {
    status: "idle", currentVersion: app.getVersion(), availableVersion: null,
    progressPercent: 0, releaseUrl: null, error: null, mode: "disabled",
  };
  return {
    startAutoCheck() {},
    stopAutoCheck() {},
    async checkForUpdates() { return state; },
    installUpdate() {},
    getState: () => state,
  };
}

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

function handleLocal(channel, handler) {
  ipcMain.handle("desktop:" + channel, (event, ...args) => {
    if (!isLocalAppPage(event.senderFrame?.url) || event.senderFrame !== event.sender.mainFrame) {
      throw new Error("仅允许本地应用页面调用桌面接口。");
    }
    return handler(...args);
  });
}

function applyLoginSetting(config) {
  if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: Boolean(config.openAtLogin) });
}

function settingsPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("无效的设置。");
  const result = {};
  if (Object.hasOwn(patch, "connection")) {
    if (!["ssh", "address"].includes(patch.connection)) throw new Error("无效的连接方式。");
    result.connection = patch.connection;
  }
  if (Object.hasOwn(patch, "sshHost")) result.sshHost = normalizeSshHost(patch.sshHost);
  if (Object.hasOwn(patch, "serverUrl")) result.serverUrl = normalizeServerUrl(patch.serverUrl);
  for (const key of ["closeToTray", "autoCheckUpdates", "openAtLogin"]) {
    if (!Object.hasOwn(patch, key)) continue;
    if (typeof patch[key] !== "boolean") throw new Error("设置开关必须为布尔值。");
    result[key] = patch[key];
  }
  return result;
}

const SSH_PATIENCE = 20_000;

async function reachable(url) {
  try {
    return (await fetch(new URL("/login", url), { signal: AbortSignal.timeout(10_000) })).ok;
  } catch {
    return false;
  }
}

function start() {
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-background-timer-throttling");

  let isQuitting = false;
  let updater, windows, tray, notices, tunnel = null;
  const setQuitting = () => { isQuitting = true; };
  const showMain = () => {
    if (!isQuitting) windows?.showMainWindow();
  };
  app.on("second-instance", showMain);
  app.on("activate", showMain);
  app.on("window-all-closed", () => {
    // Keep the session alive for Dock, tray and second-instance activation.
  });
  app.on("before-quit", () => {
    setQuitting();
    updater?.stopAutoCheck();
  });
  app.on("will-quit", () => {
    notices?.stop();
    tray?.destroy();
    tunnel?.stop();
  });

  app.whenReady().then(async () => {
    const filePath = join(app.getPath("userData"), "config.json");
    let config = loadConfig(filePath);
    // Everything that opens or checks the page uses this address; in SSH mode it is the local end of the connection.
    const getConfig = () => config.connection === "ssh" && !viaAddress ? { ...config, serverUrl: TUNNEL_URL } : config;
    // SSH that never worked since the app started must not keep the user out: the page then opens through the address, and a message says why.
    let viaAddress = false, patience = null;
    const giveUpSsh = async current => {
      clearTimeout(patience);
      patience = null;
      const { error } = current.getState();
      const works = await reachable(config.serverUrl);
      if (tunnel !== current || current.getState().status === "ready" || isQuitting) return;
      if (!works) { // probably no network at all, so SSH goes on trying
        patience = setTimeout(giveUpSsh, SSH_PATIENCE, current);
        return;
      }
      viaAddress = true;
      tunnel = null;
      void current.stop();
      windows.reloadMain();
      const settings = {
        type: "warning", message: "SSH 直连没有成功，已改用网址打开",
        detail: `ssh ${config.sshHost}\n${error || "20 秒内没有连上"}\n\n网址要经过 Cloudflare，会比 SSH 直连慢。下次启动时会再试 SSH。`,
        buttons: ["知道了", "连接设置", "以后都用网址"], defaultId: 0, cancelId: 0,
      };
      const parent = windows.getMainWindow();
      const { response } = await (parent ? dialog.showMessageBox(parent, settings) : dialog.showMessageBox(settings));
      if (response === 1) windows.openSettingsWindow();
      if (response === 2) config = saveConfig(filePath, { ...config, connection: "address" });
    };
    const connect = async () => {
      clearTimeout(patience);
      viaAddress = false;
      const old = tunnel;
      tunnel = null;
      await old?.stop();
      if (config.connection !== "ssh" || isQuitting) return;
      const current = createTunnel({
        host: config.sshHost,
        onState: ({ status, error }) => {
          if (tunnel !== current) return;
          if (status === "ready") {
            clearTimeout(patience);
            patience = null;
          } else if (patience && needsSetup(error)) {
            void giveUpSsh(current).catch(console.error);
          }
          windows?.connectionChanged();
          if (status === "ready") notices?.again();
        },
      });
      tunnel = current;
      patience = setTimeout(giveUpSsh, SSH_PATIENCE, current);
    };
    await connect();
    powerMonitor.on("resume", () => { tunnel?.restart(); notices?.again(); });
    applyLoginSetting(config);
    windows = createWindowManager({
      getConfig,
      isQuitting: () => isQuitting,
      getConnection: () => tunnel?.getState() ?? null,
      saveBounds(bounds) {
        try {
          config = saveConfig(filePath, { ...config, windowBounds: { ...config.windowBounds, ...bounds } });
        } catch (error) {
          console.warn("无法保存窗口位置：", error.message);
        }
      },
      saveColor(pageColor) {
        try {
          config = saveConfig(filePath, { ...config, pageColor });
        } catch (error) {
          console.warn("无法保存页面颜色：", error.message);
        }
      },
    });

    updater = createNoopUpdater({ app });
    const checkUpdates = () => updater.checkForUpdates({ interactive: true });
    const installUpdate = () => updater.installUpdate();
    const actions = {
      ...windows, getConfig, updaterState: updater.getState(),
      checkUpdates: () => Promise.resolve(checkUpdates()).catch(console.error),
      installUpdate: () => Promise.resolve(installUpdate()).catch(console.error),
      quit() {
        setQuitting();
        app.quit();
      },
    };
    function refresh(state) {
      actions.updaterState = state;
      rebuildMenu(actions);
      tray?.updateMenu();
      windows.notifyUpdaterChange();
    }

    handleLocal("get-settings", () => ({
      config, currentVersion: app.getVersion(), platform: process.platform, updaterState: updater.getState(),
    }));
    handleLocal("save-settings", async (patch) => {
      const previous = config;
      config = saveConfig(filePath, { ...config, ...settingsPatch(patch) });
      const changed = key => config[key] !== previous[key];
      const again = changed("connection") || changed("sshHost") || (viaAddress && config.connection === "ssh");
      if (again) await connect();
      if (again || changed("serverUrl")) { windows.reloadMain(); notices?.again(); }
      if (config.openAtLogin !== previous.openAtLogin) applyLoginSetting(config);
      if (config.autoCheckUpdates !== previous.autoCheckUpdates) {
        if (config.autoCheckUpdates) updater.startAutoCheck();
        else updater.stopAutoCheck();
      }
      refresh(updater.getState());
      return config;
    });
    handleLocal("reload-main", windows.reloadMain);
    handleLocal("open-settings", windows.openSettingsWindow);
    handleLocal("check-updates", checkUpdates);
    handleLocal("install-update", installUpdate);
    handleLocal("get-updater-state", () => updater.getState());

    // The page opens from a copy on this device. After an update of the app, the first start fetches the newest page instead.
    if (config.pageVersion !== app.getVersion()) {
      try {
        await windows.clearPageCopy();
        config = saveConfig(filePath, { ...config, pageVersion: app.getVersion() });
      } catch (error) {
        console.warn("无法清除旧页面：", error.message);
      }
    }
    showMain();
    rebuildMenu(actions);
    tray = createTray(actions);
    // The number of replies that have ended and were not read yet, on the icon of the app.
    notices = createNotices({
      fetch: windows.fetchPage,
      getUrl: () => (tunnel && tunnel.getState().status !== "ready" ? null : getConfig().serverUrl),
      show(count) {
        if (process.platform === "darwin") app.dock?.setBadge(count ? String(count) : "");
        windows.setCount(count);
        tray?.setCount(count);
      },
    });
    windows.onPageOpened(notices.again); // a login has just happened, perhaps
    notices.start();
    const { createUpdater } = await loadUpdaterModule();
    if (isQuitting) return;
    updater = createUpdater({
      app, dialog, shell, getMainWindow: windows.getMainWindow,
      getConfig, onStateChange: refresh, setQuitting,
    });
    refresh(updater.getState());
    updater.startAutoCheck();
  }).catch((error) => {
    console.error(error);
    dialog.showErrorBox("StealFire 启动失败", error.message);
    app.quit();
  });
}

if (app.requestSingleInstanceLock()) start();
else app.quit();
