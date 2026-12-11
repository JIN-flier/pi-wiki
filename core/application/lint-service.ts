/**
 * Deterministic quality gate. No LLM, no writes, no manifest changes.
 *
 * `staged` validates this run's candidates as if committed and resolves links
 * against the union of candidates and published vault. `vault` validates the
 * published files themselves, including originals and manifest agreement.
 */
import { isKnowledgeId, isSourceId, isSafeRelativePath, parseEntityStem, stemBelongsToId, entityTail } from "../domain/identity.ts";
import type { KnowledgeType } from "../domain/knowledge.ts";
import { isKnowledgeType } from "../domain/knowledge.ts";
import type { IngestWorkspace } from "../ports/ingest-workspace.ts";
import type { ManifestRepository } from "../ports/manifest-repository.ts";
import type { VaultRepository, VaultSnapshot } from "../ports/vault-repository.ts";
import type { Schemas } from "../adapters/validation/schema-validator.ts";
import { validateFrontmatter } from "../adapters/validation/schema-validator.ts";
import { sha256Document, sha256File } from "../adapters/validation/hash.ts";
import { extractLinks } from "../adapters/validation/link-validator.ts";
import { parseMarkdown } from "../adapters/validation/frontmatter.ts";

export type LintIssueCode =
  | "FRONTMATTER_PARSE"
  | "FIELD_MISSING"
  | "FIELD_TYPE"
  | "FIELD_ENUM"
  | "FIELD_PATTERN"
  | "FIELD_FORMAT"
  | "FIELD_CONST"
  | "ID_INVALID"
  | "ID_DUPLICATE"
  | "FILENAME_MISMATCH"
  | "SLUG_REQUIRED"
  | "PATH_UNSAFE"
  | "PATH_CONVENTION"
  | "ORIGINAL_MISSING"
  | "HASH_MISMATCH"
  | "LINK_NOT_FOUND"
  | "REF_INVALID"
  | "TARGET_CONFLICT"
  | "TARGET_MISSING"
  | "STALE_BASE"
  | "SOURCE_MISMATCH"
  | "MANIFEST_MISMATCH"
  | "CHANGE_MANIFEST_INVALID"
  | "ID_CHANGED"
  | "SELF_REFERENCE";

export interface LintIssue {
  code: LintIssueCode;
  /** Vault-relative path (or staging path for manifest problems). */
  file: string;
  field?: string;
  message: string;
  suggestion?: string;
}

export interface LintReport {
  ok: boolean;
  scope: "staged" | "vault";
  run_id?: string;
  errors: LintIssue[];
  warnings: LintIssue[];
  checked: number;
}

export interface LintRequest {
  scope: "staged" | "vault";
  runId?: string;
  target?: string[];
}

export type WorkspaceOpener = (runId: string) => Promise<IngestWorkspace | null>;

interface LintEntity {
  id: string;
  path: string;
  frontmatter: Record<string, unknown>;
  body: string;
  origin: "vault" | "staged";
}

export class LintService {
  private readonly vault: VaultRepository;
  private readonly manifest: ManifestRepository;
  private readonly schemas: Schemas;
  private readonly openWorkspace: WorkspaceOpener;

  constructor(
    vault: VaultRepository,
    manifest: ManifestRepository,
    schemas: Schemas,
    openWorkspace: WorkspaceOpener,
  ) {
    this.vault = vault;
    this.manifest = manifest;
    this.schemas = schemas;
    this.openWorkspace = openWorkspace;
  }

  async lint(request: LintRequest): Promise<LintReport> {
    return request.scope === "vault" ? this.lintVault() : this.lintStaged(request);
  }

