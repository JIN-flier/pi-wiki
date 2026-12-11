import assert from "node:assert/strict";
import { test } from "node:test";
import { planIngest } from "../core/domain/ingest-queue.ts";
import type { PlanIngestInput, QueueVerdict } from "../core/domain/ingest-queue.ts";
import { makeVault, sourceMarkdown } from "./helpers/vault.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

interface Case {
  name: string;
  input: Partial<PlanIngestInput> & Pick<PlanIngestInput, "inbox">;
  expected: {
    kinds: QueueVerdict["kind"][];
    next?: string;
    remaining?: number;
    pending: number;
    already_ingested: number;
    quarantined: number;
    unreadable?: number;
  };
}

const CASES: Case[] = [
  {
    name: "an empty inbox has nothing to offer",
    input: { inbox: [] },
    expected: { kinds: [], next: undefined, pending: 0, already_ingested: 0, quarantined: 0 },
  },
  {
    name: "every new file is pending, in inbox order",
    input: {
      inbox: [
        { path: "/vault/inbox/a.md", sha256: A },
        { path: "/vault/inbox/b.md", sha256: B },
      ],
    },
    expected: {
      kinds: ["ingest", "ingest"],
      next: "/vault/inbox/a.md",
      remaining: 1,
      pending: 2,
      already_ingested: 0,
      quarantined: 0,
    },
  },
  {
    name: "an ingested file at the head does not hide the rest of the inbox",
    input: {
      inbox: [
        { path: "/vault/inbox/a.md", sha256: A },
        { path: "/vault/inbox/b.md", sha256: B },
      ],
      ingested: new Set([A]),
    },
    expected: {
      kinds: ["already-ingested", "ingest"],
      next: "/vault/inbox/b.md",
      remaining: 0,
      pending: 1,
      already_ingested: 1,
      quarantined: 0,
    },
  },
  {
    name: "the same bytes under two names are one document",
    input: {
      inbox: [
        { path: "/vault/inbox/a-good.md", sha256: A },
        { path: "/vault/inbox/a-copy.md", sha256: A },
      ],
      ingested: new Set([A]),
    },
    expected: {
      kinds: ["already-ingested", "already-ingested"],
      next: undefined,
      pending: 0,
      already_ingested: 2,
      quarantined: 0,
    },
  },
  {
    name: "a quarantined file blocks only itself",
    input: {
      inbox: [
        { path: "/vault/inbox/a.md", sha256: A },
        { path: "/vault/inbox/b.md", sha256: B },
        { path: "/vault/inbox/c.md", sha256: C },
      ],
      ledger: { [A]: { attempts: 2, status: "quarantined", last_error: "lint failed" } },
      maxAttempts: 2,
    },
    expected: {
      kinds: ["quarantined", "ingest", "ingest"],
      next: "/vault/inbox/b.md",
      remaining: 1,
      pending: 2,
      already_ingested: 0,
      quarantined: 1,
    },
  },
  {
    name: "a file that cannot be read is reported, and does not hide the next file",
    input: {
      inbox: [
        { path: "/vault/inbox/locked.pdf", error: "EACCES: permission denied" },
        { path: "/vault/inbox/b.md", sha256: B },
      ],
    },
    expected: {
      kinds: ["unreadable", "ingest"],
      next: "/vault/inbox/b.md",
      remaining: 0,
      pending: 1,
      already_ingested: 0,
      quarantined: 0,
      unreadable: 1,
    },
  },
  {
    name: "an unreadable file is never offered as work",
    input: { inbox: [{ path: "/vault/inbox/locked.pdf", error: "EACCES: permission denied" }] },
    expected: {
      kinds: ["unreadable"],
      next: undefined,
      pending: 0,
      already_ingested: 0,
      quarantined: 0,
      unreadable: 1,
    },
  },
  {
    name: "a failed file below the limit is still offered",
    input: {
      inbox: [{ path: "/vault/inbox/a.md", sha256: A }],
      ledger: { [A]: { attempts: 1, status: "failed", last_error: "input document changed after prepare" } },
      maxAttempts: 2,
    },
    expected: {
      kinds: ["ingest"],
      next: "/vault/inbox/a.md",
      remaining: 0,
      pending: 1,
      already_ingested: 0,
      quarantined: 0,
    },
  },
  {
    name: "an open run makes the file a stale run, and is still next",
    input: {
      inbox: [
        { path: "/vault/inbox/a.md", sha256: A },
        { path: "/vault/inbox/b.md", sha256: B },
      ],
      openRuns: [{ run_id: "run-a", input_sha256: B }],
    },
    expected: {
      kinds: ["ingest", "stale-run"],
      next: "/vault/inbox/a.md",
      remaining: 1,
      pending: 1,
      already_ingested: 0,
      quarantined: 0,
    },
  },
  {
    name: "an open run wins over nothing, but an ingested file wins over the run",
    input: {
      inbox: [{ path: "/vault/inbox/a.md", sha256: A }],
      ingested: new Set([A]),
      openRuns: [{ run_id: "run-a", input_sha256: A }],
    },
    expected: {
      kinds: ["already-ingested"],
      next: undefined,
      pending: 0,
      already_ingested: 1,
      quarantined: 0,
    },
  },
];

