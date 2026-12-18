import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import test from "node:test";

const image = readFileSync(new URL("../../dev/Dockerfile", import.meta.url), "utf8")
  .match(/^FROM (arangodb:\d+\.\d+\.\d+)$/m)?.[1];
const id = "a".repeat(64);
const binding = "127.0.0.1:39123";
let attempt = 0;

// Exercise the actual entry point, including its finally block. Never invoke
// Docker, npm or an HTTP endpoint. Record only non-sensitive observations.
async function launch(t, options = {}) {
  const events = [];
  let password;
  let privateArgs = false;
  let leaked = false;
  const previousExit = process.exitCode;
  const previousEnv = process.env;
  const echo = (value) => {
    if (password && String(value).includes(password)) leaked = true;
  };

  function spawn(command, args, settings) {
    const env = settings.env ?? process.env;
    if (command === "docker" && args[0] === "run") {
      events.push("run");
      password = env.ARANGO_ROOT_PASSWORD;
      privateArgs = args.some((arg) => arg.includes("PASSWORD=") || (password && arg.includes(password)));
      const expected = ["run", "--rm", "--detach",
        "--tmpfs", "/var/lib/arangodb3:rw,nosuid,nodev",
        "--tmpfs", "/var/lib/arangodb3-apps:rw,nosuid,nodev",
        "--publish", "127.0.0.1::8529",
        "--env", "ARANGO_ROOT_PASSWORD", image];
      if (!image || args.join(" ") !== expected.join(" ")) events.push("unexpected run options");
      if (!password || password === "inherited") events.push("missing test password");
      return { status: options.runStatus ?? 0, stdout: options.output ?? id + "\n", stderr: password };
    }
    if (command === "docker" && args[0] === "port") {
      events.push(args.join(" ") === `port ${id} 8529/tcp` ? "port" : "wrong port query");
      return { status: options.portStatus ?? 0, stdout: options.binding ?? binding + "\n" };
    }
    if (command === "npm") {
      events.push(args.join(" ") === "run test:integration" ? "npm" : "wrong test command");
      if (!password || env.ARANGO_TEST_PASSWORD !== password || env.ARANGO_TEST_USERNAME !== "root"
          || env.ARANGO_TEST_URL !== `http://${binding}` || env.ARANGO_ROOT_PASSWORD || env.ARANGO_URL) {
        events.push("wrong test environment");
      }
      return { status: options.npmStatus ?? 0 };
    }
    if (command === "docker" && args[0] === "rm") {
      events.push(args.join(" ") === `rm --force ${id}` ? "cleanup" : "unsafe cleanup");
      return { status: options.cleanupStatus ?? 0 };
    }
    throw new Error("Unexpected subprocess");
  }

  process.env = { PATH: "", ARANGO_URL: "http://example.invalid", ARANGO_ROOT_PASSWORD: "inherited" };
  process.exitCode = 0;
  t.mock.method(childProcess, "spawnSync", spawn);
  t.mock.method(childProcess, "execFileSync", (...args) => {
    const result = spawn(...args);
    if (result.status !== 0) throw new Error("Simulated launch failure");
    return result.stdout;
  });
  // Prevent a real listener even if the old reserve-then-release logic returns.
  t.mock.method(net, "createServer", () => ({
    once() {},
    listen(_port, _host, done) { done(); },
    address() { return { port: 39123 }; },
    close(done) { done(); },
  }));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const auth = `Basic ${Buffer.from("root:" + password).toString("base64")}`;
    events.push(url === `http://${binding}/_api/version` && init.headers.authorization === auth
      && init.redirect === "error" && init.signal instanceof AbortSignal ? "probe" : "unsafe probe");
    return { ok: true };
  });
  t.mock.method(console, "error", (...args) => args.forEach(echo));
  if (options.timeout) {
    let now = 0;
    t.mock.method(Date, "now", () => (now += 61_000));
  }
  syncBuiltinESMExports();
  try {
    try {
      await import(`../run-integration-docker.mjs?attempt=${++attempt}`);
    } catch (error) {
      echo(error);
      process.exitCode = 1;
    }
    return { events, status: process.exitCode, privateArgs, leaked };
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.env = previousEnv;
    process.exitCode = previousExit;
  }
}

test("a failed docker run cannot remove a container, even if it printed an ID", async (t) => {
  const result = await launch(t, { runStatus: 125 });
  assert.equal(result.events.some((event) => event.includes("cleanup")), false);
  assert.notEqual(result.status, 0);
  assert.equal(result.privateArgs || result.leaked, false);
});

test("missing, abbreviated or ambiguous container IDs never authorize cleanup", async (t) => {
  for (const output of ["", id.slice(0, 12), "x".repeat(64), id + "\n" + id]) {
    const result = await launch(t, { output });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.events, ["run"]);
  }
});

test("an isolated run publishes only on loopback and uses the development image", async (t) => {
  assert.deepEqual(await launch(t), {
    events: ["run", "port", "probe", "npm", "cleanup"], status: 0, privateArgs: false, leaked: false,
  });
});

test("invalid port mappings abort before authentication and clean only the owned ID", async (t) => {
  for (const value of ["", "0.0.0.0:39123", "127.0.0.1:0", "127.0.0.1:65536", binding + "\n" + binding]) {
    const result = await launch(t, { binding: value });
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.events, ["run", "port", "cleanup"]);
  }
});

test("a failed port query or readiness timeout still removes the owned container", async (t) => {
  for (const options of [{ portStatus: 1 }, { timeout: true }]) {
    const result = await launch(t, options);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.events, ["run", "port", "cleanup"]);
  }
});

test("integration exit codes survive cleanup failures and cleanup is checked", async (t) => {
  for (const [npmStatus, cleanupStatus, expected] of [[7, 0, 7], [7, 1, 7], [0, 1, 1]]) {
    const result = await launch(t, { npmStatus, cleanupStatus });
    assert.equal(result.status, expected);
    assert.deepEqual(result.events, ["run", "port", "probe", "npm", "cleanup"]);
    assert.equal(result.leaked, false);
  }
});
