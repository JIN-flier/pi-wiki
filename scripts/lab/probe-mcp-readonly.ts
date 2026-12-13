#!/usr/bin/env node
/**
 * Decision probe: can the read capability touch a vault it does not own, and
 * can a write tool reach past the project it was started for?
 *
 * It builds two real vaults, links the second into the first through
 * `.pi/pi-wiki.json`, then hashes every file in the linked vault before and
 * after a federated query and after every write tool has been called. The
 * index, its `-wal` and `-shm` sidecars are part of the hash, because a reader
 * that opens them read-write would show up there and nowhere else.
 *
 * Throwaway: the real guarantee is that `mcp/federation.ts` imports nothing
 * that can write. This settles the claim on the wire.
 *
 *   node scripts/lab/probe-mcp-readonly.ts
 *
 * Prints one line per case and exits non-zero when a guarantee is violated.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, mkdir, writeFile, rm, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ReadSide } from "../../mcp/federation.ts";
import { readTools } from "../../mcp/tools/read.ts";
import { writeTools } from "../../mcp/tools/write.ts";
import { createServices } from "../../core/bootstrap/create-services.ts";
import { seedVault, knowledgeMarkdown } from "../../test/helpers/vault.ts";
import { knowledgePath, newKnowledgeId, newSourceId } from "../../core/domain/identity.ts";

const failures: string[] = [];

function check(ok: boolean, message: string): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${message}`);
  if (!ok) failures.push(message);
}

/** Every file under `root`: relative path, size and content. Includes `.wiki/*.db*`. */
async function treeHash(root: string): Promise<{ hash: string; files: string[] }> {
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.push(path.slice(root.length + 1));
    }
  }
  await walk(root);
  files.sort();
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(`${file}\u0000`);
    hash.update(await readFile(join(root, file)));
  }
  return { hash: hash.digest("hex"), files };
}

/** Knowledge ids are `kn-<uuidv7>`; a hand-written id parses to nothing. */
const sourceRef = newSourceId();
const linkedId = newKnowledgeId();
const localId = newKnowledgeId();
const NOTE = knowledgeMarkdown({
  id: linkedId,
  type: "concept",
  title: "Linked Only Zebra",
  summary: "A subject only the linked vault covers.",
  sourceRefs: [sourceRef],
  body: "Linked Only Zebra explains the retrograde quagga manifold.",
});

const home = await mkdtemp(join(tmpdir(), "pi-wiki-mcp-probe-"));
const project = join(home, "project");
const linked = join(home, "linked");

// Two real vaults. The linked one holds a subject the project vault does not.
// `.wiki/config.yaml` is what makes a directory a vault a reader will open.
async function makeRoot(dir: string): Promise<void> {
  await mkdir(join(dir, ".wiki"), { recursive: true });
  await writeFile(join(dir, ".wiki", "config.yaml"), "schema:\n  version: 1\n", "utf8");
}
await makeRoot(project);
await makeRoot(linked);

await seedVault(linked, [{ path: knowledgePath("concept", linkedId), content: NOTE }]);
await seedVault(project, [
  {
    path: knowledgePath("concept", localId),
    content: knowledgeMarkdown({
      id: localId,
      type: "concept",
      title: "Local Scheduling",
      summary: "The local vault covers scheduling.",
      sourceRefs: [sourceRef],
      body: "The local vault covers scheduling.",
    }),
  },
]);
await mkdir(join(project, ".pi"), { recursive: true });
await writeFile(
  join(project, ".pi", "pi-wiki.json"),
  JSON.stringify({ libraries: [{ path: linked, label: "linked" }] }, null, 2),
  "utf8",
);

const before = await treeHash(linked);
const sidecarsBefore = before.files.filter((f) => f.includes("index.db"));
check(sidecarsBefore.length > 0, `linked index sidecars present: ${sidecarsBefore.join(", ")}`);

// ---------------------------------------------------------------- read path
const side = new ReadSide();
const scope = await side.open(project);
check(scope.libraries.linked.length === 1, "pi-wiki.json link resolved (1 linked vault)");
check(scope.containers.length === 2, "two read-only containers opened, local + linked");

const search = readTools(project, side).find((tool) => tool.name === "wiki_read_search");
if (!search) throw new Error("wiki_read_search is missing");
const answer = await search.run({ query: "retrograde quagga manifold", top_k: 5 });
check(
  answer.text.includes("Linked Only Zebra"),
  "federated search answered from the linked vault",
);

const afterRead = await treeHash(linked);
check(afterRead.hash === before.hash, "linked vault byte-identical after a read");
check(
  afterRead.files.length === before.files.length,
  `no files created in the linked vault (${before.files.length} before, ${afterRead.files.length} after)`,
);

// --------------------------------------------------------------- write path
// The write capability is built for `project` only. Every tool is called with
// arguments a confused client might pass, including the linked root.
const services = await createServices({ cwd: project });
const tools = writeTools(project, async () => services);
// The write server carries three tools that only read. Their `mutates: false` is
// what lets a client sort them out; anything else there must mutate.
const READ_ONLY_ON_WRITE = ["wiki_write_lint", "wiki_write_stage_read", "wiki_write_stage_list"];
check(
  JSON.stringify(tools.filter((tool) => !tool.mutates).map((tool) => tool.name).sort()) ===
    JSON.stringify([...READ_ONLY_ON_WRITE].sort()),
  `only ${READ_ONLY_ON_WRITE.join(", ")} report mutates: false`,
);
for (const tool of tools.filter((spec) => spec.name.startsWith("wiki_read_"))) {
  check(tool.mutates === false, `${tool.name} is read-only on the read server`);
}

const pathish = tools.filter((tool) => {
  const props = (tool.input as { properties?: Record<string, unknown> }).properties ?? {};
  return Object.keys(props).some((key) => /root|project|vault|dir/i.test(key));
});
check(
  pathish.length === 0,
  `no write tool accepts a filesystem root (${pathish.map((tool) => tool.name).join(", ") || "none"})`,
);

for (const tool of tools) {
  try {
    await tool.run({ path: linked, project: linked, root: linked, target: linked });
  } catch {
    // A throw is the expected answer for most of these; the claim is about bytes.
  }
}
const afterWrites = await treeHash(linked);
check(afterWrites.hash === before.hash, "linked vault byte-identical after every write tool ran");
check(
  afterWrites.files.length === before.files.length,
  "no files created in the linked vault by the write tools",
);

// `init` must still refuse a directory that already holds a vault.
const init = tools.find((tool) => tool.name === "wiki_write_init");
if (init) {
  const outcome = await init.run({}).catch((error: unknown) => ({
    text: `threw: ${error instanceof Error ? error.message : String(error)}`,
    isError: true,
  }));
  check(outcome.isError === true, "wiki_write_init refuses a non-empty project directory");
}

services.close();
side.closeAll();
await rm(home, { recursive: true, force: true });

console.log(failures.length === 0 ? "\nall guarantees hold" : `\n${failures.length} violated`);
process.exit(failures.length === 0 ? 0 : 1);