for (const testCase of CASES) {
  test(`planIngest: ${testCase.name}`, () => {
    const plan = planIngest({
      inbox: testCase.input.inbox,
      ingested: testCase.input.ingested ?? new Set<string>(),
      ledger: testCase.input.ledger ?? {},
      openRuns: testCase.input.openRuns ?? [],
      maxAttempts: testCase.input.maxAttempts ?? 2,
    });

    assert.deepEqual(
      plan.verdicts.map((verdict) => verdict.kind),
      testCase.expected.kinds,
    );
    assert.equal(plan.next?.path, testCase.expected.next);
    assert.equal(plan.next?.remaining, testCase.expected.remaining);
    assert.equal(plan.pending, testCase.expected.pending);
    assert.equal(plan.already_ingested, testCase.expected.already_ingested);
    assert.equal(plan.quarantined, testCase.expected.quarantined);
    assert.equal(plan.unreadable, testCase.expected.unreadable ?? 0);
  });
}

test("a stale run is offered next, then replaced by exactly one fresh run", async (t) => {
  const vault = await makeVault();
  t.after(() => vault.cleanup());
  const ingest = vault.services.ingestService;

  const content = "# Stale run\n\nBody of a document whose run was left open.\n";
  await vault.writeInbox("stale.md", content);

  const first = await ingest.prepareNext();
  assert.equal(first.kind, "prepared");
  if (first.kind !== "prepared") return;
  assert.equal(first.remaining, 0);

  const plan = await ingest.plan();
  assert.deepEqual(
    plan.verdicts.map((verdict) => verdict.kind),
    ["stale-run"],
  );
  assert.equal(plan.next?.path, first.input_path);

  const second = await ingest.prepareNext();
  assert.equal(second.kind, "prepared");
  if (second.kind !== "prepared") return;
  assert.notEqual(second.run_id, first.run_id);

  // At most one run per document: the abandoned run's staging is gone.
  assert.deepEqual(await vault.services.listRuns(), [second.run_id]);
  assert.equal((await ingest.status(second.run_id)).status, "prepared");
  await assert.rejects(async () => ingest.status(first.run_id), /unknown ingest run/);

  await ingest.stage({
    kind: "source",
    action: "create",
    content: sourceMarkdown({
      id: second.source_id,
      sha256: second.input_sha256,
      originalFile: second.input_original_name,
    }),
  });
  assert.equal((await ingest.commit(second.run_id)).ok, true);
  assert.deepEqual(await vault.services.listRuns(), []);
});
