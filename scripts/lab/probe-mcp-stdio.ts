#!/usr/bin/env node
/**
 * Decision probe: does the real wire work, and does an ingest run survive the
 * client that opened it?
 *
 * It drives both servers the way Pi will: a `@earendil-works/pi-mcp` client over
 * a stdio transport, in a child process. Nothing in this file calls the core.
 * Two claims are on trial.
 *
 *   1. `listTools`, `readResource` and `callTool` answer over stdio, with the
 *      capability-prefixed names and `readOnlyHint` a client can filter on.
 *   2. A run opened by one process is visible to the next one. The write server
 *      holds `activeRunId` in memory; `IngestService.resolveRunId` falls back to
 *      the newest run on disk, and this shows which of those a reconnecting
 *      client actually gets.
 *
 *   node scripts/lab/probe-mcp-stdio.ts
 */
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { McpClient, StdioTransport, createMcpToolName } from "@earendil-works/pi-mcp";
import { PACKAGE_ROOT } from "../../core/bootstrap/config.ts";
import { knowledgePath, newKnowledgeId, newSourceId } from "../../core/domain/identity.ts";
import { knowledgeMarkdown, seedVault } from "../../test/helpers/vault.ts";

const failures: string[] = [];

function check(ok: boolean, message: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${message}`);
  if (!ok) failures.push(message);
}

const home = await mkdtemp(join(tmpdir(), "pi-wiki-mcp-stdio-"));
const project = join(home, "project");
await mkdir(join(project, ".wiki"), { recursive: true });
await writeFile(join(project, ".wiki", "config.yaml"), "schema:\n  version: 1\n", "utf8");

const sourceRef = newSourceId();
const noteId = newKnowledgeId();
await seedVault(project, [
  {
    path: knowledgePath("concept", noteId),
    content: knowledgeMarkdown({
      id: noteId,
      type: "concept",
      title: "Retrograde Quagga Manifold",
      summary: "A probe fixture note about quagga manifolds.",
      sourceRefs: [sourceRef],
      body: "The retrograde quagga manifold is the fixture this probe greps for.",
    }),
  },
]);
await mkdir(join(project, "inbox"), { recursive: true });
await writeFile(
  join(project, "inbox", "probe-paper.txt"),
  "Retrograde quagga manifolds, a probe inbox document.\n",
  "utf8",
);

async function connect(entry: string): Promise<McpClient> {
  const transport = new StdioTransport({
    command: process.execPath,
    args: [join(PACKAGE_ROOT, entry), "--project", project],
    cwd: PACKAGE_ROOT,
    stderr: "pipe",
  });
  const client = new McpClient({ name: "pi-wiki-probe", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

// ------------------------------------------------------------- protocol mode
// What each client shape sees. `auto` is the client's default: it sends
// `initialize` and stays on the earlier revision unless the server rejects it.
// `2026-07-28` is the stateless revision the server is built for.
async function negotiated(mode: "auto" | "2026-07-28"): Promise<string> {
  const transport = new StdioTransport({
    command: process.execPath,
    args: [join(PACKAGE_ROOT, "mcp/serve-read.ts"), "--project", project],
    cwd: PACKAGE_ROOT,
    stderr: "pipe",
  });
  const client = new McpClient({
    name: "pi-wiki-probe",
    version: "0.0.0",
    ...(mode === "auto" ? {} : { protocol: mode }),
  });
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    return `${mode}: protocol=${client.protocolVersion ?? "none"} tools=${tools.length}`;
  } finally {
    await client.close();
  }
}

const auto = await negotiated("auto");
const stateless = await negotiated("2026-07-28");
console.log(`      ${auto}`);
console.log(`      ${stateless}`);
check(stateless.endsWith("tools=2"), "the stateless 2026-07-28 client lists both read tools");

// ------------------------------------------------------------------ read server
const read = await connect("mcp/serve-read.ts");
const readTools = await read.listTools();
check(readTools.length === 2, `read server lists ${readTools.length} tools`);
check(
  readTools.every((tool) => tool.name.startsWith("wiki_read_")),
  `read tool names carry the prefix: ${readTools.map((tool) => tool.name).join(", ")}`,
);
check(
  readTools.every((tool) => tool.annotations?.readOnlyHint === true),
  "every read tool advertises readOnlyHint",
);
check(
  readTools.every((tool) => (tool.inputSchema as { type?: string }).type === "object"),
  "input schemas arrive as JSON Schema objects",
);

const resources = await read.listResources();
check(
  resources.some((resource) => resource.uri === "wiki://libraries"),
  `wiki://libraries is listed (${resources.map((resource) => resource.uri).join(", ")})`,
);
const catalog = await read.readResource("wiki://libraries");
const catalogText = (catalog.contents[0] as { text?: string } | undefined)?.text ?? "";
check(catalogText.includes('"local"'), "wiki://libraries names the project vault");

const hit = await read.callTool("wiki_read_search", { query: "retrograde quagga manifold", top_k: 5 });
const hitText = (hit.content[0] as { text?: string } | undefined)?.text ?? "";
check(hitText.includes("Retrograde Quagga Manifold"), "wiki_read_search answers from the fixture vault");
check(hit.isError !== true, "wiki_read_search does not report an error");

// A bad argument must be rejected by the SDK's validator, not reach the handler.
const rejected = await read.callTool("wiki_read_search", { query: 42 });
check(rejected.isError === true, "a schema violation comes back as an error result");
await read.close();

// ----------------------------------------------------------------- write server
const write = await connect("mcp/serve-write.ts");
const writeTools = await write.listTools();
check(writeTools.length === 10, `write server lists ${writeTools.length} tools`);
check(
  writeTools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name).sort().join(",") ===
    "wiki_write_lint,wiki_write_stage_list,wiki_write_stage_read",
  "only lint and the two stage readers advertise readOnlyHint",
);
console.log(
  `      pi would name these ${createMcpToolName("pi-wiki-read", "wiki_read_search")} and ${createMcpToolName(
    "pi-wiki-write",
    "wiki_write_commit",
  )}`,
);

const prepared = await write.callTool("wiki_write_ingest_next", {});
const preparedText = (prepared.content[0] as { text?: string } | undefined)?.text ?? "";
const runId = /run_id: (\S+)/.exec(preparedText)?.[1];
check(Boolean(runId), `wiki_write_ingest_next opened a run (${runId ?? "none"})`);
check(prepared.isError !== true, "opening a run is not an error");
check(preparedText.includes("staging:"), "the reply names the staging directory");
await write.close();

// A different process, no shared memory: does the run survive?
const rejoined = await connect("mcp/serve-write.ts");
const listed = await rejoined.callTool("wiki_write_stage_list", {});
const listedText = (listed.content[0] as { text?: string } | undefined)?.text ?? "";
check(
  runId !== undefined && listedText.includes(runId),
  "a fresh process sees the run the previous one opened",
);
check(!listedText.startsWith("done"), "the session did not silently restart");
await rejoined.close();

console.log(`\nfixture left at ${project}`);
await rm(home, { recursive: true, force: true });
console.log(failures.length === 0 ? "wire and session hold" : `${failures.length} violated`);
process.exit(failures.length === 0 ? 0 : 1);
