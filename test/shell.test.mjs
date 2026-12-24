import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
    connection: "ssh", sshHost: "xtech-server", serverUrl: server,
    windowBounds: { width: 1360, height: 880, x: null, y: null, isMaximized: false },
    closeToTray: process.platform === "win32", autoCheckUpdates: true, openAtLogin: false, pageVersion: "", pageColor: "#191817",
  });
  writeFileSync(file, '{"windowBounds":');
  assert.deepEqual(loadConfig(file), DEFAULT_CONFIG);
});

test("configuration round trip normalizes the address and preserves negative monitor coordinates", t => {
  const dir = tempDir(t);
  const file = join(dir, "config.json");
  const config = {
    connection: "address", sshHost: "me@host.example:2222",
    serverUrl: "http://localhost:3000/dev",
    windowBounds: { x: -1280, y: 4, width: 1100, height: 650, isMaximized: true },
    closeToTray: true, autoCheckUpdates: false, openAtLogin: true, pageVersion: "0.2.1", pageColor: "#F3F7F5",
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
    sshHost: "-oProxyCommand=x", serverUrl: "file:///tmp", windowBounds: { width: -10, height: 1, x: "10" },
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

let boots = 0;
// Run the real entry point without a GUI, redirecting Electron imports in this test process only.
async function boot(t, platform, withUpdater = false, config = { connection: "address" }) {
  const dir = tempDir(t), run = platform + ++boots; // a module is loaded anew only under a new address
  writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  const tunnels = [];
  const power = new EventEmitter();
  const windows = [];
  const handlers = new Map();
  const session = new EventEmitter();
  const external = [];
  const notices = [];
  const revealed = [];
  const cleared = [];
  const switches = [];
  const asked = [], docks = [], trays = [];
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true,
    getVersion: () => "0.1.0",
    getPath: () => dir,
    commandLine: { appendSwitch: name => switches.push(name) },
    quit: () => app.emit("before-quit"),
    whenReady: () => Promise.resolve(),
    dock: { setBadge: text => docks.push(text) },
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
    async loadFile(path, opts) { if (fake.beforeFile) await fake.beforeFile(); this.url = pathToFileURL(path).href; this.query = opts?.query; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() {}
    setOverlayIcon(image, text) { this.overlay = image && image.name; this.overlayText = text; }
    setBackgroundColor(color) { this.color = color; }
    isVisible() { return this.visible; }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    isFullScreen() { return false; }
    isMaximized() { return true; }
  }

  // The server answers when it wants to; the test plays that part with asked[i].answer(count).
  session.fetch = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")));
    asked.push({ url, answer: (count, status = 200) => resolve({ status, ok: status === 200, json: async () => ({ tag: "t" + count, count, items: [] }) }) });
  });
  class Tray extends EventEmitter {
    constructor(image) { super(); this.image = image.name; trays.push(this); }
    setImage(image) { this.image = image.name; }
    setToolTip(text) { this.tip = text; }
    setContextMenu() {}
    destroy() {}
  }
  const nativeImage = { createFromPath: path => ({ name: path.split(/[\\/]/).pop(), isEmpty: () => !existsSync(path), setTemplateImage() {} }) };
  session.clearCache = async () => cleared.push("http");
  session.clearStorageData = async opts => cleared.push(opts);
  const menu = { buildFromTemplate: items => items, setApplicationMenu(items) { this.items = items; } };
  const fake = {
    powerMonitor: power, app, BrowserWindow, Menu: menu, Tray, nativeImage, clipboard: {}, nativeTheme: {},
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
  const stub = source => ({ url: "data:text/javascript," + encodeURIComponent(source) + "#" + run, shortCircuit: true });
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "electron") return stub("export const {" + Object.keys(fake) + "} = globalThis.fakeShell");
      if (specifier === "./updater.mjs") {
        if (withUpdater) return stub("export const createUpdater = globalThis.fakeShell.createUpdater");
        throw Object.assign(new Error("not installed"), { code: "ERR_MODULE_NOT_FOUND" });
      }
      if (specifier === "./tunnel.mjs" && context.parentURL.includes("main.mjs")) {
        return stub(`export * from ${JSON.stringify(new URL("../src/tunnel.mjs", import.meta.url).href)};
          export const createTunnel = globalThis.fakeShell.createTunnel`);
      }
      const resolved = next(specifier, context);
      if (["./window.mjs", "./menu.mjs", "./tray.mjs", "./badge.mjs"].includes(specifier)) {
        return { ...resolved, url: resolved.url + "?" + run };
      }
      return resolved;
    },
  });
  t.after(() => {
    app.emit("will-quit");
    hooks.deregister();
    delete globalThis.fakeShell;
    Object.defineProperty(process, "platform", original);
  });
  fake.createTunnel = ({ host, onState }) => {
    const tunnel = {
      host, restarts: 0, state: { status: "connecting", error: "" },
      set(state) { this.state = state; onState(state); },
      getState() { return this.state; }, restart() { this.restarts++; }, async stop() { this.stopped = true; },
    };
    tunnels.push(tunnel);
    return tunnel;
  };
  fake.createUpdater = options => ({
    startAutoCheck() { app.started = true; },
    stopAutoCheck() { app.stopped = true; },
    getState: () => ({ status: "downloaded", availableVersion: "1.2.3" }),
    installUpdate: options.setQuitting,
  });
  t.mock.method(console, "warn", () => {});
  await import("../src/main.mjs?" + run);
  await new Promise(resolve => setImmediate(resolve));
  const frame = { url: settings };
  const local = { senderFrame: frame, sender: { mainFrame: frame } };
  const invoke = (channel, ...args) => handlers.get("desktop:" + channel)(local, ...args);
  return { dir, app, handlers, invoke, windows, external, session, notices, revealed, cleared, switches, menu, tunnels, power, asked, docks, trays };
}

