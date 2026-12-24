import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { load } from "js-yaml";
import { compareSemver, parseLatestMacYml, selectMacAsset, verifyFileSha512 } from "../src/updater-mac.mjs";
import { createUpdater } from "../src/updater.mjs";

const digest = bytes => createHash("sha512").update(bytes).digest("base64");
async function temp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "Steal Fire's test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("SemVer orders numeric components, prereleases and optional prefixes", () => {
  for (const [a, b] of [
    ["0.1.0", "0.1.1"], ["0.1.2", "0.1.10"], ["0.1.0-beta.1", "0.1.0-beta.2"],
    ["0.1.0-beta.2", "0.1.0"], ["1.0.0-beta.2", "1.0.0-beta.10"],
    ["1.0.0-1", "1.0.0-alpha"], ["1.0.0-alpha", "1.0.0-alpha.1"],
  ]) {
    assert.equal(compareSemver(a, b), -1);
    assert.equal(compareSemver(b, a), 1);
  }
  assert.equal(compareSemver("v0.2.0", "0.2.0"), 0);
  assert.equal(compareSemver("1.0.0+build", "1.0.0"), 0);
  assert.throws(() => compareSemver("invalid", "1.0.0"));
  assert.throws(() => compareSemver("1.0.0-beta.01", "1.0.0-beta.1"));
});

test("builder manifest: quotes, sizes, multiple assets and legacy fields", () => {
  const manifest = parseLatestMacYml(`version: '0.2.0'
files:
  - url: "Steal-Fire-arm64.zip"
    sha512: 'abcd=='
    size: 123
  - url: Steal-Fire-x64.zip
    sha512: >-
      efgh==
    size: "456"
path: Steal-Fire-arm64.zip
sha512: abcd==
releaseDate: '2026-10-15T12:00:00.000Z'
`);
  assert.deepEqual(manifest, {
    version: "0.2.0", releaseDate: "2026-10-15T12:00:00.000Z",
    files: [
      { url: "Steal-Fire-arm64.zip", sha512: "abcd==", size: 123 },
      { url: "Steal-Fire-x64.zip", sha512: "efgh==", size: 456 },
    ],
  });
  assert.throws(() => parseLatestMacYml("version: 0.1.2"));
});

test("chooses the matching ZIP before DMG without crossing CPU architectures", () => {
  const files = ["arm64.dmg", "x64.dmg", "app.zip", "x64.zip", "arm64.zip"].map(url => ({ url }));
  for (const arch of ["x64", "arm64"]) {
    assert.equal(selectMacAsset({ files }, arch).url, arch + ".zip");
    assert.equal(selectMacAsset({ files: files.slice(0, 2) }, arch).url, arch + ".dmg");
  }
  assert.equal(selectMacAsset({ files: [files[2]] }, "x64").url, "app.zip");
  assert.equal(selectMacAsset({ files: [files[3]] }, "arm64"), null);
  assert.equal(selectMacAsset({ files: [files[4]] }, "x64"), null);
});

test("streamed SHA512 rejects modified files and malformed digests", async t => {
  const file = path.join(await temp(t), "asset");
  const data = Buffer.alloc(200_000, 5);
  await writeFile(file, data);
  assert.equal(await verifyFileSha512(file, digest(data)), true);
  assert.equal(await verifyFileSha512(file, "bad"), false);
  await writeFile(file, "tampered");
  assert.equal(await verifyFileSha512(file, digest(data)), false);
});

function fixture(overrides = {}) {
  const events = [], dialogs = [], states = [];
  const native = new EventEmitter();
  native.quitAndInstall = (...args) => events.push("quitAndInstall " + args);
  native.checkForUpdates = async () => {
    events.push("check");
    native.emit("update-not-available");
  };
  const updater = createUpdater({
    app: { isPackaged: true, getVersion: () => "0.1.0" },
    dialog: { showMessageBox: async settings => {
      dialogs.push(settings);
      return { response: settings.cancelId ?? 0 };
    } },
    setQuitting: () => events.push("setQuitting"),
    onStateChange: state => states.push(state),
    _autoUpdater: native, _platform: "win32", ...overrides,
  });
  return { updater, native, events, dialogs, states };
}

