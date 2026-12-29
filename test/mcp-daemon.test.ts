import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { writeRegistry } from "./helpers/core.ts";

const entry = join(import.meta.dirname, "../mcp/serve-http.ts");

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  server.close();
  await once(server, "close");
  return address.port;
}

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "pi-mcp-"));
  const dir = join(home, ".pi/pi-wiki-mcp");
  const state = join(dir, "server.json");
  const env = { ...process.env, HOME: home };
  function cli(code: number, ...args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(process.execPath, [entry, ...args], { env, timeout: 20000 }, (error, stdout, stderr) => {
        if ((error ? error.code : 0) !== code) {
          reject(new Error(`pi-wiki-mcp ${args.join(" ")} expected ${code}, got ${error?.code ?? 0}: ${stdout}${stderr}`));
        } else resolve(stdout + stderr);
      });
    });
  }
  t.after(async () => {
    await cli(0, "stop");
    await rm(home, { recursive: true, force: true });
  });
  return { home, dir, state, cli, env };
}

test("bare command returns when ready, restart reloads YAML, stop releases the port", async t => {
  const { home, dir, state, cli } = await fixture(t);
  const port = await freePort();
  const config = await writeRegistry(home, {}, port);
  const url = `http://127.0.0.1:${port}/mcp`;
  assert.match(await cli(3, "status"), /not running|stopped/i);
  assert.ok((await cli(0)).includes(url));
  assert.equal((await fetch(url + "/missing")).status, 404);
  const status = await cli(0, "status");
  assert.ok(status.includes(url));
  for (const label of ["PID", "Uptime", "Version", "Config", "Log"]) assert.ok(status.includes(label));
  for (const path of [dir, state, join(dir, "server.log")]) assert.equal((await stat(path)).mode & 0o077, 0);
  assert.ok((await readFile(join(dir, "server.log"), "utf8")).includes(url));
  const alternate = String(await freePort());
  await cli(1, "start", "--port", alternate);
  const busy = createServer().listen(Number(alternate), "127.0.0.1");
  await once(busy, "listening");
  try {
    await cli(1, "restart", "--port", alternate);
    assert.ok((await cli(0, "status")).includes(url));
  } finally {
    busy.close();
    await once(busy, "close");
  }
  await cli(0, "restart", "--port", alternate);
  assert.ok((await cli(0, "status")).includes(`:${alternate}/mcp`));
  assert.ok((await cli(0, "restart")).includes(url));
  await writeFile(config, "vaults: [");
  await cli(1, "restart");
  assert.ok((await cli(0, "status")).includes(url));
  await cli(0, "stop");
  await assert.rejects(fetch(url));
  await assert.rejects(stat(state), { code: "ENOENT" });
  await stat(join(dir, "server.log"));
  await cli(0, "stop");
  await cli(3, "status");
});

test("concurrent starts converge, a crash and a reused PID cannot misdirect stop", async t => {
  const { home, cli, state } = await fixture(t);
  const port = await freePort();
  await writeRegistry(home, {}, port);
  const starts = await Promise.all([cli(0), cli(0, "start"), cli(0, "start", "--port", String(port))]);
  const record = JSON.parse(await readFile(state, "utf8"));
  assert.ok(Number.isSafeInteger(record.pid) && record.pid > 1);
  for (const output of starts) assert.ok(output.includes(String(record.pid)));
  process.kill(record.pid, "SIGKILL");
  await cli(3, "status");
  await cli(0, "restart");
  await cli(0, "stop");
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => unrelated.kill());
  await once(unrelated, "spawn");
  await writeFile(state, JSON.stringify({ ...record, pid: unrelated.pid }));
  await cli(0, "stop");
  assert.equal(unrelated.signalCode, null);
  await cli(0, "start");
  assert.equal(unrelated.signalCode, null);
});

test("foreground mode shares status and shuts down on Ctrl+C", async t => {
  const { cli, env, home } = await fixture(t);
  const port = await freePort();
  await writeRegistry(home, {}, port);
  const foreground = spawn(process.execPath, [entry, "start", "--foreground"], { env });
  t.after(() => foreground.kill("SIGKILL"));
  let output = "";
  for await (const chunk of foreground.stderr.iterator({ destroyOnReturn: false })) {
    output += chunk;
    if (output.includes("listening on")) break;
  }
  assert.match(output, /listening on/);
  assert.ok((await cli(0, "status")).includes(String(foreground.pid)));
  const exit = once(foreground, "exit");
  foreground.kill("SIGINT");
  assert.deepEqual(await exit, [0, null]);
  await cli(3, "status");
});

test("CLI rejects invalid options before creating runtime files", async t => {
  const { cli, dir } = await fixture(t);
  assert.match(await cli(0, "--help"), /--foreground/);
  const pkg = JSON.parse(await readFile(join(import.meta.dirname, "../package.json"), "utf8"));
  assert.ok((await cli(0, "--version")).includes(pkg.version));
  for (const args of [["stop", "--port", "12"], ["start", "--port", "0"], ["restart", "--port", "65536"],
    ["start", "--port", "1.2"], ["start", "--port"], ["restart", "--foreground"], ["unknown"]]) {
    await cli(2, ...args);
  }
  await assert.rejects(stat(dir), { code: "ENOENT" });
});

test("a linked runtime directory cannot redirect daemon writes", async t => {
  const { home, dir, cli } = await fixture(t);
  const target = join(home, "outside");
  await mkdir(target);
  await writeRegistry(home, {}, await freePort());
  await symlink(target, dir);
  try {
    await cli(1, "start");
    await assert.rejects(stat(join(target, "server.log")), { code: "ENOENT" });
  } finally {
    await rm(dir);
  }
});

test("background startup refuses a linked log without touching its target", async t => {
  const { home, dir, cli } = await fixture(t);
  const target = join(home, "outside.log");
  await writeFile(target, "preserve");
  await writeRegistry(home, {}, await freePort());
  await mkdir(dir, { mode: 0o700 });
  await symlink(target, join(dir, "server.log"));
  await cli(1, "start");
  assert.equal(await readFile(target, "utf8"), "preserve");
  await cli(3, "status");
});
