#!/usr/bin/env node
/**
 * Lab bench: what does answering across vaults cost, and who gets to speak?
 *
 * It builds three vaults with a known overlap — one big, one medium, one small
 * that holds three subjects the others do not — and asks a fixed set of
 * questions. Every fusion strategy is run against both duplicate policies over
 * the same containers, so the only thing that changes between rows is the
 * strategy.
 *
 * It answers four questions a reader would otherwise guess at:
 *   - how much slower is a cross-vault query, and how heavy is one snapshot?
 *   - which strategy lets the smallest library be heard?
 *   - does fusing lose the answer a single vault would have given?
 *   - how stale can a linked index be before Markdown saves it?
 *
 * Deterministic apart from timing: fixed corpus, fixed ids, fixed questions, no
 * model. Rerun it and the numbers move only by measurement noise.
 *
 *   node scripts/lab/multi-vault-bench.ts
 *
 * Vaults are rebuilt under `<tmp>/pi-wiki-lab/<pid>` on every run and left in
 * place so a reviewer can open them.
 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { initialiseVault } from "../../core/application/init-service.ts";
import { ContextBuilder } from "../../core/application/context-builder.ts";
import { FederatedQueryService } from "../../core/application/federated-query-service.ts";
import { FederatedEntityResolver } from "../../core/adapters/markdown/federated-entity-resolver.ts";
import { createLibraryFusion } from "../../core/adapters/retrieval/library-fusion.ts";
import { RrfFusion } from "../../core/adapters/retrieval/rrf-fusion.ts";
import type {
  LibraryFusion,
  LibraryFusionName,
  LibraryFusionOptions,
  LibraryList,
} from "../../core/ports/library-fusion.ts";
import { TEMPLATE_ROOT } from "../../core/bootstrap/config.ts";
import { DEFAULT_DUPLICATE_POLICY, DEFAULT_LIBRARY_FUSION, createServices } from "../../core/bootstrap/create-services.ts";
import { createQueryContainer } from "../../core/bootstrap/create-query-container.ts";
import type { QueryContainer } from "../../core/bootstrap/create-query-container.ts";
import { knowledgePath } from "../../core/domain/identity.ts";
import { federatedKey, type RetrievalHit } from "../../core/domain/retrieval.ts";
import type { LibraryRef } from "../../core/domain/library.ts";
import type { DuplicatePolicy } from "../../core/ports/library-fusion.ts";

const TOP_K = 10;
const REPETITIONS = 5;
const LAB_ROOT = join(tmpdir(), "pi-wiki-lab", String(process.pid));

/* ------------------------------------------------------------------ fusion */

/**
 * `quota-rrf` shipped as an option next to the other two and never became the
 * default, because it moved no number. It is gone from the shipped code now, so
 * it lives here in the shape it shipped, and the row that proved that still
 * reruns.
 */
type BenchFusionName = LibraryFusionName | "quota-rrf";

/**
 * Reserve `quota` slots per library before fusing, then top up.
 * With the default quota every slot is already reserved, so the top-up only
 * runs when a caller asks for a smaller quota than the result needs.
 */
class QuotaRrfFusion implements LibraryFusion {
  merge(lists: LibraryList[], options: LibraryFusionOptions): RetrievalHit[] {
    if (lists.length === 0) return [];
    const quota = options.quota ?? Math.max(3, Math.ceil(options.topK / lists.length));
    const merged = new RrfFusion(60).fuse(
      lists.map((list) => list.hits.slice(0, quota)),
      { topK: options.topK },
    );
    if (merged.length >= options.topK) return merged;

    const taken = new Set(merged.map(federatedKey));
    const leftovers: RetrievalHit[] = [];
    for (const list of lists) {
      for (const hit of list.hits.slice(quota)) {
        const key = federatedKey(hit);
        if (taken.has(key)) continue;
        taken.add(key);
        leftovers.push(hit);
      }
    }
    const fill = leftovers
      .slice(0, options.topK - merged.length)
      .map((hit, index) => ({ ...hit, rank: merged.length + index + 1 }));
    return [...merged, ...fill];
  }
}

function createBenchFusion(name: BenchFusionName): LibraryFusion {
  return name === "quota-rrf" ? new QuotaRrfFusion() : createLibraryFusion(name);
}

type Seed = readonly [title: string, blurb: string];

