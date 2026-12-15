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
import type { VaultDocument, VaultRepository, VaultSnapshot } from "../ports/vault-repository.ts";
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
    const { sourceIds, knowledgeIds, documentPaths, duplicates } = indexDocuments(snapshot.documents);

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
        errors.push(...linksCheck(doc, sourceIds, knowledgeIds, documentPaths).errors);
      }
    }

    errors.push(...duplicates);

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
    const targets = request.target?.length ? new Set(request.target) : undefined;
    const allChanges = await workspace.listChanges();
    const changes = allChanges.filter(
      (change) => !targets || targets.has(change.target) || targets.has(change.staged_path),
    );

    if (!targets && changes.filter((change) => change.kind === "source").length !== 1) {
      errors.push(issue("SOURCE_MISMATCH", runId, "source_id", "a complete run needs exactly one source", "Stage this run's source note"));
    }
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
          const current = snapshot.documents.get(change.target);
          const currentHash = current && sha256Document(current);
          if (currentHash !== change.base_sha256) {
            errors.push(issue("STALE_BASE", change.staged_path, "target", `${change.target} changed since it was staged`, "Re-read the published file and stage the update again"));
          }
        }
      }
    }

    // Resolve references against the post-commit view, even for single-file lint.
    const staged = new Map<string, VaultDocument>();
    for (const change of allChanges) {
      const text = await workspace.readCandidate(change.staged_path);
      if (text === null) {
        if (seenTargets.has(change.target)) {
          errors.push(issue("CHANGE_MANIFEST_INVALID", change.staged_path, "staged_path", "candidate file is missing", "Write the candidate again"));
        }
        continue;
      }
      staged.set(change.target, { path: change.target, ...parseMarkdown(text) });
    }
    const documents = new Map([...snapshot.documents, ...staged]);
    const { sourceIds, knowledgeIds, documentPaths, duplicates } = indexDocuments(documents);
    errors.push(...duplicates.filter((error) => !targets || seenTargets.has(error.file)));

    for (const change of changes) {
      const doc = staged.get(change.target);
      if (!doc) continue;
      if (doc.parseError) {
        errors.push(issue("FRONTMATTER_PARSE", doc.path, undefined, doc.parseError, "Fix the YAML frontmatter"));
        continue;
      }
      if (change.kind === "map" || change.kind === "index") {
        errors.push(...linksCheck(doc, sourceIds, knowledgeIds, documentPaths).errors);
        continue;
      }
      const id = doc.frontmatter.id;
      const publishedId = snapshot.documents.get(doc.path)?.frontmatter.id;
      if (change.action === "update" && typeof publishedId === "string" && publishedId !== id) {
        errors.push(issue("ID_CHANGED", doc.path, "id", `an update cannot change the id (${publishedId} -> ${String(id)})`, "Keep the published id"));
      }
      if (change.kind === "source") {
        const result = await this.checkSourceEntity(doc, snapshot, state);
        errors.push(...result.errors);
        if (id !== state.source_id || (change.id !== undefined && change.id !== state.source_id)) {
          errors.push(issue("SOURCE_MISMATCH", doc.path, "id", `expected this run's source ${state.source_id}`, "Use the source id reported by /wiki-ingest"));
        }
      } else {
        if (change.id !== undefined && change.id !== id) {
          errors.push(issue("ID_CHANGED", doc.path, "id", `expected staged id ${change.id}`, "Keep the allocated or published id"));
        }
        const result = this.checkKnowledgeEntity(doc, sourceIds, knowledgeIds, documentPaths);
        errors.push(...result.errors);
        warnings.push(...result.warnings);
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

    if (state) {
      if (originalFile !== state.input_original_name) {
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
    errors.push(...linksCheck(doc, sourceIds, knowledgeIds, documentPaths).errors);
    return { errors, warnings };
  }
}

function indexDocuments(documents: Map<string, VaultDocument>) {
  const sourceIds = new Set<string>();
  const knowledgeIds = new Set<string>();
  const byId = new Map<string, string[]>();
  for (const doc of documents.values()) {
    const id = doc.frontmatter.id;
    if (typeof id !== "string") continue;
    byId.set(id, [...(byId.get(id) ?? []), doc.path]);
    if (doc.path.startsWith("sources/") && isSourceId(id)) sourceIds.add(id);
    if (doc.path.startsWith("wiki/") && isKnowledgeId(id) && isKnowledgeType(doc.frontmatter.type)) knowledgeIds.add(id);
  }
  const duplicates: LintIssue[] = [];
  for (const [id, paths] of byId) {
    if (paths.length < 2) continue;
    for (const path of paths) {
      duplicates.push(issue("ID_DUPLICATE", path, "id", `id ${id} appears in ${paths.length} files`, "Keep one file per id"));
    }
  }
  return { sourceIds, knowledgeIds, documentPaths: new Set(documents.keys()), duplicates };
}

function linksCheck(
  entity: { path: string; body: string },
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