  private async lintVault(): Promise<LintReport> {
    const snapshot = await this.vault.snapshot();
    const errors: LintIssue[] = [];
    const warnings: LintIssue[] = [];
    const sourceIds = new Set(snapshot.sources.map((source) => source.id));
    const knowledgeIds = new Set(snapshot.knowledge.map((note) => note.id));
    const documentPaths = new Set(snapshot.documents.keys());

    for (const doc of snapshot.documents.values()) {
      if (doc.parseError) {
        errors.push(issue("FRONTMATTER_PARSE", doc.path, undefined, doc.parseError, "Fix the YAML frontmatter"));
        continue;
      }
      // Maps and index.md are plain Markdown; entity files are not.
      if (!doc.hasFrontmatter && (doc.path.startsWith("sources/") || doc.path.startsWith("wiki/"))) {
        errors.push(
          issue("FRONTMATTER_PARSE", doc.path, undefined, "missing YAML frontmatter", "Add the required frontmatter"),
        );
        continue;
      }
      if (doc.path.startsWith("sources/")) {
        const result = await this.checkSourceEntity(doc, snapshot);
        errors.push(...result.errors);
      } else if (doc.path.startsWith("wiki/")) {
        const result = this.checkKnowledgeEntity(doc, sourceIds, knowledgeIds, documentPaths);
        errors.push(...result.errors);
        warnings.push(...result.warnings);
      } else {
        // maps/ and index.md carry no identity, only links.
        const links = extractLinks(doc.body);
        const unresolvable = links.wikilinks.filter(
          (target) =>
            !sourceIds.has(target) &&
            !knowledgeIds.has(target) &&
            !documentPaths.has(normalizeTarget(target)),
        );
        for (const target of unresolvable) {
          errors.push(issue("LINK_NOT_FOUND", doc.path, "wikilink", `[[${target}]] does not resolve`, "Point the link at an existing id or path"));
        }
      }
    }

    errors.push(...this.checkVaultIds(snapshot));

    const manifest = await this.manifest.load();
    for (const entry of [...manifest.sources, ...manifest.knowledge]) {
      const doc = snapshot.documents.get(entry.path);
      if (!doc) {
        errors.push(issue("MANIFEST_MISMATCH", entry.path, "manifest", `manifest entry ${entry.id} points at a missing file`, "Rebuild the manifest from Markdown"));
        continue;
      }
      if (doc.frontmatter.id !== entry.id) {
        errors.push(issue("MANIFEST_MISMATCH", entry.path, "id", `manifest id ${entry.id} does not match file id ${String(doc.frontmatter.id)}`, "Rebuild the manifest from Markdown"));
      }
      if (entry.kind === "source" && entry.sha256 && doc.frontmatter.sha256 !== entry.sha256) {
        warnings.push(issue("MANIFEST_MISMATCH", entry.path, "sha256", "manifest hash differs from the source frontmatter", "Rebuild the manifest from Markdown"));
      }
    }

    return {
      ok: errors.length === 0,
      scope: "vault",
      errors,
      warnings,
      checked: snapshot.documents.size,
    };
  }

