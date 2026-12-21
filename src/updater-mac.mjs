import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

export const DEFAULT_MAC_FEED_URL =
  "https://github.com/JingyangYi/steal-fire-desktop/releases/latest/download/latest-mac.yml";

function semver(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i.exec(value);
  const pre = match?.[4]?.split(".");
  if (!match || [...match.slice(1, 4), ...(pre ?? [])].some(part => /^0\d+$/.test(part))) {
    throw new Error("无效的版本号：" + value);
  }
  return { core: match.slice(1, 4).map(BigInt), pre };
}

export function compareSemver(a, b) {
  const left = semver(a), right = semver(b);
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  }
  if (!left.pre || !right.pre) return Number(!left.pre) - Number(!right.pre);
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i], y = right.pre[i];
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx !== ny) return nx ? -1 : 1;
    if (nx) return BigInt(x) < BigInt(y) ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(left.pre.length - right.pre.length);
}

function scalar(value) {
  if (value.startsWith('"')) return JSON.parse(value);
  if (value.startsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  return value;
}

// Only read electron-builder's top-level scalars and the files sequence.
// In particular, legacy top-level path/sha512 must not overwrite the last file.
export function parseLatestMacYml(yamlText) {
  const manifest = { version: null, releaseDate: null, files: [] };
  let inFiles = false;
  const lines = yamlText.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (/^[^\s-]/.test(line)) {
      inFiles = line === "files:";
      const field = /^(version|releaseDate):\s*(.+)$/.exec(line);
      if (field) manifest[field[1]] = scalar(field[2]);
    } else if (inFiles) {
      const entry = /^\s*(-\s+)?(url|sha512|size):\s*(.+)$/.exec(line);
      if (!entry) continue;
      const [, start, key, raw] = entry;
      if (start) manifest.files.push({});
      const file = manifest.files.at(-1);
      if (!file) throw new Error("无效的更新清单 files");
      const value = raw === ">-" || raw === "|-" ? lines[++i].trim() : scalar(raw);
      file[key] = key === "size" ? Number(value) : value;
    }
  }
  if (!manifest.version || !manifest.files.length) throw new Error("更新清单缺少版本或安装包");
  return manifest;
}

export function selectMacAsset(manifest, arch = process.arch) {
  if (!["arm64", "x64"].includes(arch)) return null;
  for (const ext of [".zip", ".dmg"]) {
    const files = manifest.files.filter(file => file.url?.toLowerCase().endsWith(ext));
    const exact = files.find(file => file.url.toLowerCase().includes(arch));
    if (exact) return exact;
    const fallback = files.find(file => arch === "arm64"
      ? /universal/i.test(file.url) : !/arm64/i.test(file.url));
    if (fallback) return fallback;
  }
  return null;
}

export async function verifyFileSha512(filePath, expectedBase64) {
  if (!/^[A-Za-z0-9+/]{86}==$/.test(expectedBase64)) return false;
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(filePath)) hash.update(chunk);
  return timingSafeEqual(Buffer.from(hash.digest("base64")), Buffer.from(expectedBase64));
}

export function appBundlePath(app) {
  const executable = app.getPath("exe");
  if (!executable || !path.isAbsolute(executable)) return null;
  const bundle = path.resolve(executable, "../../..");
  return bundle.endsWith(".app") && path.dirname(executable) === path.join(bundle, "Contents", "MacOS")
    ? bundle : null;
}