test("Windows shell without updater: protected IPC, shared previews, offline recovery and cache reset", async t => {
  const { app, handlers, invoke, windows, external, session, notices, revealed, cleared, switches, menu } =
    await boot(t, "win32", false, { connection: "address", pageVersion: "0.1.0" });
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

  await assert.rejects(invoke("save-settings", { serverUrl: "file:///tmp" }));
  await invoke("save-settings", { serverUrl: "http://localhost:3000/", closeToTray: true });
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

test("the window follows the colour of the page and opens in it the next time", async t => {
  const { dir, windows } = await boot(t, "haiku", false, { connection: "address", pageVersion: "0.1.0", pageColor: "#0C1220" });
  const theme = globalThis.fakeShell.nativeTheme, [main] = windows;
  assert.equal(main.options.backgroundColor, "#0C1220");
  assert.equal(theme.themeSource, "dark");
  main.webContents.emit("did-change-theme-color", {}, "#F3F7F5");
  assert.equal(main.color, "#F3F7F5");
  assert.equal(theme.themeSource, "light");
  assert.equal(loadConfig(join(dir, "config.json")).pageColor, "#F3F7F5");
  main.webContents.emit("did-change-theme-color", {}, null);
  assert.equal(main.color, "#F3F7F5");
  saveConfig(join(dir, "other.json"), { ...DEFAULT_CONFIG, pageColor: "red; x" });
  assert.equal(loadConfig(join(dir, "other.json")).pageColor, DEFAULT_CONFIG.pageColor);
});

test("the first start after an update fetches the page anew, once", async t => {
  const { dir, cleared, windows } = await boot(t, "sunos", false, { connection: "address", pageVersion: "0.0.9", openAtLogin: true });
  assert.deepEqual(cleared, ["http", { storages: ["serviceworkers", "cachestorage"] }]);
  assert.equal(windows[0].url, server);
  const config = loadConfig(join(dir, "config.json"));
  assert.equal(config.pageVersion, "0.1.0");
  assert.equal(config.openAtLogin, true);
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

test("settings of older versions: the default address becomes SSH, a typed address stays", t => {
  const file = join(tempDir(t), "config.json");
  for (const [stored, connection] of [[server, "ssh"], ["http://localhost:3000", "address"]]) {
    writeFileSync(file, JSON.stringify({ serverUrl: stored }));
    const config = loadConfig(file);
    assert.equal(config.connection, connection);
    assert.equal(config.serverUrl, stored);
  }
});

test("SSH mode: waits for the connection, shows what ssh reports, opens the page and never uses the public address", async t => {
  const { invoke, windows, tunnels, power, external } = await boot(t, "linux", false, {});
  const [main] = windows;
  const local = "http://127.0.0.1:28888";
  assert.equal(tunnels[0].host, "xtech-server");
  assert.equal(main.url, offline);
  assert.deepEqual(main.query, { mode: "ssh", desc: "", target: "xtech-server" });
  tunnels[0].set({ status: "connecting", error: "Connection reset by peer" });
  assert.equal(main.query.desc, "Connection reset by peer");
  tunnels[0].set({ status: "ready", error: "" });
  assert.equal(main.url, local);
  main.url = local + "/#/s/abc";
  tunnels[0].set({ status: "connecting", error: "broken" });
  assert.equal(main.url, local + "/#/s/abc", "an open page stays");
  main.webContents.emit("did-fail-load", {}, -102, "refused", local, true);
  assert.equal(main.query.desc, "refused");
  tunnels[0].set({ status: "ready", error: "" });
  assert.equal(main.url, local);
  power.emit("resume");
  assert.equal(tunnels[0].restarts, 1);
  assert.equal(main.webContents.open({ url: local + "/api/file?path=x" }).action, "allow");
  main.webContents.open({ url: server });
  assert.deepEqual(external, [server]);

  await assert.rejects(invoke("save-settings", { sshHost: "-oProxyCommand=evil" }));
  await invoke("save-settings", { sshHost: "me@10.0.0.1:2222" });
  assert.ok(tunnels[0].stopped);
  assert.equal(tunnels[1].host, "me@10.0.0.1:2222");
  assert.equal(main.query.target, "me@10.0.0.1:2222");
  await invoke("save-settings", { connection: "address" });
  assert.ok(tunnels[1].stopped);
  assert.equal(tunnels.length, 2);
  assert.equal(main.url, server);
});

test("SSH that connects while the waiting page is still loading opens the site", async t => {
  const { invoke, windows, tunnels } = await boot(t, "openbsd", false, { connection: "ssh" });
  const [main] = windows;
  let loaded;
  globalThis.fakeShell.beforeFile = () => { main.url = ""; return new Promise(resolve => { loaded = resolve; }); };
  await invoke("save-settings", { sshHost: "other-host" });
  tunnels[1].set({ status: "ready", error: "" });
  assert.equal(main.url, "", "the waiting page has not appeared yet");
  loaded();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(main.url, "http://127.0.0.1:28888");
});

test("SSH that never works: the page opens through the address and a message says why; SSH that worked once is kept", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  let online = false;
  const asked = [], messages = [], answers = [1, 2];
  t.mock.method(globalThis, "fetch", async url => { asked.push(String(url)); if (!online) throw new Error("offline"); return { ok: true }; });
  const { invoke, windows, tunnels } = await boot(t, "freebsd", false, { connection: "ssh" }); // each platform name gives fresh modules
  globalThis.fakeShell.dialog.showMessageBox = async (_parent, options) => { messages.push(options); return { response: answers.shift() }; };
  const [main] = windows;
  const local = "http://127.0.0.1:28888";

  tunnels[0].set({ status: "connecting", error: "kex_exchange_identification: Connection reset by peer" });
  await settle();
  assert.equal(asked.length, 0, "a lost handshake is only tried again");
  tunnels[0].set({ status: "connecting", error: "Permission denied (publickey)." });
  await settle();
  assert.deepEqual(asked, [server + "/login"]);
  assert.equal(main.url, offline, "without a network SSH goes on trying");
  assert.equal(messages.length, 0);

  online = true;
  t.mock.timers.tick(20_000);
  await settle();
  assert.equal(main.url, server);
  assert.ok(tunnels[0].stopped);
  assert.match(messages[0].detail, /Permission denied/);
  assert.equal(windows.length, 2, "the settings are open");

  await invoke("save-settings", { sshHost: "xtech-server" }); // saving again tries SSH again
  assert.equal(tunnels.length, 2);
  assert.equal(main.url, offline);
  tunnels[1].set({ status: "ready", error: "" });
  assert.equal(main.url, local);
  tunnels[1].set({ status: "connecting", error: "Permission denied (publickey)." });
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(main.url, local);
  assert.equal(messages.length, 1);

  await invoke("save-settings", { sshHost: "other-host" });
  t.mock.timers.tick(20_000); // no answer at all
  await settle();
  assert.equal(main.url, server);
  assert.match(messages[1].detail, /20 秒内没有连上/);
  assert.equal((await invoke("get-settings")).config.connection, "address", "the user chose to stay with the address");
});

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

test("Windows shows the number of finished conversations on the taskbar button and on the tray icon", async t => {
  const { windows: [main], asked, trays: [tray], docks } = await boot(t, "win32", false, { connection: "address", pageVersion: "0.1.0" });
  assert.equal(asked[0].url, server + "/api/notices?after=&wait=80");
  asked[0].answer(3);
  await settle();
  assert.equal(main.overlay, "overlay-3.png");
  assert.match(main.overlayText, /^3 个对话/);
  assert.equal(tray.image, "tray-3.png");
  assert.match(tray.tip, /3 个对话/);
  assert.equal(asked[1].url, server + "/api/notices?after=t3&wait=80");
  asked[1].answer(12);
  await settle();
  assert.equal(main.overlay, "overlay-9plus.png");
  assert.match(main.overlayText, /^12 个对话/);
  // Windows forgets the sign of a window that was hidden.
  main.overlay = null;
  main.emit("show");
  assert.equal(main.overlay, "overlay-9plus.png");
  asked[2].answer(0);
  await settle();
  assert.equal(main.overlay, null);
  assert.equal(tray.image, "tray.ico");
  assert.equal(tray.tip, "StealFire");
  assert.deepEqual(docks, []);
});

test("the Mac shows the number on the Dock; a lost login takes it away and a new page asks at once", async t => {
  const { windows: [main], asked, docks } = await boot(t, "darwin", false, { connection: "address", pageVersion: "0.1.0" });
  asked[0].answer(12);
  await settle();
  assert.deepEqual(docks, ["12"]);
  assert.equal(main.overlay, undefined);
  asked[1].answer(0, 401);
  await settle();
  assert.deepEqual(docks, ["12", ""]);
  assert.equal(asked.length, 2);
  main.webContents.emit("did-navigate");
  await settle();
  assert.equal(asked[2].url, server + "/api/notices?after=&wait=80");
});

test("an unreachable server takes the number away only after four failures", async () => {
  const { createNotices } = await import("../src/notices.mjs");
  const shown = [];
  let calls = 0;
  const notices = createNotices({
    sleep: 0, getUrl: () => server, show: n => shown.push([calls, n]),
    async fetch() {
      if (++calls === 1) return { status: 200, ok: true, json: async () => ({ tag: "a", count: 2 }) };
      if (calls === 5) assert.deepEqual(shown, [[1, 2]]);
      if (calls > 7) notices.stop();
      throw new Error("offline");
    },
  });
  notices.start();
  while (calls < 8) await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(shown, [[1, 2], [5, 0]]);
});
