import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { McpClient, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type { WikiCore } from "../core/application/core.ts";
import { startHttpServer } from "../mcp/http.ts";
import { knowledgePath, newKnowledgeId } from "../core/domain/identity.ts";
import { knowledgeMarkdown, seedVault } from "./helpers/vault.ts";
import { makeHome, makeMinimalVault, tempDir, writeRegistry } from "./helpers/core.ts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const SERVE_HTTP = join(PACKAGE_ROOT, "mcp", "serve-http.ts");

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

interface ServerHandle {
  child: ChildProcess;
  url: string;
  port: number;
  stop(): Promise<void>;
}

async function startServerProcess(
  t: TestContext,
  options: { home: string; port: number; cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<ServerHandle> {
  const child = spawn(process.execPath, [SERVE_HTTP], {
    cwd: options.cwd ?? PACKAGE_ROOT,
    env: { ...process.env, HOME: options.home, ...(options.env ?? {}) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${stderr}`)), 10_000);
    child.stderr?.on("data", () => {
      if (stderr.includes("listening on http://127.0.0.1:")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited ${code}: ${stderr}`));
    });
  });
  return {
    child,
    port: options.port,
    url: `http://127.0.0.1:${options.port}/mcp`,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
    },
  };
}

function connectClient(
  url: string,
  options: { modern?: boolean; contentTypeLog?: Set<string> } = {},
): { client: McpClient; connect: () => Promise<unknown>; close: () => Promise<void> } {
  const client = new McpClient({
    name: "pi-wiki-test-client",
    version: "1.0.0",
    ...(options.modern ? { protocol: "2026-07-28" as const } : {}),
  });
  const transport = new StreamableHttpTransport({
    url,
    openGetStream: false,
    fetch: async (input, init) => {
      const response = await fetch(input, init);
      options.contentTypeLog?.add(response.headers.get("content-type") ?? "(none)");
      return response;
    },
  });
  return { client, connect: () => client.connect(transport), close: () => client.close() };
}

function textOf(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? []).map((part) => part.text ?? "").join("\n");
}