  private async lintStaged(request: LintRequest): Promise<LintReport> {
    const runId = request.runId;
    if (!runId) throw new Error("run_id is required when scope is staged");
    const workspace = await this.openWorkspace(runId);
    if (!workspace) throw new Error(`unknown ingest run: ${runId}`);
    const state = await workspace.readState();
    const snapshot = await this.vault.snapshot();
    const errors: LintIssue[] = [];
    const warnings: LintIssue[] = [];
    const targets = request.target ? new Set(request.target) : undefined;

    const changes = (await workspace.listChanges()).filter(
      (change) => !targets || targets.has(change.target) || targets.has(change.staged_path),
    );

    // 1. Change manifest integrity.
    const seenTargets = new Set<string>();
    for (const change of changes) {
      if (!isSafeRelativePath(change.target)) {
        errors.push(issue("PATH_UNSAFE", change.staged_path, "target", `unsafe target path ${change.target}`, "Use a vault-relative path without .. segments"));
        continue;
      }
      if (seenTargets.has(change.target)) {
        errors.push(issue("TARGET_CONFLICT", change.staged_path, "target", `${change.target} is staged twice`, "Keep one candidate per target"));
      }
      seenTargets.add(change.target);

      const exists = await this.vault.exists(change.target);
      if (change.action === "create" && exists) {
        errors.push(issue("TARGET_CONFLICT", change.staged_path, "target", `${change.target} already exists in the vault`, "Use action update, or a new id"));
      }
      if (change.action === "update") {
        if (!exists) {
          errors.push(issue("TARGET_MISSING", change.staged_path, "target", `${change.target} does not exist in the vault`, "Use action create"));
          continue;
        }
        if (change.base_sha256) {
          const current = await this.vault.read(change.target);
          const currentHash = sha256Document(current ?? { frontmatter: {}, body: "" });
          if (currentHash !== change.base_sha256) {
            errors.push(issue("STALE_BASE", change.staged_path, "target", `${change.target} changed since it was staged`, "Re-read the published file and stage the update again"));
          }
        }
      }
    }

    // 2. Parse candidates and build the effective entity sets.
    const stagedEntities: LintEntity[] = [];
    const stagedOriginals = new Map<string, string>();
    for (const change of changes) {
      const text = await workspace.readCandidate(change.staged_path);
      if (text === null) {
        errors.push(issue("CHANGE_MANIFEST_INVALID", change.staged_path, "staged_path", "candidate file is missing", "Write the candidate again"));
        continue;
      }
      const parsed = parseMarkdown(text);
      if (parsed.parseError) {
        errors.push(issue("FRONTMATTER_PARSE", change.target, undefined, parsed.parseError, "Fix the YAML frontmatter"));
        continue;
      }
      stagedEntities.push({
        id: typeof parsed.frontmatter.id === "string" ? parsed.frontmatter.id : "",
        path: change.target,
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        origin: "staged",
      });
      if (change.kind === "source" && typeof parsed.frontmatter.original_file === "string") {
        stagedOriginals.set(change.target, parsed.frontmatter.original_file);
      }
    }

    const sources = new Map<string, LintEntity>(
      snapshot.sources.map((source) => [
        source.id,
        { id: source.id, path: source.path, frontmatter: source.frontmatter as unknown as Record<string, unknown>, body: source.body, origin: "vault" },
      ]),
    );
    const knowledge = new Map<string, LintEntity>(
      snapshot.knowledge.map((note) => [
        note.id,
        { id: note.id, path: note.path, frontmatter: note.frontmatter as unknown as Record<string, unknown>, body: note.body, origin: "vault" },
      ]),
    );
    const publishedPaths = new Set(snapshot.documents.keys());
    for (const change of changes) {
      if (change.kind === "map" || change.kind === "index") publishedPaths.add(change.target);
    }

    for (const change of changes) {
      if (change.action !== "update") continue;
      const existing = await this.vault.read(change.target);
      const id = typeof existing?.frontmatter.id === "string" ? existing.frontmatter.id : "";
      if (change.target.startsWith("sources/")) sources.delete(id);
      else if (change.target.startsWith("wiki/")) knowledge.delete(id);
    }
    for (const entity of stagedEntities) {
      if (entity.origin !== "staged") continue;
      if (entity.path.startsWith("sources/") && isSourceId(entity.id)) sources.set(entity.id, entity);
      if (entity.path.startsWith("wiki/") && isKnowledgeId(entity.id)) knowledge.set(entity.id, entity);
    }

    // 3. Per-entity schema, identity, hash and link checks.
    const sourceIds = new Set(sources.keys());
    const knowledgeIds = new Set(knowledge.keys());
    for (const change of changes) {
      const entity = stagedEntities.find((item) => item.path === change.target);
      if (!entity) continue;
      const doc = {
        path: entity.path,
        frontmatter: entity.frontmatter,
        body: entity.body,
      };
      if (change.action === "update" && change.target.startsWith("sources/")) {
        const published = await this.vault.read(change.target);
        const publishedId = published?.frontmatter.id;
        if (typeof publishedId === "string" && publishedId !== entity.id) {
          errors.push(issue("ID_CHANGED", entity.path, "id", `an update cannot change the id (${publishedId} -> ${entity.id})`, "Keep the published id"));
        }
      }
      if (change.action === "update" && change.target.startsWith("wiki/")) {
        const published = await this.vault.read(change.target);
        const publishedId = published?.frontmatter.id;
        if (typeof publishedId === "string" && publishedId !== entity.id) {
          errors.push(issue("ID_CHANGED", entity.path, "id", `an update cannot change the id (${publishedId} -> ${entity.id})`, "Keep the published id"));
        }
      }
      if (change.target === "index.md" || change.target.startsWith("maps/")) {
        errors.push(...linksCheck(entity, sourceIds, knowledgeIds, publishedPaths).errors);
        continue;
      }
      if (change.target.startsWith("sources/")) {
        const result = await this.checkSourceEntity(doc, snapshot, stagedOriginals.get(change.target), state);
        errors.push(...result.errors);
        if (entity.id !== state.source_id) {
          errors.push(issue("SOURCE_MISMATCH", entity.path, "id", `source id ${entity.id} is not this run's source ${state.source_id}`, "Use the source id reported by /wiki-ingest"));
        }
      } else if (change.target.startsWith("wiki/")) {
        const result = this.checkKnowledgeEntity(doc, sourceIds, knowledgeIds, publishedPaths);
        errors.push(...result.errors);
        warnings.push(...result.warnings);
      } else {
        errors.push(issue("PATH_CONVENTION", entity.path, "target", "candidate target is outside sources/, wiki/, maps/ or index.md", "Choose a target the vault knows about"));
      }
    }

    return {
      ok: errors.length === 0,
      scope: "staged",
      run_id: runId,
      errors,
      warnings,
      checked: changes.length,
    };
  }

