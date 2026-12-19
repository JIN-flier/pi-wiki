import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { createServices } from "../core/bootstrap/create-services.ts";
import { makeVault, sourceMarkdown } from "./helpers/vault.ts";

const input = "Original input\n";
const before = "before\r\n";

async function prepare(t: TestContext, keep = false) {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const { root } = vault;
  const config = `paths:\n  transactions: .wiki/history\ningest:\n  keep_transactions: ${keep}\n`;
  await writeFile(join(root, ".wiki/config.yaml"), config);
  const services = await createServices({ root });
  t.after(() => services.close());
  const ingest = services.ingestService;
  const inbox = await vault.writeInbox("paper.txt", input);
  const run = await ingest.prepareNext();
  assert.equal(run.kind, "prepared");
  const id = run.run_id;
  const note = await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      title: "Narwhal",
      id: run.source_id,
      originalFile: run.input_original_name,
      sha256: run.input_sha256,
    }),
  }, id);
  const index = join(root, "index.md");
  await writeFile(index, before);
  await ingest.stage({ kind: "index", action: "update", content: "after\n" }, id);
  const workspace = await services.openWorkspace(id);
  assert.ok(workspace);
  const staged = join(workspace.runDir, note.staged_path);
  const original = join(root, dirname(note.target), "paper.txt");
  const backup = join(root, ".wiki/history", id, "backups/index.md");
  const journal = join(services.journal.runDir(id), "journal.json");
  async function interrupt() {
    const save = services.manifest.save;
    services.manifest.save = async () => { throw new Error("manifest unavailable"); };
    const result = await ingest.commit(id);
    services.manifest.save = save;
    assert.equal(result.status, "committing", JSON.stringify(result));
    assert.equal(await readFile(original, "utf8"), input);
    assert.equal(await readFile(index, "utf8"), "after\n");
  }
  return { search: vault.search, services, root, id, ingest, inbox, staged, index, original, backup, journal, interrupt };
}

test("repeated publication failures preserve the first backup and rollback restores bytes", async (t) => {
  const { services, id, ingest, inbox, staged, index, original, backup, interrupt } = await prepare(t);
  await interrupt();
  const save = services.manifest.save;
  services.manifest.save = async () => { throw new Error("still unavailable"); };
  for (let retry = 0; retry < 2; retry++) {
    const report = await ingest.recover();
    assert.equal(await readFile(backup, "utf8"), before);
    assert.equal(report.errors[0]?.run_id, id);
  }
  services.manifest.save = save;
  await rm(staged);
  assert.deepEqual((await ingest.recover()).rolled_back, [id]);
  assert.equal(await readFile(index, "utf8"), before);
  await assert.rejects(readFile(original), { code: "ENOENT" });
  assert.equal(await readFile(inbox, "utf8"), input);
  await assert.rejects(readFile(backup), { code: "ENOENT" });
  assert.deepEqual((await ingest.recover()).rolled_back, []);
  assert.equal(await readFile(index, "utf8"), before);
});

for (const contents of [Buffer.from(input), Buffer.from([0, 255, 32])]) {
  const kind = contents.equals(Buffer.from(input)) ? "identical" : "different";
  test(`rollback preserves an existing original with ${kind} bytes`, async (t) => {
    const { original, staged, id, ingest, interrupt } = await prepare(t);
    await mkdir(dirname(original), { recursive: true });
    await writeFile(original, contents);
    await interrupt();
    await rm(staged);
    assert.deepEqual((await ingest.recover()).rolled_back, [id]);
    assert.deepEqual(await readFile(original), contents);
  });
}

for (const failure of ["remove", "backup", "restore", "external edit"]) {
  test(`rollback reports ${failure} failure and remains retryable`, async (t) => {
    const { services, id, ingest, staged, index, backup, interrupt } = await prepare(t);
    await interrupt();
    await rm(staged);
    const { vault } = services;
    const { remove, publish } = vault;
    if (failure === "remove") vault.remove = async () => { throw new Error("delete failed"); };
    if (failure === "backup") await rm(backup);
    if (failure === "restore") vault.publish = async () => { throw new Error("write failed"); };
    if (failure === "external edit") await writeFile(index, "my edit");
    const report = await ingest.recover();
    assert.deepEqual(report.rolled_back, []);
    assert.equal(report.errors[0]?.run_id, id);
    assert.match(report.errors[0]!.error, failure === "remove" ? /sources\/.*delete failed/ : /index.md/);
    assert.ok(await services.journal.read(id));
    if (failure === "external edit") {
      assert.equal(await readFile(index, "utf8"), "my edit");
      await writeFile(index, "after\n");
    }
    vault.remove = remove;
    vault.publish = publish;
    if (failure === "backup") await writeFile(backup, before);
    assert.deepEqual((await ingest.recover()).rolled_back, [id]);
    assert.equal(await readFile(index, "utf8"), before);
  });
}

test("a failed final journal write leaves rollback retryable even if the candidate returns", async (t) => {
  const { services, id, staged, index, backup, ingest, interrupt } = await prepare(t);
  await interrupt();
  const candidate = await readFile(staged);
  await rm(staged);
  const save = services.journal.save.bind(services.journal);
  services.journal.save = async (journal) => {
    if (journal.status === "rolled_back") throw new Error("final write failed");
    return save(journal);
  };
  const report = await ingest.recover();
  assert.deepEqual(report.rolled_back, []);
  assert.match(report.errors[0]!.error, /final write failed/);
  assert.equal(await readFile(backup, "utf8"), before);
  assert.equal(await readFile(index, "utf8"), before);
  await assert.rejects(ingest.abandon(id));
  services.journal.save = save;
  await writeFile(staged, candidate);
  assert.deepEqual((await ingest.recover()).rolled_back, [id]);
  assert.equal(await readFile(index, "utf8"), before);
});

