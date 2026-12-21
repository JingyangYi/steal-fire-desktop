import { Menu, shell } from "electron";

export function updateMenuItem({ updaterState, checkUpdates, installUpdate }) {
  const { status, availableVersion, progressPercent } = updaterState;
  if (status === "downloaded") {
    return {
      label: "重启并安装更新" + (availableVersion ? " v" + availableVersion : ""),
      click: installUpdate,
    };
  }
  if (status === "checking") return { label: "正在检查更新…", enabled: false };
  if (status === "downloading") {
    return { label: "正在下载更新 " + Math.round(progressPercent) + "%", enabled: false };
  }
  return { label: "检查更新…", click: checkUpdates };
}

export function rebuildMenu(actions) {
  const { openSettingsWindow, clearWebCacheAndReload, quit, getConfig } = actions;
  const mac = process.platform === "darwin";
  const menu = Menu.buildFromTemplate([
    {
      label: mac ? "Steal Fire" : "文件",
      submenu: [
        { role: "about", label: "关于 Steal Fire" },
        { label: "设置…", accelerator: "CmdOrCtrl+,", click: openSettingsWindow },
        updateMenuItem(actions),
        { type: "separator" },
        { label: "退出 Steal Fire", accelerator: "CmdOrCtrl+Q", click: quit },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo" }, { role: "redo" }, { type: "separator" },
        { role: "cut" }, { role: "copy" }, { role: "paste" },
        ...(mac ? [{ role: "pasteAndMatchStyle" }] : []),
        { role: "selectAll" },
      ],
    },
    {
      label: "视图",
      submenu: [
        { role: "reload", label: "重新加载", accelerator: "CmdOrCtrl+R" },
        {
          label: "清除网页缓存并强刷", accelerator: "CmdOrCtrl+Shift+R",
          click: () => clearWebCacheAndReload().catch(console.error),
        },
        { type: "separator" },
        { role: "resetZoom", accelerator: "CmdOrCtrl+0" },
        { role: "zoomIn", accelerator: "CmdOrCtrl+=" },
        { role: "zoomOut", accelerator: "CmdOrCtrl+-" },
        { role: "togglefullscreen", label: "切换全屏" },
        { role: "toggleDevTools", label: "切换开发者工具" },
      ],
    },
    { label: "窗口", submenu: [{ role: "minimize" }, { role: "zoom" }, { role: "close" }] },
    {
      label: "帮助",
      submenu: [
        { label: "在浏览器中打开 Steal Fire", click: () => shell.openExternal(getConfig().serverUrl).catch(console.error) },
        updateMenuItem(actions),
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
}
