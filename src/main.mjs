import { join } from "node:path";
import { app, dialog, ipcMain, shell } from "electron";
import { loadConfig, saveConfig } from "./config.mjs";
import { isLocalAppPage, normalizeServerUrl } from "./url-policy.mjs";
import { createWindowManager } from "./window.mjs";
import { rebuildMenu } from "./menu.mjs";
import { createTray } from "./tray.mjs";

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
  if (Object.hasOwn(patch, "serverUrl")) result.serverUrl = normalizeServerUrl(patch.serverUrl);
  for (const key of ["closeToTray", "autoCheckUpdates", "openAtLogin"]) {
    if (!Object.hasOwn(patch, key)) continue;
    if (typeof patch[key] !== "boolean") throw new Error("设置开关必须为布尔值。");
    result[key] = patch[key];
  }
  return result;
}

function start() {
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  app.commandLine.appendSwitch("disable-background-timer-throttling");

  let isQuitting = false;
  let updater, windows, tray;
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
  app.on("will-quit", () => tray?.destroy());

  app.whenReady().then(async () => {
    const filePath = join(app.getPath("userData"), "config.json");
    let config = loadConfig(filePath);
    const getConfig = () => config;
    applyLoginSetting(config);
    windows = createWindowManager({
      getConfig,
      isQuitting: () => isQuitting,
      saveBounds(bounds) {
        try {
          config = saveConfig(filePath, { ...config, windowBounds: { ...config.windowBounds, ...bounds } });
        } catch (error) {
          console.warn("无法保存窗口位置：", error.message);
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
    handleLocal("save-settings", (patch) => {
      const previous = config;
      config = saveConfig(filePath, { ...config, ...settingsPatch(patch) });
      if (config.serverUrl !== previous.serverUrl) windows.reloadMain();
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

    showMain();
    rebuildMenu(actions);
    tray = createTray(actions);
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
    dialog.showErrorBox("Steal Fire 启动失败", error.message);
    app.quit();
  });
}

if (app.requestSingleInstanceLock()) start();
else app.quit();
