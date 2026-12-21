import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { normalizeServerUrl } from "./url-policy.mjs";

export const DEFAULT_CONFIG = Object.freeze({
  serverUrl: "https://stealfire.fdmxllex.cn",
  windowBounds: Object.freeze({ width: 1360, height: 880, x: null, y: null, isMaximized: false }),
  closeToTray: process.platform === "win32",
  autoCheckUpdates: true,
  openAtLogin: false,
});

const flag = (value, fallback) => typeof value === "boolean" ? value : fallback;
const integer = (value, fallback) =>
  Number.isInteger(value) && Math.abs(value) <= 2147483647 ? value : fallback;

function validate(config) {
  const defaults = DEFAULT_CONFIG;
  const bounds = config?.windowBounds ?? {};
  return {
    serverUrl: normalizeServerUrl(config?.serverUrl ?? defaults.serverUrl),
    windowBounds: {
      width: Math.max(800, integer(bounds.width, defaults.windowBounds.width)),
      height: Math.max(600, integer(bounds.height, defaults.windowBounds.height)),
      x: integer(bounds.x, null),
      y: integer(bounds.y, null),
      isMaximized: flag(bounds.isMaximized, false),
    },
    closeToTray: flag(config?.closeToTray, defaults.closeToTray),
    autoCheckUpdates: flag(config?.autoCheckUpdates, defaults.autoCheckUpdates),
    openAtLogin: flag(config?.openAtLogin, defaults.openAtLogin),
  };
}

export function loadConfig(filePath) {
  let config;
  try {
    config = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return validate({});
  }
  try {
    return validate(config);
  } catch {
    return validate({ ...config, serverUrl: DEFAULT_CONFIG.serverUrl });
  }
}

export function saveConfig(filePath, nextConfig) {
  const config = validate(nextConfig);
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = filePath + "." + process.pid + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    renameSync(temp, filePath);
  } finally {
    rmSync(temp, { force: true });
  }
  return config;
}