/**
 * The shared corpus. Titles in `SHARED` appear in `big` and `mid` with the same
 * title and different bodies, which is exactly the case a duplicate policy is
 * for. `small` holds three subjects nothing else covers.
 */
const BIG_ONLY: readonly Seed[] = [
  ["Consistent Hashing Rings", "Maps keys onto a ring so a node leaving moves one interval of keys."],
  ["Write Ahead Log Replay", "Replays the log from the last checkpoint instead of trusting the data file."],
  ["Segment Compaction Policy", "Merges immutable segments so the retrieval index stays small enough to scan."],
  ["Vector Quantisation Tradeoffs", "Trades recall for memory, which an evaluation has to report as recall at k."],
  ["Latency Percentile Skew", "Averages hide the tail, so every evaluation reports p50 and p95 next to the mean."],
  ["Warm Cache Admission", "Admits a key only after a second reference, so a scan cannot flush the cache."],
  ["Sparse Attention Windows", "Restricts each token to a window plus a few global tokens."],
  ["Token Bucket Shaping", "Caps a burst while still allowing a steady rate through."],
  ["Idempotent Retry Keys", "Deduplicates a retried write by the key the client chose, not by the body."],
  ["Read Repair Windows", "Repairs a divergent replica during a read, inside a bounded time window."],
  ["Snapshot Isolation Levels", "Gives a transaction one consistent view without blocking readers."],
  ["Bloom Filter Sizing", "Sizes the filter from an expected item count and the false positive budget."],
  ["Column Pruning Rules", "Reads only the columns a plan touches, so a wide table stays cheap."],
  ["Backpressure Signals", "Tells a producer to slow down before its queue becomes unbounded."],
  ["Lease Renewal Jitter", "Spreads renewals so a leader election cannot synchronise the cluster."],
  ["Quorum Read Overhead", "Trading a larger read quorum for freshness costs one round trip per read."],
  ["Prefetch Depth Tuning", "Reads ahead by a depth the storage can sustain without thrash."],
  ["Schema Migration Windows", "Runs a migration online by writing both shapes before switching reads."],
  ["Content Addressed Storage", "Names a blob by the hash of its bytes, so identical writes deduplicate."],
  ["Query Plan Reuse", "Caches a prepared plan per shape so repeated queries skip planning."],
];

/**
 * The same vocabulary, said another way, in notes that are not about the shared
 * subjects. A real big vault holds near-misses on every subject it does cover;
 * without them a cross-vault bench measures nothing, because no library ever
 * competes with another for a slot. These are the notes that make big flood a
 * shared question and push a smaller vault out of the top ten.
 */
const BIG_NEAR_MISSES: readonly Seed[] = [
  ["Segment Replication Budget", "How many copies of a retrieval segment a cluster is willing to pay for."],
  ["Rank Stability Under Retries", "A retrieval that retries a shard can change its top ranks between two runs."],
  ["Posting List Interleaving", "Stores two retrieval index posting lists in one file to save a seek."],
  ["Score Calibration Drift", "Two retrieval scorers drift apart until the fusion stops preferring the right one."],
  ["Query Fanout Ceiling", "Caps how many shards one retrieval query is allowed to touch."],
  ["Corpus Churn Baseline", "How much an evaluation moves when a tenth of the corpus changes in a week."],
];

const MID_ONLY: readonly Seed[] = [
  ["Golden Set Curation", "Keeps a small hand-checked question set as the fixed point of every evaluation."],
  ["Relevance Judgement Drift", "Grades recorded months apart stop meaning the same thing."],
  ["Recall At K Reporting", "Reports how many relevant notes appeared in the first k, not how good they looked."],
  ["Human Baseline Calibration", "Measures a person on the same set before trusting a model to beat it."],
  ["Inter Annotator Agreement", "Two graders disagreeing is information about the question, not the grader."],
  ["Evaluation Set Leakage", "A question that appeared in tuning can no longer measure anything."],
];

const SMALL_ONLY: readonly Seed[] = [
  ["Sourdough Starter Hydration", "Feeding at equal weights of flour and water keeps the starter predictable."],
  ["Kombucha SCOBY Care", "Rinsing the culture in finished tea keeps mould from taking hold."],
  ["Beeswax Candle Wicking", "A wick one size smaller than the mould recommends stops the tunnel."],
];

