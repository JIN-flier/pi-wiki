#!/usr/bin/env node
/**
 * Rename published notes to their readable stems `<prefix>-<slug>-<tail>`.
 *
 *   node scripts/migrate-filenames.ts /path/to/vault            # print the plan
 *   node scripts/migrate-filenames.ts /path/to/vault --apply    # rename
 *
 * A vault whose names already match the contract produces an empty plan. The
 * manifest and the index are rebuilt from Markdown afterwards, so no registry
 * file is edited by hand.
 *
 * A source note is only readable while its name equals its directory name, so
 * the directory is built first, the stored originals move into it, and the note
 * moves last. An interrupted run leaves the note visible with a missing
 * original, which lint reports, instead of a note no reader can see.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createServices } from "../core/bootstrap/create-services.ts";
import {
  entityStem,
  knowledgePath,
  slugify,
  sourceDir,
  sourceDocPath,
} from "../core/domain/identity.ts";
import type { KnowledgeType } from "../core/domain/knowledge.ts";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const root = args.find((arg) => !arg.startsWith("--"));
if (!root) {
  console.error("usage: migrate-filenames.ts <vault> [--apply]");
  process.exit(2);
}

const services = await createServices({ root });

interface Move {
  from: string;
  to: string;
  /** Source only: the note file and where it has to land last. */
  noteFrom?: string;
  noteTo?: string;
  kind: "knowledge" | "source";
  id: string;
}

try {
  const snapshot = await services.vault.snapshot();
  const moves: Move[] = [];
  const unreadable: string[] = [];

  for (const note of snapshot.knowledge) {
    const type = note.frontmatter.type;
    const slug = slugify(note.frontmatter.title ?? "");
    if (!slug) {
      unreadable.push(`${note.id} ${note.path} :: ${note.frontmatter.title ?? ""}`);
      continue;
    }
    const to = knowledgePath(type as KnowledgeType, note.id, slug);
    if (to !== note.path) moves.push({ from: note.path, to, kind: "knowledge", id: note.id });
  }

  for (const source of snapshot.sources) {
    const slug = slugify(source.frontmatter.title ?? "");
    if (!slug) {
      unreadable.push(`${source.id} ${source.path} :: ${source.frontmatter.title ?? ""}`);
      continue;
    }
    const from = dirname(source.path);
    const to = sourceDir(source.id, slug);
    const doc = sourceDocPath(source.id, slug);
    if (to !== from || doc !== source.path) {
      moves.push({ from, to, noteFrom: source.path, noteTo: doc, kind: "source", id: source.id });
    }
  }

  if (unreadable.length > 0) {
    console.error("cannot derive a readable name for these entities:");
    for (const line of unreadable) console.error(`  ${line}`);
    console.error("rename them by hand, or give each one an ASCII title, and rerun.");
    process.exitCode = 1;
  }

  if (moves.length === 0) {
    console.log("nothing to rename; every name already matches the contract");
  }
  for (const move of moves) {
    console.log(`${apply ? "rename" : "would rename"} ${move.kind} ${move.id}`);
    console.log(`  ${move.from}`);
    console.log(`  -> ${move.to}`);
  }

  if (apply && moves.length > 0) {
    for (const move of moves) {
      // A source directory can exist from an interrupted run; its note is the
      // only file that proves the move finished.
      const done =
        move.kind === "source"
          ? existsSync(join(root, move.noteTo!))
          : existsSync(join(root, move.to));
      if (done) {
        if (move.kind === "source" && existsSync(join(root, move.from))) {
          await rmdir(join(root, move.from)).catch(() => {});
        }
        continue;
      }
      if (move.kind === "knowledge" && existsSync(join(root, move.to))) {
        throw new Error(`${move.to} already exists; refusing to overwrite`);
      }
      const from = join(root, move.from);
      const to = join(root, move.to);
      if (move.kind === "knowledge") {
        await mkdir(dirname(to), { recursive: true });
        await rename(from, to);
        continue;
      }
      // Source: the note name must equal the directory name at every step.
      await mkdir(to, { recursive: true });
      for (const entry of await readdir(from, { withFileTypes: true })) {
        if (entry.name === basename(move.noteFrom ?? "")) continue;
        await rename(join(from, entry.name), join(to, entry.name));
      }
      await rename(join(from, basename(move.noteFrom!)), join(root, move.noteTo!));
      await rmdir(from);
    }
    const snapshotAfter = await services.vault.snapshot();
    if (
      snapshotAfter.sources.length !== snapshot.sources.length ||
      snapshotAfter.knowledge.length !== snapshot.knowledge.length
    ) {
      throw new Error(
        `rename lost entities: sources ${snapshot.sources.length} -> ${snapshotAfter.sources.length}, ` +
          `knowledge ${snapshot.knowledge.length} -> ${snapshotAfter.knowledge.length}`,
      );
    }
    const manifest = services.manifest.rebuild(snapshotAfter);
    await services.manifest.save(manifest);
    const status = await services.indexService.rebuild();
    console.log(
      `rebuilt manifest (${manifest.knowledge.length} knowledge, ${manifest.sources.length} sources)` +
        ` and index (${status.documents} documents)`,
    );
  }

  const lint = await services.lintService.lint({ scope: "vault" });
  console.log(
    `lint: ${lint.ok ? "PASS" : "FAIL"} (${lint.checked} documents, ${lint.errors.length} errors)`,
  );
  for (const error of lint.errors.slice(0, 10)) {
    console.log(`  ${error.code} ${error.file}${error.field ? `#${error.field}` : ""}: ${error.message}`);
  }
  if (!lint.ok) process.exitCode = 1;
  console.log(`stems look like ${entityStem("kn", "<id>", "<slug>")}, notes at ${sourceDocPath("<id>", "<slug>")}`);
} finally {
  services.close();
}