function rawRequest(
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolveRequest, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      method: options.method ?? "POST",
      path: options.path ?? "/mcp",
      headers: { "content-type": "application/json", ...(options.headers ?? {}) },
    }, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      res.on("end", () => resolveRequest({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function makeHttpWorld(t: TestContext, vaultNames: string[]) {
  const home = await makeHome(t);
  const base = await tempDir(t, "pi-wiki-http-vaults-");
  const port = await freePort();
  const vaults: Record<string, string> = {};
  for (const name of vaultNames) vaults[name] = await makeMinimalVault(t, base, name);
  await writeRegistry(home, vaults, port);
  return { home, base, port, vaults };
}

test("real HTTP clients use one endpoint: tools, resource, protocol versions, JSON and streaming", async (t) => {
  const world = await makeHttpWorld(t, ["alpha"]);
  const id = newKnowledgeId();
  await seedVault(world.vaults.alpha!, [{
    path: knowledgePath("concept", id, "quagga"),
    content: knowledgeMarkdown({ id, title: "Quagga Manifold", type: "concept", sourceRefs: [], body: "The quagga manifold is a fixture." }),
  }]);
  const server = await startServerProcess(t, { home: world.home, port: world.port });

  const modernTypes = new Set<string>();
  const modern = connectClient(server.url, { modern: true, contentTypeLog: modernTypes });
  t.after(() => modern.close());
  const modernInit = (await modern.connect()) as { protocolVersion: string };
  assert.equal(modernInit.protocolVersion, "2026-07-28");
  const tools = await modern.client.listTools();
  assert.equal(tools.length, 12);
  assert.deepEqual(
    tools.map((tool: { name: string }) => tool.name).sort(),
    [
      "wiki_read_get", "wiki_read_search", "wiki_write_abandon", "wiki_write_allocate_id",
      "wiki_write_commit", "wiki_write_index", "wiki_write_ingest_next", "wiki_write_init",
      "wiki_write_lint", "wiki_write_stage_list", "wiki_write_stage_read", "wiki_write_stage_write",
    ],
  );
  const resource = await modern.client.readResource("wiki://libraries");
  const catalog = JSON.parse((resource.contents[0] as { text: string }).text);
  assert.deepEqual(catalog.libraries.map((item: { label: string }) => item.label), ["alpha"]);
  assert.match(catalog.trust_note, /no project-level authorization/i);

  const found = await modern.client.callTool("wiki_read_search", { vault_label: "alpha", query: "quagga manifold" });
  assert.match(textOf(found), /Quagga Manifold/);
  const read = await modern.client.callTool("wiki_read_get", { vault_label: "alpha", id });
  assert.match(textOf(read), /The quagga manifold is a fixture/);
  assert.ok(modernTypes.has("application/json"), `modern response types: ${[...modernTypes].join(",")}`);

  const legacyTypes = new Set<string>();
  const legacy = connectClient(server.url, { contentTypeLog: legacyTypes });
  t.after(() => legacy.close());
  const legacyInit = (await legacy.connect()) as { protocolVersion: string };
  assert.equal(legacyInit.protocolVersion, "2025-11-25");
  const legacyTools = await legacy.client.listTools();
  assert.equal(legacyTools.length, 12);
  const legacyFound = await legacy.client.callTool("wiki_read_search", { vault_label: "alpha", query: "quagga" });
  assert.match(textOf(legacyFound), /Quagga Manifold/);
  assert.ok(
    legacyTypes.has("text/event-stream"),
    `legacy client should receive an SSE streaming response: ${[...legacyTypes].join(",")}`,
  );
});

test("two clients interleave labels, runs and stage calls without cross-talk", async (t) => {
  const world = await makeHttpWorld(t, ["one-vault", "two-vault"]);
  for (const [label, text] of [["one-vault", "First"], ["two-vault", "Second"]] as const) {
    await mkdir(join(world.vaults[label]!, "inbox"), { recursive: true });
    await writeFile(join(world.vaults[label]!, "inbox", "doc.md"), `# ${text} document\n\nBody of ${text}.\n`, "utf8");
  }
  const server = await startServerProcess(t, { home: world.home, port: world.port });
  const a = connectClient(server.url, { modern: true });
  const b = connectClient(server.url, { modern: false });
  t.after(() => a.close());
  t.after(() => b.close());
  await a.connect();
  await b.connect();

  const [runA, runB] = await Promise.all([
    a.client.callTool("wiki_write_ingest_next", { vault_label: "one-vault" }),
    b.client.callTool("wiki_write_ingest_next", { vault_label: "two-vault" }),
  ]);
  const textA = textOf(runA);
  const textB = textOf(runB);
  assert.match(textA, /vault_label: one-vault/);
  assert.match(textB, /vault_label: two-vault/);
  const runIdA = /^run_id: (.+)$/m.exec(textA)?.[1];
  const runIdB = /^run_id: (.+)$/m.exec(textB)?.[1];
  assert.ok(runIdA && runIdB && runIdA !== runIdB);

  // A run id from one vault is rejected on the other vault.
  const crossed = await b.client.callTool("wiki_write_stage_list", { vault_label: "two-vault", run_id: runIdA });
  assert.equal(crossed.isError, true);
  assert.match(textOf(crossed), /unknown ingest run/);

  // Stage a map in each run concurrently with both labels and run ids.
  const [stagedA, stagedB] = await Promise.all([
    a.client.callTool("wiki_write_stage_write", {
      vault_label: "one-vault",
      run_id: runIdA,
      kind: "map",
      target: "AlphaMap",
      content: "# AlphaMap\n",
    }),
    b.client.callTool("wiki_write_stage_write", {
      vault_label: "two-vault",
      run_id: runIdB,
      kind: "map",
      target: "BetaMap",
      content: "# BetaMap\n",
    }),
  ]);
  assert.match(textOf(stagedA), /staged create maps\/AlphaMap\.md/);
  assert.match(textOf(stagedB), /staged create maps\/BetaMap\.md/);
  const listA = await b.client.callTool("wiki_write_stage_list", { vault_label: "one-vault", run_id: runIdA });
  assert.match(textOf(listA), /AlphaMap/);
  assert.doesNotMatch(textOf(listA), /BetaMap/);
  await a.client.callTool("wiki_write_abandon", { vault_label: "one-vault", run_id: runIdA });
  await b.client.callTool("wiki_write_abandon", { vault_label: "two-vault", run_id: runIdB });
});

test("concurrent ingest_next calls in one vault claim distinct runs", async (t) => {
  const world = await makeHttpWorld(t, ["shared-vault"]);
  const vault = world.vaults["shared-vault"]!;
  await mkdir(join(vault, "inbox"), { recursive: true });
  await writeFile(join(vault, "inbox", "one.md"), "# One\n\nFirst body.\n", "utf8");
  await writeFile(join(vault, "inbox", "two.md"), "# Two\n\nSecond body.\n", "utf8");
  const server = await startServerProcess(t, { home: world.home, port: world.port });
  const a = connectClient(server.url, { modern: true });
  const b = connectClient(server.url, { modern: true });
  t.after(() => a.close());
  t.after(() => b.close());
  await a.connect();
  await b.connect();
  const [r1, r2] = await Promise.all([
    a.client.callTool("wiki_write_ingest_next", { vault_label: "shared-vault" }),
    b.client.callTool("wiki_write_ingest_next", { vault_label: "shared-vault" }),
  ]);
  const t1 = textOf(r1);
  const t2 = textOf(r2);
  const id1 = /^run_id: (.+)$/m.exec(t1)?.[1];
  const id2 = /^run_id: (.+)$/m.exec(t2)?.[1];
  const input1 = /^input: (.+)$/m.exec(t1)?.[1];
  const input2 = /^input: (.+)$/m.exec(t2)?.[1];
  assert.ok(id1 && id2 && id1 !== id2, `${t1}\n---\n${t2}`);
  assert.ok(input1 && input2 && input1 !== input2, "two calls do not claim the same inbox file");
  await a.client.callTool("wiki_write_abandon", { vault_label: "shared-vault", run_id: id1 });
  await b.client.callTool("wiki_write_abandon", { vault_label: "shared-vault", run_id: id2 });
});

test("MCP init creates a vault and registry entry without writing server cwd or project files", async (t) => {
  const home = await makeHome(t);
  const port = await freePort();
  await writeRegistry(home, {}, port);
  const cwd = await tempDir(t, "pi-wiki-http-cwd-");
  const target = join(home, "new-vault");
  const _server = await startServerProcess(t, { home, port, cwd });
  const server = _server;
  const client = connectClient(server.url, { modern: true });
  t.after(() => client.close());
  await client.connect();
  const init = (vault_path: string) => client.client.callTool("wiki_write_init", { vault_label: "mcp-vault", vault_path });
  for (const status of ["created", "already-initialised"]) {
    const result = await init(target);
    assert.notEqual(result.isError, true, textOf(result));
    assert.match(textOf(result), /vault label: mcp-vault/);
    assert.ok(textOf(result).includes(`(${status})`));
    assert.match(textOf(result), /no project context/);
    assert.match(textOf(result), /verified: true/);
  }
  const conflict = await init(join(home, "other-vault"));
  assert.equal(conflict.isError, true);
  assert.match(textOf(conflict), /CONFLICT/);
  assert.equal(existsSync(join(target, ".wiki", "config.yaml")), true);
  assert.equal(existsSync(join(cwd, ".pi")), false);
  const registry = await readFile(join(home, ".pi", "pi-wiki.yaml"), "utf8");
  assert.match(registry, /mcp-vault/);
  const catalog = JSON.parse(((await client.client.readResource("wiki://libraries")).contents[0] as { text: string }).text);
  assert.ok(catalog.libraries.some((item: { label: string }) => item.label === "mcp-vault"));
});

test("a reconnecting client continues a run with its saved vault_label and run_id", async (t) => {
  const world = await makeHttpWorld(t, ["reconnect-vault"]);
  const vault = world.vaults["reconnect-vault"]!;
  await mkdir(join(vault, "inbox"), { recursive: true });
  await writeFile(join(vault, "inbox", "doc.md"), "# Reconnect\n\nBody.\n", "utf8");
  const server = await startServerProcess(t, { home: world.home, port: world.port });
  const first = connectClient(server.url, { modern: true });
  await first.connect();
  const opened = await first.client.callTool("wiki_write_ingest_next", { vault_label: "reconnect-vault" });
  const runId = /^run_id: (.+)$/m.exec(textOf(opened))?.[1];
  const sourceId = /^source_id: (.+)$/m.exec(textOf(opened))?.[1];
  assert.ok(runId && sourceId);
  await first.close();

  // The process remembers nothing about the closed client; only the saved pair continues the run.
  const second = connectClient(server.url, { modern: true });
  t.after(() => second.close());
  await second.connect();
  const listed = await second.client.callTool("wiki_write_stage_list", { vault_label: "reconnect-vault", run_id: runId });
  assert.match(textOf(listed), new RegExp(`run ${runId}`));
  const staged = await second.client.callTool("wiki_write_stage_write", {
    vault_label: "reconnect-vault",
    run_id: runId,
    kind: "map",
    target: "ReconnectMap",
    content: "# ReconnectMap\n",
  });
  assert.match(textOf(staged), /staged create maps\/ReconnectMap\.md/);
  const wrongVault = await second.client.callTool("wiki_write_stage_list", { vault_label: "other", run_id: runId });
  assert.equal(wrongVault.isError, true);
  const abandoned = await second.client.callTool("wiki_write_abandon", { vault_label: "reconnect-vault", run_id: runId });
  assert.match(textOf(abandoned), /abandoned run/);
  // The run is gone; repeating the old id does not resurrect or guess another run.
  const gone = await second.client.callTool("wiki_write_stage_list", { vault_label: "reconnect-vault", run_id: runId });
  assert.equal(gone.isError, true);
});

test("Host, Origin, path and size validation reject bad requests", async (t) => {
  const world = await makeHttpWorld(t, ["alpha"]);
  const server = await startServerProcess(t, { home: world.home, port: world.port });
  const badHost = await rawRequest(world.port, {
    headers: { Host: `evil.example:${world.port}` },
    body: "{}",
  });
  assert.equal(badHost.status, 403);
  const badOrigin = await rawRequest(world.port, {
    headers: { Host: `127.0.0.1:${world.port}`, Origin: "http://evil.example" },
    body: "{}",
  });
  assert.equal(badOrigin.status, 403);
  const wrongOriginPort = await rawRequest(world.port, {
    headers: { Host: `127.0.0.1:${world.port}`, Origin: `http://127.0.0.1:${world.port + 1}` },
    body: "{}",
  });
  assert.equal(wrongOriginPort.status, 403);
  const notFound = await rawRequest(world.port, {
    path: "/other",
    headers: { Host: `127.0.0.1:${world.port}` },
    body: "{}",
  });
  assert.equal(notFound.status, 404);
  const tooLarge = await rawRequest(world.port, {
    headers: { Host: `127.0.0.1:${world.port}`, "content-length": String(4 * 1024 * 1024 + 1) },
  });
  assert.equal(tooLarge.status, 413);
  await server.stop();
});

test("startup rejects old flags, old env, missing config, invalid config and an occupied port", async (t) => {
  const home = await makeHome(t);
  const port = await freePort();

  const oldFlag = spawnSyncStdout(process.execPath, [SERVE_HTTP, "--project", "/tmp/x"], home);
  assert.equal(oldFlag.status, 1);
  assert.match(oldFlag.stderr, /--project is no longer supported/);
  const oldLinked = spawnSyncStdout(process.execPath, [SERVE_HTTP, "--allow-linked"], home);
  assert.equal(oldLinked.status, 1);
  assert.match(oldLinked.stderr, /--allow-linked is no longer supported/);
  const oldEnv = spawnSyncStdout(process.execPath, [SERVE_HTTP], home, { PI_WIKI_ROOT: "/tmp/x" });
  assert.equal(oldEnv.status, 1);
  assert.match(oldEnv.stderr, /PI_WIKI_ROOT is no longer supported/);
  const missing = spawnSyncStdout(process.execPath, [SERVE_HTTP], home);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /pi-wiki\.yaml is missing/);

  await mkdir(join(home, ".pi"), { recursive: true });
  await writeFile(join(home, ".pi", "pi-wiki.yaml"), "version: 1\nvaults: [\n", "utf8");
  const invalid = spawnSyncStdout(process.execPath, [SERVE_HTTP], home);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /INVALID_CONFIG|invalid YAML/);

  await writeRegistry(home, {}, port);
  const first = await startServerProcess(t, { home, port });
  const occupied = spawnSyncStdout(process.execPath, [SERVE_HTTP], home);
  assert.equal(occupied.status, 1);
  assert.match(occupied.stderr, new RegExp(`port ${port} is already in use`));
  await first.stop();
});

test("shutdown stops accepting requests and waits for an in-flight operation", async (t) => {
  const port = await freePort();
  let releaseSearch!: () => void;
  let completed = false;
  const searchGate = new Promise<void>((resolveGate) => { releaseSearch = resolveGate; });
  const fake = {
    async search() {
      await searchGate;
      completed = true;
      return {
        query: "q", hits: [], context: { text: "done", used: [], missing: [], truncated: [] },
        reports: [], issues: [], labels: ["v"], notices: [], ambiguities: [],
      };
    },
    async listLibraries() {
      return { libraries: [], scope: "global", issues: [], notices: [] };
    },
    close() {},
  } as unknown as WikiCore;
  const running = await startHttpServer({ core: fake, port });
  const client = connectClient(running.url, { modern: true });
  t.after(() => client.close());
  await client.connect();
  const call = client.client.callTool("wiki_read_search", { vault_label: "v", query: "q" }).catch(() => undefined);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
  let closed = false;
  const closing = running.close().then(() => { closed = true; });
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 80));
  assert.equal(closed, false, "close waits for the active request");
  releaseSearch();
  await Promise.all([call, closing]);
  assert.equal(completed, true);
  assert.equal(closed, true);
});