const SHARED: ReadonlyArray<readonly [title: string, bigBlurb: string, midBlurb: string]> = [
  [
    "Reciprocal Rank Fusion",
    "Merges ranked lists by 1/(k+rank), so incomparable score scales never have to meet.",
    "A fusion baseline that needs ranks only, and then behaves well under a new retriever.",
  ],
  [
    "Hybrid Retrieval Evaluation",
    "Compares keyword and relation arms on the same question set before fusing them.",
    "Reports each arm separately, because a fused number hides which arm failed.",
  ],
  [
    "Index Staleness Tradeoffs",
    "An index that lags Markdown answers from last week until someone rebuilds it.",
    "Rebuilding on every write costs a scan, so most vaults accept a little lag.",
  ],
  [
    "Citation Provenance Rules",
    "A cited id must be the id the answer used, not the id the retriever ranked first.",
    "When two vaults hold the cited note, the citation has to name which one.",
  ],
];

const SHARED_TITLES = new Set(SHARED.map(([title]) => normaliseTitle(title)));

interface Question {
  text: string;
  owner: "big" | "mid" | "small";
  kind: "shared" | "only";
}

/** Fifteen questions: the overlap, each library's own ground, and the outlier vault. */
const QUESTIONS: readonly Question[] = [
  { text: "reciprocal rank fusion", owner: "big", kind: "shared" },
  { text: "hybrid retrieval evaluation", owner: "big", kind: "shared" },
  { text: "index staleness tradeoffs", owner: "big", kind: "shared" },
  { text: "citation provenance rules", owner: "big", kind: "shared" },
  { text: "consistent hashing rings", owner: "big", kind: "only" },
  { text: "write ahead log replay", owner: "big", kind: "only" },
  { text: "bloom filter sizing", owner: "big", kind: "only" },
  { text: "quorum read overhead", owner: "big", kind: "only" },
  { text: "content addressed storage", owner: "big", kind: "only" },
  { text: "golden set curation", owner: "mid", kind: "only" },
  { text: "recall at k reporting", owner: "mid", kind: "only" },
  { text: "evaluation set leakage", owner: "mid", kind: "only" },
  { text: "sourdough starter hydration", owner: "small", kind: "only" },
  { text: "kombucha scoby care", owner: "small", kind: "only" },
  { text: "beeswax candle wicking", owner: "small", kind: "only" },
];

interface Row {
  fusion: BenchFusionName;
  policy: DuplicatePolicy;
  p50: number;
  p95: number;
  /** Max share of the top-10 held by one library, over contested questions only. */
  maxShare: number;
  loudest: string;
  /** Questions where more than one library put something in the top-10. */
  contested: number;
  coverage: number;
  duplicateSlots: number;
  chars: number;
}

async function main(): Promise<void> {
  await rm(LAB_ROOT, { recursive: true, force: true });
  await mkdir(LAB_ROOT, { recursive: true });

  const refs = await buildVaults();
  const containers = new Map<string, QueryContainer>();
  for (const ref of refs) containers.set(ref.id, await createQueryContainer(ref));

  const ownerTop3 = await singleLibraryBaselines(containers);
  const fusionNames: BenchFusionName[] = ["global-rrf", "quota-rrf", "normalized-score"];
  const policies: DuplicatePolicy[] = ["keep-all", "merge-title"];

  // Warm the JIT, the SQLite page cache and the vault scan before the first
  // measured row, or the first strategy pays the process's start-up cost.
  const warmup = new FederatedQueryService({
    containers: [...containers.values()],
    issues: [],
    fusion: createLibraryFusion("global-rrf"),
    context: new ContextBuilder(
      new FederatedEntityResolver(new Map([...containers].map(([id, c]) => [id, c.vault]))),
    ),
    duplicatePolicy: "keep-all",
    fusedTopK: TOP_K,
  });
  for (const question of QUESTIONS) await warmup.query(question.text, { topK: TOP_K });

  const hashesBefore = await treeHashes(refs);
  const rows: Row[] = [];
  for (const fusion of fusionNames) {
    for (const policy of policies) {
      rows.push(await measure(refs, containers, ownerTop3, fusion, policy));
    }
  }
  const hashesAfter = await treeHashes(refs);
  const changed = refs
    .filter((ref) => hashesBefore.get(ref.id) !== hashesAfter.get(ref.id))
    .map((ref) => ref.id);
  const queries = QUESTIONS.length * REPETITIONS * fusionNames.length * policies.length;

  const snapshotMs = await measureSnapshot(join(LAB_ROOT, "big"));
  // After the re-hash on purpose: this section writes to `big` through the
  // writer path, which is the owner's job, not a query's.
  const lag = await indexLag(containers.get("big")!);

  print(rows, snapshotMs, lag, { vaults: refs.length, queries, changed });
  for (const container of containers.values()) container.close();
}