  private async checkSourceEntity(
    doc: { path: string; frontmatter: Record<string, unknown>; body: string },
    snapshot: VaultSnapshot,
    stagedOriginal?: string,
    state?: { input_sha256: string; input_original_name: string },
  ): Promise<{ errors: LintIssue[] }> {
    const errors: LintIssue[] = [];
    const schema = this.schemas.source;
    for (const schemaIssue of validateFrontmatter(schema, doc.frontmatter)) {
      errors.push(issue(schemaIssue.code, doc.path, schemaIssue.field, schemaIssue.message));
    }
    const id = doc.frontmatter.id;
    if (typeof id === "string" && !isSourceId(id)) {
      errors.push(issue("ID_INVALID", doc.path, "id", `${id} is not a src-<uuidv7> id`, "Let Core allocate the id"));
    }
    if (typeof id === "string" && sourceNoteStemMismatch(doc.path)) {
      errors.push(issue("FILENAME_MISMATCH", doc.path, "id", "source note must sit at sources/<stem>/<stem>.md", "Rename the note to its stem"));
    }
    if (typeof id === "string") {
      const stem = noteStem(doc.path);
      if (!stemBelongsToId(stem, id, "src")) {
        errors.push(
          stem === id
            ? issue("FILENAME_MISMATCH", doc.path, "id", `${stem} is a legacy id-only name`, "Run node scripts/migrate-filenames.ts <vault> --apply")
            : issue("FILENAME_MISMATCH", doc.path, "id", `${stem} does not end with this id's ${entityTail(id)}`, "Rename the file to its id stem"),
        );
      } else if (!parseEntityStem(stem)?.slug) {
        errors.push(issue("SLUG_REQUIRED", doc.path, "id", `${stem} has no readable slug`, "Pass an English slug; this title has no Latin letters"));
      }
    }
    const originalFile = doc.frontmatter.original_file;
    if (typeof originalFile === "string" && (originalFile.includes("/") || originalFile.includes("\\"))) {
      errors.push(issue("PATH_UNSAFE", doc.path, "original_file", "original_file must be a plain file name", "Use the input file name only"));
    }

    if (stagedOriginal !== undefined && state) {
      if (stagedOriginal !== state.input_original_name) {
        errors.push(issue("SOURCE_MISMATCH", doc.path, "original_file", `original_file must be ${state.input_original_name}`, "Copy the name from the ingest kickoff"));
      }
      if (doc.frontmatter.sha256 !== state.input_sha256) {
        errors.push(issue("HASH_MISMATCH", doc.path, "sha256", "sha256 does not match this run's input hash", "Copy the sha256 from the ingest kickoff"));
      }
      return { errors };
    }

    if (typeof id === "string" && typeof originalFile === "string") {
      const source = snapshot.sources.find((candidate) => candidate.id === id);
      if (!source) {
        errors.push(issue("ORIGINAL_MISSING", doc.path, "original_file", "stored original is missing for this source", "Commit the source before linting the vault"));
      } else {
        await this.hashSource(source.originalPath, doc.frontmatter.sha256, doc.path, errors);
      }
    }
    return { errors };
  }

