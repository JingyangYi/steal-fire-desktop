import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { appBundlePath, createMacUnsignedUpdater } from "./updater-mac.mjs";

function isSignedMac(app) {
  const bundle = appBundlePath(app);
  if (!bundle) return false;
  const codesign = (...args) => spawnSync("/usr/bin/codesign", [...args, bundle], {
    encoding: "utf8", timeout: 5000,
  });
  const info = codesign("-dv", "--verbose=2");
  return info.status === 0 && /^Authority=Developer ID Application:/m.test(info.stderr)
    && !/^Signature=adhoc/m.test(info.stderr) && codesign("--verify").status === 0;
}

function getMode({ app, _platform = process.platform, _isSignedMac = isSignedMac }) {
  if (!app.isPackaged) return "disabled";
  if (_platform === "win32") return "electron-updater";
  if (_platform !== "darwin") return "disabled";
  const signed = typeof _isSignedMac === "function" ? _isSignedMac(app) : _isSignedMac;
  return signed === true ? "electron-updater" : "mac-unsigned";
}

export function createUpdater(options) {
  const { app, dialog, getMainWindow, getConfig, setQuitting, onStateChange } = options;
  const mode = getMode(options);
  const currentVersion = app.getVersion();
  const reset = { availableVersion: null, progressPercent: 0, releaseUrl: null, error: null };
  let state = { status: "idle", currentVersion, ...reset, mode };
  let native, mac, firstCheck, interval;
  let interactive = false, busy = false, installing = false;

  const getState = () => ({ ...state });
  function update(patch) {
    state = { ...state, ...patch };
    onStateChange?.(getState());
  }

  function showMessage(settings) {
    const parent = getMainWindow?.();
    return parent && !parent.isDestroyed?.()
      ? dialog.showMessageBox(parent, settings)
      : dialog.showMessageBox(settings);
  }

  function fail(error, notify = interactive) {
    const message = error?.message || String(error);
    // electron-updater both emits "error" and rejects the same operation.
    if (state.status === "error" && state.error === message) return;
    update({ status: "error", error: message });
    console.error("更新失败：", message);
    if (notify) void showMessage({ type: "error", message: "更新失败", detail: message });
  }

  async function installUpdate() {
    if (state.status !== "downloaded" || installing) return;
    installing = true;
    try {
      if (mac) {
        await mac.installUpdate();
      } else {
        setQuitting?.();
        native.quitAndInstall(true, true); // Windows: no installer window, and the app opens again
      }
    } catch (error) {
      fail(error, true);
    } finally {
      installing = false;
    }
  }

  async function promptRestart(version) {
    const { response } = await showMessage({
      type: "info",
      message: `新版本 v${version} 已下载完成，是否立即重启更新？`,
      buttons: ["立即重启更新", "稍后退出时安装"],
      defaultId: 0, cancelId: 1,
    });
    if (response === 0) await installUpdate();
  }

  if (mode === "mac-unsigned") {
    mac = options._macUpdater ?? createMacUnsignedUpdater({
      ...options, showMessage, onStateChange: update,
    });
  } else if (mode === "electron-updater") {
    // Loading the singleton constructs Squirrel.Mac; never do this on unsigned macOS.
    native = options._autoUpdater ?? createRequire(import.meta.url)("electron-updater").autoUpdater;
    native.autoDownload = true;
    native.autoInstallOnAppQuit = true;
    native.allowPrerelease = currentVersion.split("+")[0].includes("-");
    native.on("checking-for-update", () => {
      if (state.status !== "checking") update({ ...reset, status: "checking" });
    });
    native.on("update-available", ({ version }) => update({
      status: "available", availableVersion: version,
      releaseUrl: "https://github.com/JingyangYi/steal-fire-desktop/releases/tag/v" + version,
    }));
    native.on("update-not-available", () => {
      update({ ...reset, status: "not-available" });
      if (interactive) void showMessage({ type: "info", message: "当前已是最新版本" });
    });
    native.on("download-progress", progress => update({
      status: "downloading", progressPercent: Math.round(progress.percent || 0),
    }));
    native.on("update-downloaded", ({ version }) => {
      update({ status: "downloaded", availableVersion: version, progressPercent: 100 });
      void promptRestart(version).catch(error => fail(error, true));
    });
    native.on("error", error => fail(error));
  }

  async function checkForUpdates({ interactive: manual = false } = {}) {
    if (mode === "disabled") {
      if (manual) await showMessage({
        type: "info",
        message: app.isPackaged ? "当前平台未启用自动更新" : "当前为开发运行模式，未启用自动更新",
      });
      return getState();
    }
    if (busy || ["checking", "downloading", "downloaded"].includes(state.status)) return getState();
    busy = true;
    interactive = manual;
    try {
      update({ ...reset, status: "checking" });
      if (mac) {
        await mac.checkForUpdates({ interactive });
      } else {
        const result = await native.checkForUpdates();
        await result?.downloadPromise;
      }
    } catch (error) {
      fail(error);
    } finally {
      busy = false;
    }
    return getState();
  }

  function stopAutoCheck() {
    clearTimeout(firstCheck);
    clearInterval(interval);
  }

  function startAutoCheck() {
    stopAutoCheck();
    if (mode === "disabled") return;
    const tick = () => {
      if (getConfig?.()?.autoCheckUpdates !== false) void checkForUpdates();
    };
    firstCheck = setTimeout(() => {
      interval = setInterval(tick, 4 * 60 * 60 * 1000);
      tick();
    }, 10_000);
  }

  return { startAutoCheck, stopAutoCheck, checkForUpdates, installUpdate, getState };
}