/* ---------------------------------------------------------------- fixtures */

function noteMarkdown(id: string, title: string, blurb: string): string {
  return `---
id: ${id}
type: concept
title: ${JSON.stringify(title)}
aliases: []
summary: ${JSON.stringify(blurb)}
source_refs: []
related: []
tags:
  - bench
created_at: 2026-01-01
updated_at: 2026-01-01
status: published
---

# Definition

${blurb}

${title} is the subject of this note.
`;
}

/** Deterministic uuidv7-shaped ids, so two runs measure the same corpus. */
function benchId(index: number): string {
  return `kn-00000000-0000-7000-8000-${String(index).padStart(12, "0")}`;
}

async function buildVaults(): Promise<LibraryRef[]> {
  const plan: Array<{ id: "big" | "mid" | "small"; notes: Array<[string, string]> }> = [
    {
      id: "big",
      notes: [
        ...BIG_ONLY.slice(0, BIG_ONLY.length - BIG_NEAR_MISSES.length),
        ...BIG_NEAR_MISSES,
        ...SHARED,
      ].map(([title, blurb]) => [title, blurb] as [string, string]),
    },
    {
      id: "mid",
      notes: [
        ...MID_ONLY.map(([title, blurb]) => [title, blurb] as [string, string]),
        ...SHARED.map(([title, , midBlurb]) => [title, midBlurb] as [string, string]),
      ],
    },
    {
      id: "small",
      notes: SMALL_ONLY.map(([title, blurb]) => [title, blurb] as [string, string]),
    },
  ];

  const refs: LibraryRef[] = [];
  let counter = 0;
  for (const vault of plan) {
    const root = join(LAB_ROOT, vault.id);
    const outcome = await initialiseVault(root, { templateRoot: TEMPLATE_ROOT });
    if (outcome.kind === "refused") throw new Error(`cannot build ${vault.id}: ${outcome.blocking}`);
    for (const [title, blurb] of vault.notes) {
      counter += 1;
      const id = benchId(counter);
      const path = join(root, knowledgePath("concept", id, title));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, noteMarkdown(id, title, blurb), "utf8");
    }
    // Seeding goes through the vault's own container, which is what rebuilds it.
    const services = await createServices({ root, cwd: root });
    await services.indexService.rebuild();
    services.close();
    refs.push({ id: vault.id, label: vault.id, root, origin: "linked" });
  }
  return refs;
}

/* -------------------------------------------------------------- measuring */

/** What the owning vault alone would have answered, as the target to hit. */
async function singleLibraryBaselines(
  containers: Map<string, QueryContainer>,
): Promise<Map<string, string[]>> {
  const baselines = new Map<string, string[]>();
  for (const question of QUESTIONS) {
    const container = containers.get(question.owner);
    if (!container) throw new Error(`no container for ${question.owner}`);
    const { hits } = await container.retrieval.retrieve(question.text, { topK: 3 });
    baselines.set(question.text, hits.map(federatedKey));
  }
  return baselines;
}

