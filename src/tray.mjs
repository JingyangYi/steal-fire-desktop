import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Menu, Tray, nativeImage } from "electron";
import { badgeImage, badgeText } from "./badge.mjs";
import { updateMenuItem } from "./menu.mjs";

export function createTray(actions) {
  const mac = process.platform === "darwin";
  const names = mac ? ["trayTemplate.png"] : ["tray.ico", "icon.png"];
  const iconPath = names.map(name => fileURLToPath(new URL("../build/" + name, import.meta.url)))
    .find(path => existsSync(path));
  let tray;
  try {
    if (!iconPath) throw new Error("未找到托盘图标");
    const image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) throw new Error("无法读取托盘图标");
    if (mac) image.setTemplateImage(true);
    tray = new Tray(image);
    tray.setToolTip("StealFire");
    if (process.platform === "win32") {
      // Windows may emit a click followed by a double-click for one gesture.
      let lastToggle = 0;
      const toggle = () => {
        if (Date.now() - lastToggle < 500) return;
        lastToggle = Date.now();
        const win = actions.getMainWindow();
        if (win?.isVisible() && !win.isMinimized()) win.hide();
        else actions.showMainWindow();
      };
      tray.on("click", toggle);
      tray.on("double-click", toggle);
    }
    function updateMenu() {
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: "显示 StealFire 主窗口", click: actions.showMainWindow },
        { label: "设置…", click: actions.openSettingsWindow },
        updateMenuItem(actions),
        { type: "separator" },
        { label: "退出 StealFire", click: actions.quit },
      ]));
    }
    updateMenu();
    return {
      updateMenu,
      setCount(count) {
        if (!mac) tray.setImage(count ? badgeImage("tray", count) : image); // on the Mac the Dock shows the number
        tray.setToolTip(count ? "StealFire：" + badgeText(count) : "StealFire");
      },
      destroy: () => tray.destroy(),
    };
  } catch (error) {
    tray?.destroy();
    console.warn("跳过创建系统托盘：", error.message);
    return { updateMenu() {}, setCount() {}, destroy() {} };
  }
}
