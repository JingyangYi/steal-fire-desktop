import { spawn } from "node:child_process";
import { once } from "node:events";

// The local port stays the same, so the login and the saved conversations of the page stay valid.
export const LOCAL_PORT = 28888;
export const REMOTE_PORT = 18888;
export const TUNNEL_URL = `http://127.0.0.1:${LOCAL_PORT}`;
const READY = "steal-fire-ready";
const DELAYS = [300, 700, 1500, 3000, 5000];
const CONNECT_LIMIT = 25_000;

// "alias", "host", "user@host" or "user@host:port"; an alias comes from ~/.ssh/config.
export function normalizeSshHost(input) {
  const text = typeof input === "string" ? input.trim() : "";
  if (!/^(?:[A-Za-z0-9_][\w.-]*@)?[A-Za-z0-9][\w.-]*(?::\d{1,5})?$/.test(text)) {
    throw new TypeError("请输入 SSH 主机，例如 xtech-server 或 user@host:22。");
  }
  return text;
}

export function sshArgs(host, { localPort = LOCAL_PORT, remotePort = REMOTE_PORT } = {}) {
  const [, name, port] = /^(.*?)(?::(\d+))?$/.exec(normalizeSshHost(host));
  const options = {
    BatchMode: "yes", ExitOnForwardFailure: "yes", ConnectTimeout: 12,
    ServerAliveInterval: 10, ServerAliveCountMax: 2, ControlMaster: "no", ControlPath: "none",
    ClearAllForwardings: "no", RequestTTY: "no",
  };
  return [
    ...Object.entries(options).flatMap(([key, value]) => ["-o", `${key}=${value}`]),
    ...(port ? ["-p", port] : []),
    "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`, "--", name,
    // `cat` ends when this app ends, also after a crash, so no ssh process stays behind and keeps the port.
    `echo ${READY}; exec cat`,
  ];
}

// These come back on every attempt until the user changes something. Lost handshakes do not count: they often work a moment later.
export const needsSetup = error =>
  /Could not resolve hostname|Permission denied|Host key verification failed|Bad configuration option|没有找到 ssh/.test(error);

// Keeps one ssh process with a port forward alive. onState receives { status: "connecting" | "ready", error }.
export function createTunnel({ host, onState, start = spawn, ports }) {
  let child = null, timer = null, failures = 0, stopped = false;
  const state = { status: "connecting", error: "" };
  const report = patch => { Object.assign(state, patch); if (!stopped) onState({ ...state }); };

  function connect() {
    clearTimeout(timer);
    if (stopped || child) return;
    // Apps opened from the Dock get a short PATH; a ProxyCommand in ~/.ssh/config may need the usual folders.
    const env = process.platform === "win32" ? process.env
      : { ...process.env, PATH: `${process.env.PATH || "/usr/bin:/bin"}:/opt/homebrew/bin:/usr/local/bin` };
    const ssh = child = start("ssh", sshArgs(host, ports), { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let output = "", problem = "", over = false;
    const limit = setTimeout(() => { problem ||= "SSH 连接超时"; ssh.kill(); }, CONNECT_LIMIT);
    ssh.stdin.on("error", () => {}); // the end of ssh is reported by "close"
    ssh.stdout.on("data", chunk => {
      if (state.status === "ready") return;
      output = (output + chunk).slice(-2000);
      if (!output.includes(READY)) return;
      clearTimeout(limit);
      failures = 0;
      report({ status: "ready", error: "" });
    });
    ssh.stderr.on("data", chunk => { problem = (problem + chunk).slice(-1500); });
    const ended = reason => {
      if (over) return;
      over = true;
      clearTimeout(limit);
      child = null;
      if (stopped) return;
      report({ status: "connecting", error: (problem.trim() || reason).split(/\r?\n/).slice(-3).join("\n") });
      timer = setTimeout(connect, DELAYS[Math.min(failures++, DELAYS.length - 1)]);
    };
    ssh.on("error", error => ended(error.code === "ENOENT" ? "这台电脑上没有找到 ssh 命令" : error.message));
    ssh.on("close", code => ended(`SSH 连接已断开（退出码 ${code}）`));
  }

  connect();
  return {
    getState: () => ({ ...state }),
    // After sleep the old connection is dead, although ssh notices it only later.
    restart() {
      failures = 0;
      if (child) child.kill(); else connect();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      if (!child) return;
      const ssh = child;
      ssh.kill();
      await once(ssh, "close");
    },
  };
}