  private async hashSource(
    originalPath: string,
    recorded: unknown,
    file: string,
    errors: LintIssue[],
  ): Promise<void> {
    try {
      const actual = await sha256File(this.vault.absolute(originalPath));
      if (typeof recorded !== "string" || actual !== recorded) {
        errors.push(issue("HASH_MISMATCH", file, "sha256", "stored original does not match the recorded sha256", "Re-ingest the document or fix the recorded hash"));
      }
    } catch {
      errors.push(issue("ORIGINAL_MISSING", file, "original_file", `stored original ${originalPath} cannot be read`, "Restore the original file"));
    }
  }

  private checkKnowledgeEntity(
    doc: { path: string; frontmatter: Record<string, unknown>; body: string },
    sourceIds: Set<string>,
    knowledgeIds: Set<string>,
    documentPaths: Set<string>,
  ): { errors: LintIssue[]; warnings: LintIssue[] } {
    const errors: LintIssue[] = [];
    const warnings: LintIssue[] = [];
    for (const schemaIssue of validateFrontmatter(this.schemas.knowledge, doc.frontmatter)) {
      errors.push(issue(schemaIssue.code, doc.path, schemaIssue.field, schemaIssue.message));
    }
    const id = doc.frontmatter.id;
    const type = doc.frontmatter.type;
    if (typeof id === "string" && !isKnowledgeId(id)) {
      errors.push(issue("ID_INVALID", doc.path, "id", `${id} is not a kn-<uuidv7> id`, "Let Core allocate the id"));
    }
    if (isKnowledgeType(type) && typeof id === "string") {
      const stem = noteStem(doc.path);
      if (!doc.path.startsWith("wiki/") || !stemBelongsToId(stem, id, "kn")) {
        const legacy = stem === id;
        errors.push(
          legacy
            ? issue("FILENAME_MISMATCH", doc.path, "id", `${stem} is a legacy id-only name`, "Run node scripts/migrate-filenames.ts <vault> --apply")
            : issue("FILENAME_MISMATCH", doc.path, "id", `${stem} does not end with this id's ${entityTail(id)}`, "Rename the file to its id stem"),
        );
      } else if (!parseEntityStem(stem)?.slug) {
        errors.push(issue("SLUG_REQUIRED", doc.path, "id", `${stem} has no readable slug`, "Pass an English slug; this title has no Latin letters"));
      } else {
        const dir = doc.path.split("/")[1] ?? "";
        const expected = { concept: "concepts", method: "methods", topic: "topics", question: "questions" }[type as KnowledgeType];
        if (dir !== expected) {
          errors.push(issue("PATH_CONVENTION", doc.path, "type", `${type} belongs in wiki/${expected}/`, "Move the candidate to the directory matching its type"));
        }
      }
    }
    for (const ref of asStringArray(doc.frontmatter.source_refs)) {
      if (!isSourceId(ref)) {
        errors.push(issue("REF_INVALID", doc.path, "source_refs", `${ref} is not a source id`, "Use a src-<uuidv7> id"));
      } else if (!sourceIds.has(ref)) {
        errors.push(issue("LINK_NOT_FOUND", doc.path, "source_refs", `source ${ref} does not exist`, "Point at a staged or published source"));
      }
    }
    for (const ref of asStringArray(doc.frontmatter.related)) {
      if (!isKnowledgeId(ref)) {
        errors.push(issue("REF_INVALID", doc.path, "related", `${ref} is not a knowledge id`, "Use a kn-<uuidv7> id"));
      } else if (!knowledgeIds.has(ref)) {
        errors.push(issue("LINK_NOT_FOUND", doc.path, "related", `knowledge ${ref} does not exist`, "Point at a staged or published note"));
      }
      if (ref === id) warnings.push(issue("SELF_REFERENCE", doc.path, "related", "note links to itself", "Remove the self reference"));
    }
    const linkResult = linksCheck(
      { id: typeof id === "string" ? id : "", path: doc.path, body: doc.body },
      sourceIds,
      knowledgeIds,
      documentPaths,
    );
    errors.push(...linkResult.errors);
    return { errors, warnings };
  }

