import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Script } from "node:vm";
import { DEFAULT_CONFIG, loadConfig, saveConfig } from "../src/config.mjs";
import {
  classifyNavigation, decideWindowOpen, isLocalAppPage, normalizeServerUrl,
} from "../src/url-policy.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const server = "https://stealfire.fdmxllex.cn";
const settings = new URL("../renderer/settings.html", import.meta.url).href;
const offline = new URL("../renderer/offline.html", import.meta.url).href;
const badUrls = ["not-a-url", "file:///etc/passwd", "javascript:alert(1)", "data:text/plain,x", "ftp://example.com"];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "steal-fire-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("missing and truncated configuration use complete defaults", t => {
  const file = join(tempDir(t), "config.json");
  assert.deepEqual(loadConfig(file), {
    serverUrl: server,
    windowBounds: { width: 1360, height: 880, x: null, y: null, isMaximized: false },
    closeToTray: process.platform === "win32", autoCheckUpdates: true, openAtLogin: false,
  });
  writeFileSync(file, '{"windowBounds":');
  assert.deepEqual(loadConfig(file), DEFAULT_CONFIG);
});

test("configuration round trip normalizes the address and preserves negative monitor coordinates", t => {
  const dir = tempDir(t);
  const file = join(dir, "config.json");
  const config = {
    serverUrl: "http://localhost:3000/dev",
    windowBounds: { x: -1280, y: 4, width: 1100, height: 650, isMaximized: true },
    closeToTray: true, autoCheckUpdates: false, openAtLogin: true,
  };
  saveConfig(file, { ...config, serverUrl: " http://LOCALHOST:3000/dev/// " });
  assert.deepEqual(loadConfig(file), config);
  for (const serverUrl of badUrls) assert.throws(() => saveConfig(file, { serverUrl }));
  assert.deepEqual(loadConfig(file), config);
  assert.deepEqual(readdirSync(dir), ["config.json"]);
});

test("invalid stored fields are repaired without discarding valid preferences", t => {
  const file = join(tempDir(t), "config.json");
  writeFileSync(file, JSON.stringify({
    serverUrl: "file:///tmp", windowBounds: { width: -10, height: 1, x: "10" },
    openAtLogin: true, autoCheckUpdates: "false",
  }));
  assert.deepEqual(loadConfig(file), {
    ...DEFAULT_CONFIG, openAtLogin: true,
    windowBounds: { ...DEFAULT_CONFIG.windowBounds, width: 800, height: 600 },
  });
});

test("only HTTP(S) server addresses are accepted", () => {
  assert.equal(normalizeServerUrl(" HTTPS://StealFire.fdmxllex.cn:443/// "), server);
  assert.equal(normalizeServerUrl("http://127.0.0.1:8080/app/"), "http://127.0.0.1:8080/app");
  for (const url of [...badUrls, null, "", "https://user:pass@example.com"]) {
    assert.throws(() => normalizeServerUrl(url));
  }
});

test("login and file previews stay in the same session; ports, schemes and hostnames matter", () => {
  for (const path of ["/", "/login", "/api/fs/raw?path=a", "/api/file?path=a&download=1"]) {
    assert.equal(classifyNavigation(server + path, server), "same-origin");
    assert.equal(decideWindowOpen(server + path, server), "child-window");
  }
  for (const target of ["https://example.com", server + ".example.com", server + ":444", "http://stealfire.fdmxllex.cn"]) {
    assert.equal(classifyNavigation(target, server), "external");
    assert.equal(decideWindowOpen(target, server), "external");
  }
  for (const target of [...badUrls, "about:blank", "app-action://settings"]) {
    assert.equal(classifyNavigation(target, server), "blocked");
    assert.equal(decideWindowOpen(target, server), "deny");
  }
});

test("IPC accepts only the two bundled pages, including the offline query", () => {
  assert.ok(isLocalAppPage(settings));
  assert.ok(isLocalAppPage(offline + "?target=https://example.com#details"));
  for (const url of [server + "/", "file:///tmp/renderer/settings.html", settings + ".bak",
    "file://other-host/renderer/offline.html", undefined, "about:blank"]) {
    assert.equal(isLocalAppPage(url), false);
  }
});