async function measure(
  refs: LibraryRef[],
  containers: Map<string, QueryContainer>,
  ownerTop3: Map<string, string[]>,
  fusion: BenchFusionName,
  policy: DuplicatePolicy,
): Promise<Row> {
  const vaults = new Map([...containers].map(([id, container]) => [id, container.vault]));
  const service = new FederatedQueryService({
    containers: [...containers.values()],
    issues: [],
    fusion: createBenchFusion(fusion),
    context: new ContextBuilder(new FederatedEntityResolver(vaults)),
    duplicatePolicy: policy,
    fusedTopK: TOP_K,
  });

  const latencies: number[] = [];
  let maxShare = 0;
  let loudest = "";
  let contested = 0;
  let duplicateSlots = 0;
  let chars = 0;
  let covered = 0;
  let ownerSlots = 0;

  for (let repetition = 0; repetition < REPETITIONS; repetition += 1) {
    for (const question of QUESTIONS) {
      const started = performance.now();
      const result = await service.query(question.text, { topK: TOP_K });
      latencies.push(performance.now() - started);
      chars += result.context.text.length;

      const top = result.hits.slice(0, TOP_K);
      // A question only one library can answer is 100% that library by
      // definition, so share is measured where libraries actually compete.
      const active = shares(top, refs.map((ref) => ref.id)).filter((entry) => entry.share > 0);
      if (active.length >= 2) {
        contested += 1;
        for (const entry of active) {
          if (entry.share > maxShare) {
            maxShare = entry.share;
            loudest = entry.library;
          }
        }
      }
      duplicateSlots += top.filter((hit) => SHARED_TITLES.has(normaliseTitle(titleOf(hit)))).length;

      const target = ownerTop3.get(question.text) ?? [];
      const seen = new Set(result.hits.slice(0, TOP_K).map(federatedKey));
      covered += target.filter((key) => seen.has(key)).length;
      ownerSlots += target.length;
    }
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const count = QUESTIONS.length * REPETITIONS;
  return {
    fusion,
    policy,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    maxShare,
    loudest,
    contested,
    coverage: ownerSlots === 0 ? 0 : (covered / ownerSlots) * 100,
    duplicateSlots: duplicateSlots / count,
    chars: chars / count,
  };
}

function shares(hits: RetrievalHit[], libraryIds: string[]): Array<{ library: string; share: number }> {
  if (hits.length === 0) return [];
  const counts = new Map<string, number>(libraryIds.map((id) => [id, 0]));
  for (const hit of hits) counts.set(hit.library, (counts.get(hit.library) ?? 0) + 1);
  return [...counts].map(([library, count]) => ({ library, share: count / hits.length }));
}

async function measureSnapshot(root: string): Promise<number> {
  const services = await createServices({ root, cwd: root });
  try {
    const samples: number[] = [];
    for (let run = 0; run < REPETITIONS; run += 1) {
      const started = performance.now();
      await services.vault.snapshot();
      samples.push(performance.now() - started);
    }
    return percentile(samples.sort((a, b) => a - b), 0.5);
  } finally {
    services.close();
  }
}

interface LagReport {
  note: string;
  indexAgeMs: number;
  beforeRebuild: string[];
  afterRebuild: string[];
}

/**
 * Append a note to `big`, never rebuild, and ask for it.
 *
 * The index a query opened read-only cannot see the new file; Markdown can. The
 * point of the measurement is that the wiki arm is what saves a stale linked
 * vault, and a rebuild is what brings the keyword arm back.
 */
async function indexLag(big: QueryContainer): Promise<LagReport> {
  const id = benchId(9999);
  const title = "Late Arrival Semantics";
  const root = big.ref.root;
  const path = join(root, knowledgePath("concept", id, title));
  const db = join(root, ".wiki/index.db");

  const dbBefore = (await stat(db)).mtimeMs;
  await writeFile(path, noteMarkdown(id, title, "Written after the index was built."), "utf8");
  const noteMtime = (await stat(path)).mtimeMs;

  const beforeRebuild = await findById(big, id);
  const dbAfter = (await stat(db)).mtimeMs;

  const services = await createServices({ root, cwd: root });
  await services.indexService.rebuild();
  services.close();
  const afterRebuild = await findById(big, id);

  return {
    note: title,
    indexAgeMs: noteMtime - (dbAfter === dbBefore ? dbBefore : dbAfter),
    beforeRebuild,
    afterRebuild,
  };
}

async function findById(container: QueryContainer, id: string): Promise<string[]> {
  const { hits } = await container.retrieval.retrieve("late arrival semantics", { topK: TOP_K });
  const found = hits.filter((hit) => hit.id === id);
  return found.length === 0 ? [] : [...new Set(found.flatMap((hit) => hit.retrievedBy))].sort();
}

/* --------------------------------------------------------------- printing */

function titleOf(hit: RetrievalHit): string {
  const title = hit.metadata?.title;
  return typeof title === "string" ? title : "";
}

function normaliseTitle(title: string): string {
  return title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function percentile(sorted: number[], at: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(at * (sorted.length - 1)));
  return sorted[index] ?? 0;
}

interface ReadOnlyEvidence {
  vaults: number;
  queries: number;
  changed: string[];
}

async function treeHashes(refs: LibraryRef[]): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  for (const ref of refs) hashes.set(ref.id, await treeHash(ref.root));
  return hashes;
}