  private checkVaultIds(snapshot: VaultSnapshot): LintIssue[] {
    const issues: LintIssue[] = [];
    const byId = new Map<string, string[]>();
    for (const doc of snapshot.documents.values()) {
      const id = doc.frontmatter.id;
      if (typeof id !== "string") continue;
      byId.set(id, [...(byId.get(id) ?? []), doc.path]);
    }
    for (const [id, paths] of byId) {
      if (paths.length > 1) {
        for (const path of paths) {
          issues.push(issue("ID_DUPLICATE", path, "id", `id ${id} appears in ${paths.length} files`, "Keep one file per id"));
        }
      }
    }
    return issues;
  }
}

function linksCheck(
  entity: { id: string; path: string; body: string },
  sourceIds: Set<string>,
  knowledgeIds: Set<string>,
  extraPaths: Set<string>,
): { errors: LintIssue[] } {
  const errors: LintIssue[] = [];
  const links = extractLinks(entity.body);
  const hasPath = (target: string): boolean => extraPaths.has(target);

  for (const target of links.wikilinks) {
    const normalized = normalizeTarget(target);
    if (isSourceId(target) || isKnowledgeId(target)) {
      if (!sourceIds.has(target) && !knowledgeIds.has(target)) {
        errors.push(issue("LINK_NOT_FOUND", entity.path, undefined, `[[${target}]] does not resolve`, "Link to an existing id"));
      }
    } else if (!hasPath(normalized)) {
      errors.push(issue("LINK_NOT_FOUND", entity.path, undefined, `[[${target}]] does not resolve`, "Link to an existing path"));
    }
  }
  for (const target of links.markdownLinks) {
    if (/^[a-z]+:\/\//i.test(target)) continue;
    if (!hasPath(normalizeTarget(target))) {
      errors.push(issue("LINK_NOT_FOUND", entity.path, undefined, `[link](${target}) does not resolve`, "Fix the relative link"));
    }
  }
  return { errors };
}

function noteStem(path: string): string {
  return (path.split("/").pop() ?? path).replace(/\.md$/, "");
}

/** `sources/<stem>/<stem>.md` is the only shape a source note may take. */
function sourceNoteStemMismatch(path: string): boolean {
  const segments = path.split("/");
  return segments.length !== 3 || segments[0] !== "sources" || noteStem(path) !== segments[1];
}

function normalizeTarget(target: string): string {
  const cleaned = target.replace(/^\.\//, "").replace(/^\/+/, "").trim();
  return cleaned.endsWith(".md") || cleaned === "" ? cleaned : `${cleaned}.md`;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function issue(
  code: LintIssueCode,
  file: string,
  field: string | undefined,
  message: string,
  suggestion?: string,
): LintIssue {
  const out: LintIssue = { code, file, message };
  if (field) out.field = field;
  if (suggestion) out.suggestion = suggestion;
  return out;
}