test("all main-process modules, preload and both local page scripts parse", () => {
  const src = join(root, "src");
  for (const file of readdirSync(src).filter(file => /\.[mc]js$/.test(file))) {
    execFileSync(process.execPath, ["--check", join(src, file)]);
  }
  for (const name of ["offline", "settings"]) {
    const html = readFileSync(join(root, "renderer", name + ".html"), "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script?.trim(), name + " page needs a script");
    new Script(script, { filename: name + ".html" });
  }
});

test("offline retry pauses, resumes and navigates once after ten active seconds", () => {
  const html = readFileSync(new URL(offline), "utf8");
  const elements = {};
  const visits = [];
  let tick;
  new Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]).runInNewContext({
    document: { getElementById: id => elements[id] ??= {} },
    location: { search: "?code=-105&desc=DNS&target=" + server, replace: url => visits.push(url) },
    URLSearchParams,
    setInterval(fn, delay) { assert.equal(delay, 1000); tick = fn; return 1; },
    clearInterval() { tick = null; },
  });
  assert.match(elements.reason.textContent, /-105.*DNS/);
  elements.pause.onclick();
  for (let i = 0; i < 12; i++) tick();
  elements.pause.onclick();
  for (let i = 0; i < 9; i++) tick();
  assert.deepEqual(visits, []);
  tick();
  assert.deepEqual(visits, [server]);
  assert.equal(tick, null);
});

// Run the real entry point without a GUI, redirecting Electron imports in this test process only.
async function boot(t, platform, withUpdater = false) {
  const dir = tempDir(t);
  const windows = [];
  const handlers = new Map();
  const session = new EventEmitter();
  const external = [];
  const notices = [];
  const revealed = [];
  const cleared = [];
  const switches = [];
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true,
    getVersion: () => "0.1.0",
    getPath: () => dir,
    commandLine: { appendSwitch: name => switches.push(name) },
    quit: () => app.emit("before-quit"),
    whenReady: () => Promise.resolve(),
  });
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler(fn) { this.open = fn; },
        getURL: () => this.url, send() {},
      });
      windows.push(this);
    }
    async loadURL(url) { this.url = url; }
    async loadFile(path, opts) { this.url = pathToFileURL(path).href; this.query = opts?.query; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() {}
    isVisible() { return this.visible; }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    isFullScreen() { return false; }
    isMaximized() { return true; }
  }

  session.clearCache = async () => cleared.push("http");
  session.clearStorageData = async opts => cleared.push(opts);
  const menu = { buildFromTemplate: items => items, setApplicationMenu(items) { this.items = items; } };
  const fake = {
    app, BrowserWindow, Menu: menu, Tray: class {}, nativeImage: {}, clipboard: {},
    Notification: class extends EventEmitter {
      static isSupported() { return true; }
      constructor(options) { super(); this.options = options; }
      show() { notices.push(this); }
    },
    dialog: { showErrorBox: (_title, error) => assert.fail(error) },
    screen: { getAllDisplays: () => [] },
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    shell: { openExternal: async url => external.push(url), showItemInFolder: path => revealed.push(path) },
    session: { fromPartition(name) { assert.equal(name, "persist:steal-fire"); return session; } },
  };
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform });
  globalThis.fakeShell = fake;
  const stub = source => ({ url: "data:text/javascript," + encodeURIComponent(source) + "#" + platform, shortCircuit: true });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "electron") return stub("export const {" + Object.keys(fake) + "} = globalThis.fakeShell");
      if (specifier === "./updater.mjs") {
        if (withUpdater) return stub("export const createUpdater = globalThis.fakeShell.createUpdater");
        throw Object.assign(new Error("not installed"), { code: "ERR_MODULE_NOT_FOUND" });
      }
      const resolved = next(specifier, context);
      if (["./window.mjs", "./menu.mjs", "./tray.mjs"].includes(specifier)) {
        return { ...resolved, url: resolved.url + "?" + platform };
      }
      return resolved;
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis.fakeShell;
    Object.defineProperty(process, "platform", original);
  });
  fake.createUpdater = options => ({
    startAutoCheck() { app.started = true; },
    stopAutoCheck() { app.stopped = true; },
    getState: () => ({ status: "downloaded", availableVersion: "1.2.3" }),
    installUpdate: options.setQuitting,
  });
  t.mock.method(console, "warn", () => {});
  await import("../src/main.mjs?" + platform);
  await new Promise(resolve => setImmediate(resolve));
  const frame = { url: settings };
  const local = { senderFrame: frame, sender: { mainFrame: frame } };
  const invoke = (channel, ...args) => handlers.get("desktop:" + channel)(local, ...args);
  return { app, handlers, invoke, windows, external, session, notices, revealed, cleared, switches, menu };
}