/** Every relative path plus its bytes, so a created, deleted or edited file shows. */
async function treeHash(root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const path of (await listFiles(root)).sort()) {
    hash.update(path);
    hash.update(await readFile(join(root, path)));
  }
  return hash.digest("hex");
}

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await listFiles(join(dir, entry.name), rel)));
    else found.push(rel);
  }
  return found;
}

function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? "").length)),
  );
  const line = (cells: string[]) =>
    cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ").trimEnd();
  return [line(headers), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join("\n");
}

function print(rows: Row[], snapshotMs: number, lag: LagReport, readOnly: ReadOnlyEvidence): void {
  console.log("pi-wiki multi-vault bench");
  console.log(`  lab root: ${LAB_ROOT}`);
  console.log(
    `  vaults: big ${BIG_ONLY.length + SHARED.length} notes, mid ${MID_ONLY.length + SHARED.length}, small ${SMALL_ONLY.length}; ${SHARED.length} titles held by big and mid`,
  );
  console.log(
    `  questions: ${QUESTIONS.length} (${QUESTIONS.filter((q) => q.kind === "shared").length} shared, ${QUESTIONS.filter((q) => q.owner === "big" && q.kind === "only").length} big-only, ${QUESTIONS.filter((q) => q.owner === "mid").length} mid-only, ${QUESTIONS.filter((q) => q.owner === "small").length} small-only)`,
  );
  console.log(`  top-${TOP_K}, ${REPETITIONS} repetitions, no model\n`);

  console.log("fusion strategies");
  console.log(
    table(
      ["fusion", "policy", "p50 ms", "p95 ms", "max share", "loudest", "contested", "coverage", "dup slots", "chars"],
      rows.map((row) => [
        row.fusion,
        row.policy,
        row.p50.toFixed(1),
        row.p95.toFixed(1),
        `${Math.round(row.maxShare * 100)}%`,
        row.loudest || "-",
        `${Math.round(row.contested / REPETITIONS)}/${QUESTIONS.length}`,
        `${row.coverage.toFixed(0)}%`,
        row.duplicateSlots.toFixed(1),
        String(Math.round(row.chars)),
      ]),
    ),
  );

  console.log("\nread cost");
  console.log(
    table(
      ["measure", "value"],
      [
        ["one vault.snapshot() on big (p50)", `${snapshotMs.toFixed(2)} ms`],
        ["federated queries run before the re-hash", String(readOnly.queries)],
        [
          `vaults byte-identical afterwards`,
          readOnly.changed.length === 0 ? `${readOnly.vaults}/${readOnly.vaults}` : `no: ${readOnly.changed.join(", ")}`,
        ],
      ],
    ),
  );

  console.log("\nindex lag: append to big, never rebuild");
  console.log(
    table(
      ["measure", "value"],
      [
        ["new note", lag.note],
        ["index is this much older than the note", `${lag.indexAgeMs.toFixed(0)} ms`],
        ["found by, before any rebuild", lag.beforeRebuild.join(", ") || "nothing"],
        ["found by, after the owner rebuilds", lag.afterRebuild.join(", ") || "nothing"],
      ],
    ),
  );

  const maxCoverage = Math.max(...rows.map((row) => row.coverage));
  const pool = rows.filter((row) => row.coverage >= maxCoverage - 0.5);
  const order: BenchFusionName[] = ["global-rrf", "quota-rrf", "normalized-score"];
  const best = [...pool].sort(
    (a, b) =>
      order.indexOf(a.fusion) - order.indexOf(b.fusion) ||
      (a.policy === b.policy ? 0 : a.policy === "keep-all" ? -1 : 1),
  )[0];
  console.log("");
  if (!best) {
    console.log("recommendation: no row produced an answer");
    return;
  }
  const shipped =
    best.fusion === DEFAULT_LIBRARY_FUSION && best.policy === DEFAULT_DUPLICATE_POLICY
      ? " (the shipped default)"
      : ` (shipped default is ${DEFAULT_LIBRARY_FUSION} / ${DEFAULT_DUPLICATE_POLICY})`;
  console.log(
    `recommendation: ${best.fusion} / ${best.policy} — ${pool.length} row(s) tie at ${maxCoverage.toFixed(0)}% owner top-3 coverage; chose the simplest tie${shipped}`,
  );
  console.log(
    `  ${pool.length === 1 ? "no other row kept" : "the other tied rows kept"} every answer it was measured on; p95 is over ${(QUESTIONS.length * REPETITIONS).toString()} samples per row and gaps under ~2 ms are not separable here`,
  );
}

await main();
