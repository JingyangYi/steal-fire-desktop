import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  BrowserWindow, Menu, Notification, clipboard, nativeTheme, screen, session, shell,
} from "electron";
import { badgeImage, badgeText } from "./badge.mjs";
import { classifyNavigation, decideWindowOpen, isOfflinePage } from "./url-policy.mjs";

const asset = (path) => fileURLToPath(new URL(path, import.meta.url));
const iconPath = asset("../build/icon.png");
const partition = "persist:steal-fire";
const security = {
  contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false,
};

// The title bar and the pages of the app itself are light or dark like the skin of the page.
function isLight(color) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 140;
}
const followColor = color => { nativeTheme.themeSource = isLight(color) ? "light" : "dark"; };

function webWindowOptions(color) {
  return {
    title: "StealFire",
    backgroundColor: color,
    ...(existsSync(iconPath) && { icon: iconPath }),
    webPreferences: { ...security, partition },
  };
}

function previewOptions(color) {
  return { ...webWindowOptions(color), width: 1120, height: 780, autoHideMenuBar: true };
}

const downloadSessions = new WeakSet();
function handleDownloads(ses) {
  if (downloadSessions.has(ses)) return;
  downloadSessions.add(ses);
  ses.on("will-download", (_event, item) => {
    // Leave the native save dialog in charge of naming and overwrite prompts.
    item.once("done", (_event, state) => {
      if (state !== "completed" || !Notification.isSupported()) return;
      const path = item.getSavePath();
      const notice = new Notification({ title: "StealFire", body: "下载完成：" + item.getFilename() });
      notice.once("click", () => shell.showItemInFolder(path));
      notice.show();
    });
  });
}

function showAndFocus(win) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function restoredBounds({ width, height, x, y }) {
  // Keep enough of the title bar on screen for the user to drag the window.
  const visible = x !== null && y !== null && screen.getAllDisplays().some(({ workArea: area }) =>
    y >= area.y && y + 32 <= area.y + area.height &&
    Math.min(x + width, area.x + area.width) - Math.max(x, area.x) >= 100);
  return visible ? { width, height, x, y } : { width, height };
}

function rememberBounds(win, saveBounds) {
  let timer;
  function persist() {
    clearTimeout(timer);
    if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
    const isMaximized = win.isMaximized();
    saveBounds(isMaximized ? { isMaximized } : { ...win.getBounds(), isMaximized });
  }
  for (const name of ["move", "resize", "maximize", "unmaximize"]) {
    win.on(name, () => {
      clearTimeout(timer);
      timer = setTimeout(persist, 500);
    });
  }
  win.on("close", persist);
  win.on("closed", () => clearTimeout(timer));
}

function openExternal(url) {
  shell.openExternal(url).catch(console.error);
}

function contextMenu(win, params, serverUrl, preview) {
  const { isEditable, selectionText, linkURL, mediaType, srcURL, x, y } = params;
  const wc = win.webContents;
  const items = [];
  if (isEditable) {
    items.push(...["undo", "redo", "cut", "copy", "paste", "selectAll"].map(role => ({ role })));
  } else if (selectionText) {
    items.push({ role: "copy" });
  }
  if (linkURL) {
    const action = decideWindowOpen(linkURL, serverUrl);
    if (action === "external") {
      items.push({ label: "在默认浏览器中打开", click: () => openExternal(linkURL) });
    } else if (action === "child-window") {
      items.push({ label: "在新窗口中打开", click: () => preview(linkURL) });
    }
    items.push({ label: "复制链接地址", click: () => clipboard.writeText(linkURL) });
  }
  if (mediaType === "image" && srcURL) {
    items.push(
      { label: "复制图片", click: () => wc.copyImageAt(x, y) },
      { label: "图片另存为…", click: () => wc.downloadURL(srcURL) },
    );
  }
  if (items.length) items.push({ type: "separator" });
  items.push({ label: "检查元素", click: () => wc.inspectElement(x, y) });
  Menu.buildFromTemplate(items).popup({ window: win });
}

function reportLoadError(error) {
  // did-fail-load handles network errors; cancellations include normal downloads.
  if (error.code !== "ERR_ABORTED") console.warn("页面加载失败：", error.message);
}

