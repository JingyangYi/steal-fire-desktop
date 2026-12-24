import { fileURLToPath } from "node:url";
import { nativeImage } from "electron";

// kind: "overlay" for the number on the taskbar button, "tray" for the whole tray icon with a dot on it. The files come from scripts/generate-badges.py.
export function badgeImage(kind, count) {
  const name = kind === "tray" ? "done" : count > 9 ? "9plus" : String(count);
  const image = nativeImage.createFromPath(fileURLToPath(new URL(`../build/badges/${kind}-${name}.png`, import.meta.url)));
  if (image.isEmpty()) throw new Error(`无法读取图标 ${kind}-${name}.png`);
  return image;
}

export const badgeText = count => count ? `${count} 个对话已完成或在等你` : "";
