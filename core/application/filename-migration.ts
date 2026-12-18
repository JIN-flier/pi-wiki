/**
 * Rename published notes to their readable stems `<prefix>-<slug>-<tail>`.
 *
 * This runs inside Core with the vault lock and only for a managed label; the
 * maintenance script renders its result and never holds a writer container.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { WikiServices } from "../bootstrap/create-services.ts";
import { slugify, knowledgePath, sourceDir, sourceDocPath, entityStem } from "../domain/identity.ts";
import type { KnowledgeType } from "../domain/knowledge.ts";
import type { LintReport } from "./lint-service.ts";

export interface FilenameMove {
  from: string;
  to: string;
  noteFrom?: string;
  noteTo?: string;
  kind: "knowledge" | "source";
  id: string;
}

export interface FilenameMigrationResult {
  moves: FilenameMove[];
  unreadable: string[];
  applied: boolean;
  rebuilt?: { knowledge: number; sources: number; documents: number };
  lint: LintReport;
  hint: string;
}

export async function migrateFilenames(
  services: WikiServices,
  apply: boolean,
): Promise<FilenameMigrationResult> {
  const root = services.root;
  const snapshot = await services.vault.snapshot();
  const moves: FilenameMove[] = [];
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

  let rebuilt: FilenameMigrationResult["rebuilt"];
  if (apply && unreadable.length === 0 && moves.length > 0) {
    for (const move of moves) {
      const done = move.kind === "source"
        ? existsSync(join(root, move.noteTo!))
        : existsSync(join(root, move.to));
      if (done) {
        if (move.kind === "source" && existsSync(join(root, move.from))) {
          await rmdir(join(root, move.from)).catch(() => undefined);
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
    rebuilt = {
      knowledge: manifest.knowledge.length,
      sources: manifest.sources.length,
      documents: status.documents,
    };
  }
  const lint = await services.lintService.lint({ scope: "vault" });
  return {
    moves,
    unreadable,
    applied: apply && moves.length > 0 && unreadable.length === 0,
    ...(rebuilt ? { rebuilt } : {}),
    lint,
    hint: `stems look like ${entityStem("kn", "<id>", "<slug>")}, notes at ${sourceDocPath("<id>", "<slug>")}`,
  };
}
