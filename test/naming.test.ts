/**
 * The file-name contract: `<prefix>-<slug>-<tail>`.
 *
 * These assert what a person or a tool observes on disk: a name that reads like
 * the note, that still proves which id owns it, that never exceeds the
 * filesystem limit, and that two notes can never collide.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  entityStem,
  entityTail,
  knowledgePath,
  newKnowledgeId,
  newSourceId,
  parseEntityStem,
  slugify,
  SLUG_MAX_CHARS,
  sourceDocPath,
  stemBelongsToId,
} from "../core/domain/identity.ts";
import { KNOWLEDGE_DIRS } from "../core/domain/knowledge.ts";

/** Set PI_WIKI_REAL_VAULT to check a real vault; the suite stays hermetic. */
const VAULT = process.env.PI_WIKI_REAL_VAULT;

test("slugify keeps lowercase ASCII words and drops everything else", () => {
  assert.equal(slugify("Common spatial pattern (CSP)"), "common-spatial-pattern-csp");
  assert.equal(slugify("  ERD/ERS  "), "erd-ers");
  assert.equal(slugify("Welch PSD band features"), "welch-psd-band-features");
  assert.equal(slugify("Café résumé"), "cafe-resume", "accents fold to their base letter");
  assert.equal(slugify("脑机接口"), "", "a title with no Latin letters has no readable form");
  assert.equal(slugify("BCI 脑机接口"), "bci", "mixed titles keep the Latin half");
});

test("slugify truncates on a word boundary and never exceeds the cap", () => {
  const long = "Optimal Channel Selection Using Correlation Coefficient for CSP Based EEG Classification";
  const slug = slugify(long);
  assert.ok(slug.length <= SLUG_MAX_CHARS, `${slug} is ${slug.length} chars`);
  assert.equal(slug.endsWith("-"), false);
  const hyphenated = long.toLowerCase().replace(/ /g, "-");
  assert.equal(hyphenated.startsWith(slug), true, "truncation keeps a word prefix, not a hash");
  assert.equal(hyphenated[slug.length], "-", "the cut lands between words");
  assert.equal(slugify(slug), slug, "slugify is idempotent");
});

test("a stem parses back to its prefix, slug and tail", () => {
  const id = newKnowledgeId();
  const stem = entityStem("kn", id, "motor imagery");
  const parsed = parseEntityStem(stem);
  assert.deepEqual(parsed, { prefix: "kn", slug: "motor-imagery", tail: entityTail(id) });
  assert.equal(stemBelongsToId(stem, id, "kn"), true);
  assert.equal(stemBelongsToId(stem, id, "src"), false);
  assert.equal(stemBelongsToId(stem, newKnowledgeId(), "kn"), false);
});

test("the legacy name that was the whole id is gone, not accepted alongside", () => {
  const id = newKnowledgeId();
  assert.equal(parseEntityStem(id), null);
  assert.equal(stemBelongsToId(id, id, "kn"), false);
});

test("a readable name never reaches the 255-byte component limit", () => {
  const id = newKnowledgeId();
  const worst = slugify("x".repeat(400));
  assert.equal(worst.length, SLUG_MAX_CHARS);
  const path = knowledgePath("question", id, worst);
  assert.ok(Buffer.byteLength(path.split("/").pop() ?? "") <= 255);
});

test("two notes with the same title still get different file names", () => {
  const first = knowledgePath("method", newKnowledgeId(), "common spatial pattern");
  const second = knowledgePath("method", newKnowledgeId(), "common spatial pattern");
  assert.notEqual(first, second);
  assert.ok(first.includes("common-spatial-pattern"));
  assert.ok(second.includes("common-spatial-pattern"));
});

/** Deterministic titles: a failure here must be reproducible. */
function titles(): string[] {
  let seed = 0x2f6e2b1;
  const next = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -_/().,:'é中ｱ";
  const out: string[] = [];
  for (let i = 0; i < 200; i += 1) {
    const length = 1 + Math.floor(next() * 120);
    let title = "";
    for (let j = 0; j < length; j += 1) {
      title += alphabet[Math.floor(next() * alphabet.length)] ?? "a";
    }
    out.push(title);
  }
  return out;
}

test("every title yields a unique, parseable name that belongs to its id", () => {
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const title of titles()) {
    const id = newKnowledgeId();
    const path = knowledgePath("concept", id, title);
    const stem = (path.split("/").pop() ?? "").replace(/\.md$/, "");
    const parsed = parseEntityStem(stem);
    assert.ok(parsed !== null, `${title} -> ${stem} does not parse`);
    assert.ok(parsed.slug.length <= SLUG_MAX_CHARS);
    assert.ok(Buffer.byteLength(stem) <= 255);
    assert.equal(parsed.tail, entityTail(id));
    ids.add(id);
    paths.add(path);
  }
  assert.equal(ids.size, 200);
  assert.equal(paths.size, 200, "distinct ids never collide on a file name");
});

test("source notes keep the original next to a readable note name", () => {
  const id = newSourceId();
  const path = sourceDocPath(id, "optimal channel selection");
  const stem = (path.split("/").pop() ?? "").replace(/\.md$/, "");
  assert.equal(path, `sources/${stem}/${stem}.md`);
  assert.equal(stemBelongsToId(stem, id, "src"), true);
});

const MIGRATE_HINT = `run: node scripts/migrate-filenames.ts ${VAULT} --apply`;

test("a real vault on disk matches the contract", (t) => {
  if (!VAULT) {
    t.skip("set PI_WIKI_REAL_VAULT to check a published vault");
    return;
  }
  if (!existsSync(VAULT)) {
    t.skip(`${VAULT} is not present`);
    return;
  }
  const checked: string[] = [];
  for (const [type, dir] of Object.entries(KNOWLEDGE_DIRS)) {
    const abs = join(VAULT, "wiki", dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs)) {
      if (!name.endsWith(".md")) continue;
      const stem = name.replace(/\.md$/, "");
      const body = readFileSync(join(abs, name), "utf8");
      const id = /^id:\s*(\S+)$/m.exec(body)?.[1] ?? "";
      const parsed = parseEntityStem(stem);
      assert.ok(parsed, `${dir}/${name} does not parse; ${MIGRATE_HINT}`);
      assert.ok(parsed.slug, `${dir}/${name} has no readable slug; ${MIGRATE_HINT}`);
      assert.equal(
        stemBelongsToId(stem, id, "kn"),
        true,
        `${dir}/${name} does not belong to ${id}; ${MIGRATE_HINT}`,
      );
      assert.ok(statSync(join(abs, name)).isFile());
      checked.push(`${type}/${name}`);
    }
  }
  assert.ok(checked.length > 0, "the real vault holds no knowledge notes to check");
});