test("development and unsupported platforms never check or initialize native updates", async () => {
  for (const options of [
    { app: { isPackaged: false, getVersion: () => "0.1.0" } },
    { _platform: "linux" },
  ]) {
    const { updater, dialogs, events, native } = fixture(options);
    assert.equal((await updater.checkForUpdates()).mode, "disabled");
    assert.equal(dialogs.length, 0);
    await updater.checkForUpdates({ interactive: true });
    assert.match(dialogs[0].message, /未启用自动更新/);
    assert.deepEqual(events, []);
    assert.equal(native.listenerCount("error"), 0);
  }
});

test("native checks and downloads cannot re-enter; snapshots and deferred installation", async () => {
  const { updater, native, states, dialogs, events } = fixture();
  assert.equal(native.autoDownload, true);
  assert.equal(native.autoInstallOnAppQuit, true);
  assert.equal(native.allowPrerelease, false);
  const check = Promise.withResolvers(), download = Promise.withResolvers();
  native.checkForUpdates = () => {
    events.push("check");
    native.emit("checking-for-update");
    return check.promise;
  };
  const first = updater.checkForUpdates();
  const snapshot = await updater.checkForUpdates({ interactive: true });
  assert.equal(snapshot.status, "checking");
  snapshot.status = "idle";
  assert.equal(updater.getState().status, "checking");
  const info = { version: "0.2.0" };
  native.emit("update-available", info);
  check.resolve({ downloadPromise: download.promise });
  native.emit("download-progress", { percent: 52.7 });
  assert.equal((await updater.checkForUpdates()).progressPercent, 53);
  await updater.installUpdate();
  assert.deepEqual(events, ["check"]);
  native.emit("update-downloaded", info);
  download.resolve();
  assert.equal((await first).progressPercent, 100);
  assert.equal(dialogs.length, 1);
  assert.deepEqual(states.map(s => s.status), ["checking", "available", "downloading", "downloaded"]);
  await updater.installUpdate();
  assert.deepEqual(events, ["check", "setQuitting", "quitAndInstall true,true"]);
});

test("signed macOS beta uses native updater; silent and interactive feedback differ", async t => {
  const { updater, native, dialogs } = fixture({
    app: { isPackaged: true, getVersion: () => "0.1.0-beta.1" },
    _platform: "darwin", _isSignedMac: () => true,
  });
  assert.equal(updater.getState().mode, "electron-updater");
  assert.equal(native.allowPrerelease, true);
  assert.equal((await updater.checkForUpdates()).status, "not-available");
  assert.equal(dialogs.length, 0);
  await updater.checkForUpdates({ interactive: true });
  assert.equal(dialogs[0].message, "当前已是最新版本");
  t.mock.method(console, "error", () => {});
  native.checkForUpdates = async () => {
    const error = new Error("offline");
    native.emit("error", error);
    throw error;
  };
  assert.equal((await updater.checkForUpdates()).error, "offline");
  assert.equal(dialogs.length, 1);
  assert.equal((await updater.checkForUpdates({ interactive: true })).status, "error");
  assert.equal(dialogs.length, 2);
});

test("10-second first check and 4-hour schedule honor live config and cancellation", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const config = { autoCheckUpdates: true };
  const { updater, events } = fixture({ getConfig: () => config });
  const tick = ms => t.mock.timers.tick(ms);
  updater.startAutoCheck();
  updater.stopAutoCheck();
  tick(10_000);
  updater.startAutoCheck();
  updater.startAutoCheck();
  tick(9999);
  assert.equal(events.length, 0);
  tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 1);
  config.autoCheckUpdates = false;
  tick(14_400_000);
  assert.equal(events.length, 1);
  config.autoCheckUpdates = true;
  tick(14_400_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 2);
  updater.stopAutoCheck();
  tick(14_400_000);
  assert.equal(events.length, 2);
});