async function request(url, timeout) {
  const response = await fetch(url, {
    headers: { "User-Agent": "steal-fire-desktop-updater" },
    redirect: "follow",
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error("下载更新失败：HTTP " + response.status);
  return response;
}

// Keep the staging directory on the same volume as the installed bundle.
// Paths are passed via the environment, never interpolated into shell source.
const INSTALL_SCRIPT = `#!/bin/sh
set -eu
trap 'rm -f "$0"; rmdir "$(dirname "$0")" 2>/dev/null || true' EXIT
remaining=30
while kill -0 "$OLD_PID" 2>/dev/null; do
  [ "$remaining" -gt 0 ] || exit 1
  sleep 1
  remaining=$((remaining - 1))
done

stage=$(mktemp -d "$(dirname "$APP_PATH")/.steal-fire.XXXXXX")
mkdir "$stage/new"
if ! ditto -xk "$ZIP_PATH" "$stage/new"; then
  rm -rf "$stage"
  exit 1
fi
set -- "$stage/new/"*.app
if [ "$#" -ne 1 ] || [ ! -d "$1/Contents/MacOS" ] || [ -L "$1" ]; then
  rm -rf "$stage"
  exit 1
fi
mv "$APP_PATH" "$stage/previous.app"
if mv "$1" "$APP_PATH" && xattr -cr "$APP_PATH" && open -n "$APP_PATH"; then
  rm -rf "$stage"
  rm -f "$ZIP_PATH"
else
  if [ -e "$APP_PATH" ]; then mv "$APP_PATH" "$stage/failed.app"; fi
  mv "$stage/previous.app" "$APP_PATH"
  open -n "$APP_PATH"
  rm -rf "$stage"
  exit 1
fi
`;

async function startInstaller(file, bundle, launch) {
  const dir = await mkdtemp(path.join(path.dirname(file), "install-"));
  const script = path.join(dir, "replace.sh");
  try {
    await writeFile(script, INSTALL_SCRIPT, { mode: 0o700 });
    const child = launch("/bin/sh", [script], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, ZIP_PATH: file, APP_PATH: bundle, OLD_PID: String(process.pid) },
    });
    await once(child, "spawn");
    child.unref();
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function download(url, asset, file, onStateChange) {
  const response = await request(url, 15 * 60_000);
  const size = asset.size || Number(response.headers.get("content-length"));
  let received = 0, progressPercent = 0;
  onStateChange({ status: "downloading", progressPercent });
  const staging = await mkdtemp(path.join(path.dirname(file), "download-"));
  const partial = path.join(staging, "partial");
  try {
    await pipeline(response.body, async function* (source) {
      for await (const chunk of source) {
        received += chunk.length;
        const percent = size > 0 ? Math.min(99, Math.round(received / size * 100)) : 0;
        if (percent !== progressPercent) {
          progressPercent = percent;
          onStateChange({ status: "downloading", progressPercent });
        }
        yield chunk;
      }
    }, createWriteStream(partial, { flags: "wx", mode: 0o600 }));
    if (!await verifyFileSha512(partial, asset.sha512)) throw new Error("安装包 SHA512 校验失败");
    await rename(partial, file);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function createMacUnsignedUpdater({
  app, shell, dialog, setQuitting, onStateChange,
  showMessage = options => dialog.showMessageBox(options),
  feedUrl = DEFAULT_MAC_FEED_URL, _arch = process.arch, _spawn = spawn,
}) {
  let downloaded = null;
  let prompting = false;

  async function checkForUpdates({ interactive = false } = {}) {
    const response = await request(feedUrl, 30_000);
    const manifest = parseLatestMacYml(await response.text());
    if (compareSemver(manifest.version, app.getVersion()) <= 0) {
      onStateChange({ status: "not-available" });
      if (interactive) await showMessage({ type: "info", message: "当前已是最新版本" });
      return;
    }
    const version = manifest.version.replace(/^v/i, "");
    const asset = selectMacAsset(manifest, _arch);
    if (!asset?.sha512) throw new Error("未找到适合当前架构且含 SHA512 的安装包");
    const name = decodeURIComponent(asset.url);
    if (/[/\\\x00-\x1f]/.test(name)) throw new Error("安装包文件名无效");

    // Pin the asset to the manifest's tag even if a new latest release appears.
    const releaseUrl = "https://github.com/JingyangYi/steal-fire-desktop/releases/tag/v" + version;
    const base = feedUrl === DEFAULT_MAC_FEED_URL ? releaseUrl.replace("/tag/", "/download/") + "/" : feedUrl;
    const url = new URL(encodeURIComponent(name), base);
    const dir = path.join(app.getPath("temp"), "steal-fire-update");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, name);
    onStateChange({ status: "available", availableVersion: version, releaseUrl });
    await download(url, asset, file, onStateChange);
    downloaded = { file, version, sha512: asset.sha512 };
    onStateChange({ status: "downloaded", progressPercent: 100 });
    await installUpdate();
  }

  async function installUpdate() {
    if (!downloaded || prompting) return;
    prompting = true;
    try {
      const { file, version, sha512 } = downloaded;
      const bundle = /\.zip$/i.test(file) && appBundlePath(app);
      const canReplace = bundle && await access(path.dirname(bundle), constants.W_OK).then(() => true, () => false);
      const buttons = ["打开安装包手动替换", "稍后再说"];
      if (canReplace) buttons.unshift("一键更新并重启");
      const { response } = await showMessage({
        type: "info",
        message: `发现并已下载新版本 v${version}（已完成 SHA512 校验）`,
        buttons, defaultId: 0, cancelId: buttons.length - 1,
      });
      if (response === buttons.length - 1 || response < 0) return;

      // A retained download may have changed since the first prompt.
      if (!await verifyFileSha512(file, sha512)) {
        downloaded = null;
        await rm(file, { force: true });
        throw new Error("安装包 SHA512 校验失败");
      }
      if (canReplace && response === 0) {
        await startInstaller(file, bundle, _spawn);
        setQuitting?.();
        app.quit();
      } else {
        const error = await shell.openPath(file);
        if (error) throw new Error(error);
      }
    } finally {
      prompting = false;
    }
  }

  return { checkForUpdates, installUpdate };
}
