import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createTunnel, normalizeSshHost, sshArgs } from "../src/tunnel.mjs";

function fakeSsh() {
  const calls = [];
  const start = (command, args) => {
    const ssh = Object.assign(new EventEmitter(), {
      args, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { this.killed = true; setImmediate(() => this.emit("close", null)); },
    });
    assert.equal(command, "ssh");
    calls.push(ssh);
    return ssh;
  };
  return { calls, start };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test("SSH hosts: aliases, users and ports; nothing that ssh would read as an option", () => {
  for (const host of ["xtech-server", " me@example.com ", "me@10.0.0.1:2222"]) assert.equal(normalizeSshHost(host), host.trim());
  for (const host of ["", "-oProxyCommand=x", "a b", "me@-x", "host;ls", "host:port", null]) assert.throws(() => normalizeSshHost(host), TypeError);
  const args = sshArgs("me@10.0.0.1:2222");
  assert.deepEqual(args.slice(args.indexOf("-p"), args.indexOf("-p") + 2), ["-p", "2222"]);
  assert.equal(args[args.indexOf("--") + 1], "me@10.0.0.1");
  assert.ok(args.includes("127.0.0.1:28888:127.0.0.1:18888"));
  assert.ok(!sshArgs("xtech-server").includes("-p"));
});

test("reports ready only after the server answered, connects again after a loss, and stops for good", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, start } = fakeSsh();
  const states = [];
  const tunnel = createTunnel({ host: "xtech-server", start, onState: state => states.push(state) });
  calls[0].stdout.write("Welcome to the server\n");
  await tick();
  assert.equal(states.length, 0);
  calls[0].stdout.write("steal-fire-ready\n");
  await tick();
  assert.deepEqual(states.at(-1), { status: "ready", error: "" });

  calls[0].stderr.write("Connection reset by peer\n");
  await tick();
  calls[0].emit("close", 255);
  assert.deepEqual(states.at(-1), { status: "connecting", error: "Connection reset by peer" });
  assert.equal(calls.length, 1);
  t.mock.timers.tick(300);
  assert.equal(calls.length, 2);
  calls[1].emit("error", Object.assign(new Error("spawn"), { code: "ENOENT" }));
  calls[1].emit("close", -2);
  assert.match(states.at(-1).error, /没有找到 ssh/);
  t.mock.timers.tick(699);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  assert.equal(calls.length, 3);

  t.mock.timers.tick(25_000); // no answer at all
  assert.ok(calls[2].killed);
  await tick();
  assert.match(states.at(-1).error, /超时/);
  const count = states.length;
  await tunnel.stop();
  t.mock.timers.tick(60_000);
  assert.equal(calls.length, 3);
  assert.equal(states.length, count);
});

test("after sleep the old connection is replaced at once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, start } = fakeSsh();
  const tunnel = createTunnel({ host: "xtech-server", start, onState() {} });
  tunnel.restart();
  assert.ok(calls[0].killed);
  await tick();
  t.mock.timers.tick(300);
  assert.equal(calls.length, 2);
  await tunnel.stop();
});