test("a client abort does not cancel work already handed to Core", async (t) => {
  const port = await freePort();
  let releaseSearch!: () => void;
  let completed = false;
  const gate = new Promise<void>((resolveGate) => { releaseSearch = resolveGate; });
  const fake = {
    async search() {
      await gate;
      completed = true;
      return {
        query: "q", hits: [], context: { text: "done", used: [], missing: [], truncated: [] },
        reports: [], issues: [], labels: ["v"], notices: [], ambiguities: [],
      };
    },
    async listLibraries() {
      return { libraries: [], scope: "global", issues: [], notices: [] };
    },
    close() {},
  } as unknown as WikiCore;
  const running = await startHttpServer({ core: fake, port });
  t.after(() => running.close().catch(() => undefined));
  const client = connectClient(running.url, { modern: true });
  t.after(() => client.close());
  await client.connect();
  const controller = new AbortController();
  const call = client.client.callTool("wiki_read_search", { vault_label: "v", query: "q" }, { signal: controller.signal })
    .catch(() => undefined);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 80));
  controller.abort();
  releaseSearch();
  await call;
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 80));
  assert.equal(completed, true, "Core work continues after the client disconnects");
});

function spawnSyncStdout(
  command: string,
  args: string[],
  home: string,
  env: NodeJS.ProcessEnv = {},
): { status: number | null; stdout: string; stderr: string } {
  return spawnSyncRaw(command, args, { ...process.env, HOME: home, ...env });
}

function spawnSyncRaw(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, { cwd: PACKAGE_ROOT, env, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