export function createWindowManager({ getConfig, saveBounds, saveColor, isQuitting, getConnection = () => null }) {
  const ses = session.fromPartition(partition);
  handleDownloads(ses);
  followColor(getConfig().pageColor);
  let mainWindow = null;
  let settingsWindow = null;
  const previews = new Set();
  let count = 0;
  let pageOpened = () => {};

  // Windows has one place for a sign on a taskbar button, its lower right corner. A window that was hidden comes back without the sign.
  function paintCount() {
    if (process.platform !== "win32" || !mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setOverlayIcon(count ? badgeImage("overlay", count) : null, badgeText(count));
  }

  function attachPreview(child) {
    previews.add(child);
    child.once("closed", () => previews.delete(child));
    bindWebContents(child);
  }

  function openPreview(url) {
    if (decideWindowOpen(url, getConfig().serverUrl) !== "child-window") return;
    const child = new BrowserWindow(previewOptions(getConfig().pageColor));
    attachPreview(child);
    child.loadURL(url).catch(reportLoadError);
  }

  function bindWebContents(win) {
    const wc = win.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      const action = decideWindowOpen(url, getConfig().serverUrl);
      if (action === "child-window") {
        return { action: "allow", overrideBrowserWindowOptions: previewOptions(getConfig().pageColor) };
      }
      if (action === "external") openExternal(url);
      return { action: "deny" };
    });
    wc.on("did-create-window", attachPreview);
    function guardNavigation(event, legacyUrl) {
      if (event.isMainFrame === false) return;
      const url = event.url ?? legacyUrl;
      if (win === mainWindow && isOfflinePage(url)) return;
      const action = classifyNavigation(url, getConfig().serverUrl);
      if (action === "same-origin") return;
      event.preventDefault();
      if (action === "external") openExternal(url);
      if (url === "app-action://settings" && win === mainWindow && isOfflinePage(wc.getURL())) {
        openSettingsWindow();
      }
    }
    wc.on("will-navigate", guardNavigation);
    wc.on("will-redirect", guardNavigation);
    wc.on("context-menu", (_event, params) => contextMenu(win, params, getConfig().serverUrl, openPreview));
  }

  // In SSH mode the page can load only once the connection stands. Until then the local page shows what ssh reports.
  function loadMain(win = mainWindow) {
    const ssh = getConnection();
    if (ssh && ssh.status !== "ready") return showOffline(win, { mode: "ssh", desc: ssh.error });
    return win.loadURL(getConfig().serverUrl).catch(reportLoadError);
  }

  async function showOffline(win, { mode = "", code = "", desc = "" }) {
    const { sshHost, serverUrl } = getConfig();
    const query = mode === "ssh" ? { mode, desc, target: sshHost } : { code, desc, target: serverUrl };
    await win.loadFile(asset("../renderer/offline.html"), { query }).catch(reportLoadError);
    // SSH can connect while this page is still loading. connectionChanged() does not see the page yet at that moment, so nothing else would open the site.
    if (mode === "ssh" && win === mainWindow && isOfflinePage(win.webContents.getURL()) && getConnection()?.status === "ready") await loadMain(win);
  }

  let shownError = null;
  function connectionChanged() {
    const ssh = getConnection();
    if (!mainWindow || !ssh || !isOfflinePage(mainWindow.webContents.getURL())) return; // an open page connects again by itself
    if (ssh.status === "ready") shownError = null;
    else if (ssh.error === shownError) return;
    else shownError = ssh.error;
    loadMain();
  }

  function createMainWindow() {
    const { windowBounds } = getConfig();
    const win = new BrowserWindow({
      ...webWindowOptions(getConfig().pageColor), ...restoredBounds(windowBounds), minWidth: 800, minHeight: 600,
    });
    mainWindow = win;
    bindWebContents(win);
    rememberBounds(win, saveBounds);
    win.on("show", paintCount);
    win.webContents.on("did-navigate", () => pageOpened());
    if (windowBounds.isMaximized) win.maximize();
    win.on("close", (event) => {
      if (isQuitting()) return;
      if (process.platform === "darwin" || (process.platform === "win32" && getConfig().closeToTray)) {
        event.preventDefault();
        win.hide();
      }
    });
    win.once("closed", () => { mainWindow = null; });
    win.webContents.on("did-fail-load", (_event, code, desc, url, isMainFrame) => {
      if (!isMainFrame || code === -3 || isOfflinePage(url) || win.isDestroyed()) return;
      showOffline(win, { code: String(code), desc });
    });
    win.webContents.on("did-change-theme-color", (_event, color) => {
      // Pages without a colour of their own, such as the local ones, leave everything as it is.
      if (!/^#[0-9a-f]{6}$/i.test(color ?? "") || win.isDestroyed()) return;
      win.setBackgroundColor(color);
      followColor(color);
      if (color !== getConfig().pageColor) saveColor(color);
    });
    loadMain(win);
    return win;
  }

  function showMainWindow() {
    showAndFocus(mainWindow ?? createMainWindow());
  }

  function reloadMain() {
    if (!mainWindow) return showMainWindow();
    return loadMain();
  }

  // Logins, drafts and saved conversations stay.
  async function clearPageCopy() {
    await ses.clearCache();
    await ses.clearStorageData({ storages: ["serviceworkers", "cachestorage"] });
  }

  async function clearWebCacheAndReload() {
    await clearPageCopy();
    await reloadMain();
  }

  function openSettingsWindow() {
    if (settingsWindow) return showAndFocus(settingsWindow);
    if (!mainWindow || !mainWindow.isVisible() || mainWindow.isMinimized()) showMainWindow();
    const win = new BrowserWindow({
      title: "StealFire 设置", width: 520, height: 640, resizable: false,
      parent: mainWindow, modal: false, backgroundColor: isLight(getConfig().pageColor) ? "#FAF9F5" : "#191817", autoHideMenuBar: true,
      webPreferences: { ...security, preload: asset("./preload.cjs") },
    });
    settingsWindow = win;
    win.once("closed", () => { settingsWindow = null; });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", event => event.preventDefault());
    win.loadFile(asset("../renderer/settings.html")).catch(reportLoadError);
  }

  return {
    fetchPage: (url, options) => ses.fetch(url, options), // with the login of the page
    onPageOpened(fn) { pageOpened = fn; },
    setCount(n) {
      count = n;
      paintCount();
    },
    getMainWindow: () => mainWindow,
    showMainWindow, reloadMain, connectionChanged, clearPageCopy, clearWebCacheAndReload, openSettingsWindow,
    notifyUpdaterChange() {
      settingsWindow?.webContents.send("desktop:updater-changed");
    },
  };
}