for (const [entries, field] of [
  ["steps", "sha256"],
  ["steps", "before_sha256"],
  ["originals", "before_sha256"],
] as const) {
  test(`recovery rejects missing ${entries}.${field} before touching files`, async (t) => {
    const { id, journal, index, backup, ingest, interrupt } = await prepare(t);
    await interrupt();
    const damaged = JSON.parse(await readFile(journal, "utf8"));
    delete damaged[entries][0][field];
    const bytes = JSON.stringify(damaged);
    await writeFile(journal, bytes);
    await writeFile(index, "my work");
    const report = await ingest.recover();
    assert.deepEqual(report.completed, []);
    assert.deepEqual(report.rolled_back, []);
    assert.equal(report.errors[0]?.run_id, id);
    assert.match(report.errors[0]!.error, /Invalid transaction journal/);
    assert.equal(await readFile(journal, "utf8"), bytes);
    assert.equal(await readFile(index, "utf8"), "my work");
    assert.equal(await readFile(backup, "utf8"), before);
  });
}

test("missing and malformed journals are reported beside a healthy recovery", async (t) => {
  const { services, id, ingest, journal, backup, staged, interrupt } = await prepare(t);
  await interrupt();
  const healthy = await readFile(journal);
  await writeFile(journal, "{");
  const report = await ingest.recover();
  assert.equal(report.errors[0]?.run_id, id);
  await assert.rejects(ingest.plan(), new RegExp(id));
  assert.equal(await readFile(backup, "utf8"), before);
  assert.ok(await readFile(staged));
  const parsed = JSON.parse(healthy.toString());
  for (const damage of [{ steps: [] }, { originals: [] }, { input_sha256: [parsed.input_sha256] }]) {
    await writeFile(journal, JSON.stringify({ ...parsed, ...damage }));
    const bad = await ingest.recover();
    assert.deepEqual(bad.completed, []);
    assert.equal(bad.errors[0]?.run_id, id);
    assert.ok(await readFile(staged));
    assert.equal(await readFile(backup, "utf8"), before);
  }
  await writeFile(journal, healthy);
  await mkdir(services.journal.runDir("missing"));
  await mkdir(services.journal.runDir("malformed"));
  await writeFile(join(services.journal.runDir("malformed"), "journal.json"), "{}");
  const next = await ingest.recover();
  assert.deepEqual(next.completed, [id]);
  assert.deepEqual(next.errors.map(e => e.run_id).sort(), ["malformed", "missing"]);
});

test("a changed inbox file cannot be published after the initial hash check", async (t) => {
  const { inbox, services, id, ingest, original, index } = await prepare(t);
  const copy = services.vault.copyIntoVault.bind(services.vault);
  services.vault.copyIntoVault = async (from, to, options) => {
    if (from === inbox) await writeFile(inbox, "new bytes");
    return copy(from, to, options);
  };
  const result = await ingest.commit(id);
  assert.equal(result.ok, false);
  await assert.rejects(readFile(original), { code: "ENOENT" });
  assert.deepEqual((await ingest.recover()).rolled_back, [id]);
  assert.equal(await readFile(index, "utf8"), before);
  assert.equal(await readFile(inbox, "utf8"), "new bytes");
});

for (const keep of [true, false]) {
  test(`successful commit and recovery respect keep_transactions=${keep}`, async (t) => {
    const { id, ingest, services, backup } = await prepare(t, keep);
    assert.equal((await ingest.commit(id)).status, "committed");
    await ingest.recover();
    assert.equal(Boolean(await services.journal.read(id)), keep);
    if (keep) assert.equal(await readFile(backup, "utf8"), before);
    else await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  for (const recovered of [true, false]) {
    test(`index retry survives restart with keep=${keep}, recovered=${recovered}`, async (t) => {
      const { search, root, services, id, ingest, inbox, interrupt, original } = await prepare(t, keep);
      services.indexService.sync = async () => { throw new Error("offline"); };
      if (recovered) {
        await interrupt();
        if (keep) await rm(inbox);
        else await writeFile(inbox, "new input");
        assert.deepEqual((await ingest.recover()).completed, [id]);
      } else {
        assert.equal((await ingest.commit(id)).status, "index_pending");
      }
      assert.equal(await readFile(original, "utf8"), input);
      assert.equal((await ingest.status(id)).status, "index_pending");
      const reopened = await createServices({ root });
      try {
        assert.deepEqual((await reopened.ingestService.recover()).index_retried, [id]);
        const query = await search("Narwhal");
        assert.ok(query.hits.some(hit => hit.retrievedBy.includes("bm25")));
        assert.deepEqual(await reopened.listRuns(), []);
        assert.equal(Boolean(await reopened.journal.read(id)), keep);
        assert.deepEqual((await reopened.ingestService.recover()).index_retried, []);
        assert.equal((await reopened.lintService.lint({ scope: "vault" })).ok, true);
      } finally {
        reopened.close();
      }
    });
  }
}