async function unsigned(t, { filename = "Steal Fire-arm64.zip", corrupt = false, response = 0, bundled = true } = {}) {
  const dir = await temp(t);
  const bundle = path.join(dir, "Steal Fire's $(false).app");
  await mkdir(path.join(bundle, "Contents", "MacOS"), { recursive: true });
  const data = Buffer.alloc(128 * 1024, 0x41);
  const requests = [], calls = [], prompts = [];
  const server = createServer((req, res) => {
    requests.push([req.url, req.headers["user-agent"]]);
    if (req.url === "/latest-mac.yml") {
      res.writeHead(302, { Location: "/redirected" }).end();
    } else if (req.url === "/redirected") {
      res.end(`version: 0.2.0
files:
  - url: '${filename}'
    sha512: ${digest(corrupt ? "other" : data)}
    size: ${data.length}
`);
    } else if (decodeURIComponent(req.url) === "/" + filename) {
      res.end(data);
    } else {
      res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const options = {
    _platform: "darwin", _isSignedMac: false, _arch: "arm64",
    feedUrl: "http://127.0.0.1:" + server.address().port + "/latest-mac.yml",
    app: {
      isPackaged: true, getVersion: () => "0.1.0",
      getPath: key => {
        if (key === "temp") return dir;
        return bundled ? path.join(bundle, "Contents", "MacOS", "Steal Fire") : path.join(dir, "standalone");
      },
      quit: () => calls.push("quit"),
    },
    dialog: { showMessageBox: async settings => {
      prompts.push(settings);
      return { response };
    } },
    shell: { openPath: async file => { calls.push(file); return ""; } },
    setQuitting: () => calls.push("setQuitting"),
    _spawn(command, args, config) {
      calls.push({ command, args, config });
      const child = new EventEmitter();
      child.unref = () => calls.push("unref");
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
  };
  const result = fixture(options);
  assert.equal(result.updater.getState().mode, "mac-unsigned");
  assert.equal(result.native.listenerCount("error"), 0);
  const file = path.join(dir, "steal-fire-update", filename);
  return { ...result, dir, bundle, file, calls, requests, prompts, choose: value => { response = value; } };
}

test("unsigned macOS follows redirects, verifies, defers and then detaches before quitting", async t => {
  const { updater, states, bundle, calls, file, requests, prompts, choose } = await unsigned(t, { response: 2 });
  assert.equal((await updater.checkForUpdates()).status, "downloaded");
  assert.equal(requests.length, 3);
  assert.ok(requests.every(([, agent]) => agent === "steal-fire-desktop-updater"));
  assert.ok(states.some(s => s.status === "downloading" && s.progressPercent > 0));
  assert.equal(prompts[0].buttons.length, 3);
  assert.deepEqual(calls, []);
  choose(0);
  await updater.installUpdate();
  assert.deepEqual(calls.slice(1), ["unref", "setQuitting", "quit"]);
  const { command, args, config } = calls[0];
  assert.equal(command, "/bin/sh");
  assert.equal(config.detached, true);
  assert.equal(config.stdio, "ignore");
  assert.equal(config.env.ZIP_PATH, file);
  assert.equal(config.env.APP_PATH, bundle);
  assert.equal(config.env.OLD_PID, String(process.pid));
  assert.ok(!(await readFile(args[0], "utf8")).includes(bundle));
});

test("DMG or a missing app bundle only offers manual installation or deferral", async t => {
  for (const options of [{ filename: "app-arm64.dmg" }, { bundled: false }]) {
    const { updater, file, calls, prompts } = await unsigned(t, options);
    await updater.checkForUpdates();
    assert.deepEqual(prompts[0].buttons, ["打开安装包手动替换", "稍后再说"]);
    assert.deepEqual(calls, [file]);
  }
});

test("bad downloads are deleted; deferred downloads are verified again before use", async t => {
  t.mock.method(console, "error", () => {});
  for (const corrupt of [true, false]) {
    const { updater, calls, file, choose } = await unsigned(t, { corrupt, response: corrupt ? 0 : 2 });
    await updater.checkForUpdates();
    if (!corrupt) {
      assert.equal(updater.getState().status, "downloaded");
      await writeFile(file, "modified");
      choose(0);
      await updater.installUpdate();
    }
    assert.equal(updater.getState().status, "error");
    assert.match(updater.getState().error, /SHA512/);
    assert.deepEqual(calls, []);
    assert.deepEqual(await readdir(path.dirname(file)), []);
  }
});

test("replacement script installs or restores the old app on launch failure", {
  skip: process.platform === "win32",
}, async t => {
  for (const fail of [false, true]) {
    const { updater, calls, dir, bundle } = await unsigned(t);
    await writeFile(path.join(bundle, "old"), "old");
    await updater.checkForUpdates();
    const { command, args, config } = calls[0];
    const stubs = {
      ditto: 'mkdir -p "$3/New.app/Contents/MacOS" && touch "$3/New.app/new"',
      xattr: "exit 0",
      open: fail ? 'test -f "$2/old"' : 'test -f "$2/new"',
    };
    for (const [name, stub] of Object.entries(stubs)) {
      await writeFile(path.join(dir, name), "#!/bin/sh\n" + stub + "\n", { mode: 0o700 });
    }
    const run = () => execFileSync(command, args, {
      env: { ...config.env, OLD_PID: "99999999", PATH: dir + ":/usr/bin:/bin" },
    });
    if (fail) assert.throws(run);
    else run();
    assert.equal((await readdir(bundle)).includes("old"), fail);
    assert.equal((await readdir(bundle)).includes("new"), !fail);
    assert.ok(!(await readdir(dir)).some(name => name.startsWith(".steal-fire.")));
  }
});

test("application and tray assets have valid headers, dimensions and layers", async () => {
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  function checkPng(bytes, size) {
    assert.deepEqual(bytes.subarray(0, 8), png);
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
    assert.equal(bytes.subarray(-8, -4).toString("ascii"), "IEND");
  }
  for (const [name, size] of [["icon", 512], ["trayTemplate", 16], ["trayTemplate@2x", 32]]) {
    checkPng(await readFile("build/" + name + ".png"), size);
  }
  for (const [name, sizes] of [["icon", [16, 32, 48, 64, 128, 256]], ["tray", [16, 32]]]) {
    const ico = await readFile("build/" + name + ".ico");
    assert.equal(ico.subarray(0, 4).toString("hex"), "00000100");
    assert.equal(ico.readUInt16LE(4), sizes.length);
    sizes.forEach((size, i) => {
      const offset = 6 + 16 * i;
      assert.equal(ico[offset] || 256, size);
      const start = ico.readUInt32LE(offset + 12);
      checkPng(ico.subarray(start, start + ico.readUInt32LE(offset + 8)), size);
    });
  }
  const icns = await readFile("build/icon.icns");
  assert.equal(icns.toString("ascii", 0, 4), "icns");
  assert.equal(icns.readUInt32BE(4), icns.length);
  const chunks = new Map();
  for (let i = 8; i < icns.length;) {
    const length = icns.readUInt32BE(i + 4);
    assert.ok(length > 8 && i + length <= icns.length);
    chunks.set(icns.toString("ascii", i, i + 4), icns.subarray(i + 8, i + length));
    i += length;
  }
  for (const [type, size] of Object.entries({ ic07: 128, ic08: 256, ic09: 512, ic10: 1024 })) {
    checkPng(chunks.get(type), size);
  }
});

test("packaging includes unpacked tray assets and complete release jobs", async () => {
  const plist = await readFile("build/entitlements.mac.plist", "utf8");
  for (const entitlement of ["cs.allow-jit", "cs.allow-unsigned-executable-memory", "cs.disable-library-validation", "network.client"]) {
    assert.ok(plist.replaceAll(/\s/g, "").includes("<key>com.apple.security." + entitlement + "</key><true/>"));
  }
  const builder = load(await readFile("electron-builder.yml", "utf8"));
  assert.ok(builder.asarUnpack.includes("build/**"));
  assert.ok(builder.files.includes("build/tray*"));
  assert.ok(builder.files.includes("build/badges/*"));
  assert.equal(builder.win.publisherName, undefined);
  assert.equal(builder.publish[0].provider, "github");
  const workflow = load(await readFile(".github/workflows/release.yml", "utf8"));
  assert.equal(workflow.on.workflow_dispatch.inputs.publish_mode.default, "draft");
  assert.deepEqual(workflow.on.push.tags, ["v*"]);
  assert.deepEqual(workflow.jobs.release.needs, ["build-mac", "build-win", "build-android"]);
  const android = workflow.jobs["build-android"].steps.map(step => step.run || "").join("\n");
  assert.ok(android.includes("testReleaseUnitTest assembleRelease") && android.includes("certificate SHA-256 digest"));
  for (const job of ["build-mac", "build-win"]) {
    const commands = workflow.jobs[job].steps.map(step => step.run);
    assert.ok(commands.includes("npm ci") && commands.includes("npm test"));
    assert.ok(commands.indexOf("npm test") < commands.findIndex(cmd => cmd?.includes("electron-builder")));
  }
});
