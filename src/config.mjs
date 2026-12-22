import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { normalizeServerUrl } from "./url-policy.mjs";
import { normalizeSshHost } from "./tunnel.mjs";

// connection: "ssh" goes straight to the server; "address" opens serverUrl.
export const DEFAULT_CONFIG = Object.freeze({
  connection: "ssh",
  sshHost: "xtech-server",
  serverUrl: "https://stealfire.fdmxllex.cn",
  windowBounds: Object.freeze({ width: 1360, height: 880, x: null, y: null, isMaximized: false }),
  closeToTray: process.platform === "win32",
  autoCheckUpdates: true,
  openAtLogin: false,
  pageVersion: "",
  pageColor: "#191817",
});

const flag = (value, fallback) => typeof value === "boolean" ? value : fallback;
const integer = (value, fallback) =>
  Number.isInteger(value) && Math.abs(value) <= 2147483647 ? value : fallback;

function validate(config) {
  const defaults = DEFAULT_CONFIG;
  const bounds = config?.windowBounds ?? {};
  const serverUrl = normalizeServerUrl(config?.serverUrl ?? defaults.serverUrl);
  // Settings of an older version have no connection: an address that the user typed in stays in use.
  const connection = ["ssh", "address"].includes(config?.connection) ? config.connection
    : serverUrl === defaults.serverUrl ? defaults.connection : "address";
  return {
    connection,
    sshHost: normalizeSshHost(config?.sshHost ?? defaults.sshHost),
    serverUrl,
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
    pageVersion: typeof config?.pageVersion === "string" ? config.pageVersion : "", // the app version that last fetched the page anew
    pageColor: /^#[0-9a-f]{6}$/i.test(config?.pageColor) ? config.pageColor : defaults.pageColor, // the skin of the page: the window opens in this colour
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
    // Only the part that cannot be used goes back to its default.
    const usable = (key, check) => { try { return check(config?.[key]); } catch { return DEFAULT_CONFIG[key]; } };
    return validate({ ...config, serverUrl: usable("serverUrl", normalizeServerUrl), sshHost: usable("sshHost", normalizeSshHost) });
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