test("Windows shell without updater: protected IPC, shared previews, offline recovery and cache reset", async t => {
  const { app, handlers, invoke, windows, external, session, notices, revealed, cleared, switches, menu } =
    await boot(t, "win32");
  const [main] = windows;
  const wc = main.webContents;
  assert.deepEqual(switches, ["disable-renderer-backgrounding", "disable-background-timer-throttling"]);
  assert.equal(invoke("get-settings").updaterState.mode, "disabled");
  assert.equal(handlers.size, 7);
  for (const handler of handlers.values()) {
    const remote = { url: server + "/login" };
    assert.throws(() => handler({ senderFrame: remote, sender: { mainFrame: remote } }), /本地/);
  }
  assert.deepEqual(main.options.webPreferences, {
    partition: "persist:steal-fire", sandbox: true, nodeIntegration: false,
    contextIsolation: true, backgroundThrottling: false,
  });
  const preview = wc.open({ url: server + "/api/file?path=x" });
  assert.equal(preview.action, "allow");
  assert.deepEqual(preview.overrideBrowserWindowOptions.webPreferences, main.options.webPreferences);
  const child = new main.constructor(preview.overrideBrowserWindowOptions);
  wc.emit("did-create-window", child);
  assert.equal(child.webContents.open({ url: "javascript:void(0)" }).action, "deny");
  assert.equal(child.webContents.open({ url: "https://example.com" }).action, "deny");
  assert.deepEqual(external, ["https://example.com"]);
  assert.equal(session.listenerCount("will-download"), 1);
  for (const state of ["cancelled", "interrupted", "completed"]) {
    const item = Object.assign(new EventEmitter(), {
      getSavePath: () => "/downloads/export.md", getFilename: () => "export.md",
    });
    session.emit("will-download", {}, item);
    item.emit("done", {}, state);
    // Electron releases the download item after this callback.
    delete item.getSavePath;
  }
  assert.equal(notices.length, 1);
  assert.equal(notices[0].options.body, "下载完成：export.md");
  notices[0].emit("click");
  assert.deepEqual(revealed, ["/downloads/export.md"]);

  const navigate = url => {
    const event = new Event("will-navigate", { cancelable: true });
    wc.emit("will-navigate", Object.assign(event, { url }));
    return event.defaultPrevented;
  };
  assert.equal(navigate(server + "/login"), false);
  assert.equal(navigate("app-action://settings"), true);
  assert.equal(windows.length, 2);
  wc.emit("did-fail-load", {}, -3, "abort", server, true);
  wc.emit("did-fail-load", {}, -105, "DNS", server, false);
  assert.equal(main.url, server);
  wc.emit("did-fail-load", {}, -105, "DNS", server, true);
  assert.equal(main.url, offline);
  assert.deepEqual(main.query, { code: "-105", desc: "DNS", target: server });
  navigate("app-action://settings");
  invoke("open-settings");
  assert.equal(windows.length, 3);
  assert.equal(windows[2].url, settings);
  assert.match(windows[2].options.webPreferences.preload, /preload\.cjs$/);

  assert.throws(() => invoke("save-settings", { serverUrl: "file:///tmp" }));
  invoke("save-settings", { serverUrl: "http://localhost:3000/", closeToTray: true });
  assert.equal(main.url, "http://localhost:3000");
  main.url += "/login";
  const close = new Event("close", { cancelable: true });
  main.emit("close", close);
  assert.ok(close.defaultPrevented);
  assert.equal(main.visible, false);
  app.emit("second-instance");
  assert.equal(main.visible, true);
  assert.equal(main.url, "http://localhost:3000/login");

  const items = menu.items.flatMap(group => group.submenu);
  await items.find(item => item.accelerator === "CmdOrCtrl+Shift+R").click();
  assert.deepEqual(cleared, ["http", { storages: ["serviceworkers", "cachestorage"] }]);
  assert.equal(main.url, "http://localhost:3000");
});

test("macOS close hides until update installation requests exit; Edit shortcuts stay native", async t => {
  const { app, invoke, windows, menu } = await boot(t, "darwin", true);
  const [win] = windows;
  assert.ok(app.started);
  const items = menu.items.flatMap(group => group.submenu);
  assert.ok(items.some(item => item.label === "重启并安装更新 v1.2.3"));
  for (const role of ["undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "selectAll"]) {
    assert.ok(items.some(item => item.role === role));
  }
  const close = () => {
    const event = new Event("close", { cancelable: true });
    win.emit("close", event);
    return event.defaultPrevented;
  };
  assert.equal(close(), true);
  app.emit("activate");
  assert.equal(win.visible, true);
  invoke("install-update");
  assert.equal(close(), false);
  app.emit("before-quit");
  assert.ok(app.stopped);
});
