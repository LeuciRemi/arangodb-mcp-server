import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

// dev/Dockerfile is the only place that pins the ArangoDB version.
const image = readFileSync(new URL("../dev/Dockerfile", import.meta.url), "utf8")
  .match(/^FROM (arangodb:\d+\.\d+\.\d+)$/m)?.[1];
if (!image) throw new Error("dev/Dockerfile does not pin an ArangoDB release");
const testEnvironment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("ARANGO_")),
);
const password = randomBytes(24).toString("hex");
// Docker chooses a free loopback port and reads the temporary password from
// its environment. Do not reuse a name or the caller's database settings.
const run = spawnSync(
  "docker",
  [
    "run",
    "--rm",
    "--detach",
    // The image declares two volumes. A forced teardown may leave anonymous
    // volumes behind even with --rm. This fixture has no persistent state.
    "--tmpfs",
    "/var/lib/arangodb3:rw,nosuid,nodev",
    "--tmpfs",
    "/var/lib/arangodb3-apps:rw,nosuid,nodev",
    "--publish",
    "127.0.0.1::8529",
    "--env",
    "ARANGO_ROOT_PASSWORD",
    image,
  ],
  { encoding: "utf8", timeout: 180_000, env: { ...testEnvironment, ARANGO_ROOT_PASSWORD: password } },
);
const containerId = run.stdout?.trim();
// A failed launch or an ambiguous ID gives us no authority to remove anything.
if (run.error || run.status !== 0 || !/^[a-f0-9]{64}$/.test(containerId)) {
  throw new Error("Docker did not start an identifiable ArangoDB integration container");
}

try {
  const port = spawnSync("docker", ["port", containerId, "8529/tcp"], {
    encoding: "utf8",
    timeout: 10_000,
    env: testEnvironment,
  });
  const binding = /^127\.0\.0\.1:([1-9]\d{0,4})$/.exec(port.stdout?.trim());
  if (port.error || port.status !== 0 || !binding || Number(binding[1]) > 65535) {
    throw new Error("Expected one loopback port for the ArangoDB integration container");
  }
  const url = `http://${binding[0]}`;
  const authorization = `Basic ${Buffer.from(`root:${password}`).toString("base64")}`;
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/_api/version`, {
        headers: { authorization },
        redirect: "error",
        signal: AbortSignal.timeout(2_000),
      });
      await response.body?.cancel();
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // ArangoDB is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!ready) {
    throw new Error("ArangoDB integration container did not become ready within 60 seconds");
  }

  const result = spawnSync("npm", ["run", "test:integration"], {
    stdio: "inherit",
    timeout: 180_000,
    env: {
      ...testEnvironment,
      ARANGO_TEST_URL: url,
      ARANGO_TEST_USERNAME: "root",
      ARANGO_TEST_PASSWORD: password,
    },
  });
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
  }
} finally {
  const cleanup = spawnSync("docker", ["rm", "--force", containerId], {
    stdio: "ignore",
    timeout: 30_000,
    env: testEnvironment,
  });
  if (cleanup.status !== 0) {
    console.error(`Could not confirm removal of ArangoDB integration container ${containerId}`);
    process.exitCode ||= 1;
  }
}
