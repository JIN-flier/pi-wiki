/**
 * Deterministic quality gate. No LLM, no writes, no manifest changes.
 *
 * `staged` validates this run's candidates as if committed and resolves links
 * against the union of candidates and published vault. `vault` validates the
 * published files themselves, including originals and manifest agreement.
 */
import {
  documentKind, entityTail, hasReadableSlug, isKnowledgeId, isSafeRelativePath, isSourceId,
  isSourceNotePath, parseEntityStem, stemBelongsToId,
} from "../domain/identity.ts";
import { isKnowledgeType, KNOWLEDGE_DIRS } from "../domain/knowledge.ts";
import type { IngestWorkspace } from "../ports/ingest-workspace.ts";
import type { ManifestRepository } from "../ports/manifest-repository.ts";
import type { VaultDocument, VaultRepository, VaultSnapshot } from "../ports/vault-repository.ts";
import type { Schemas } from "../adapters/validation/schema-validator.ts";
import { validateFrontmatter } from "../adapters/validation/schema-validator.ts";
import { sha256Document, sha256File } from "../adapters/validation/hash.ts";
import { extractLinks } from "../adapters/validation/link-validator.ts";
import { asStringArray, parseMarkdown } from "../adapters/validation/frontmatter.ts";
import { publishedSnapshot } from "./read-published.ts";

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
  publishedOnly?: boolean;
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
    return request.scope === "vault" ? this.lintVault(request.publishedOnly) : this.lintStaged(request);
  }

  private async lintVault(publishedOnly = false): Promise<LintReport> {
    const vault = await this.vault.snapshot();
    const snapshot = publishedOnly ? publishedSnapshot(vault) : vault;
    const errors: LintIssue[] = [];
    const warnings: LintIssue[] = [];
    const { sourceIds, knowledgeIds, documentPaths, duplicates } = indexDocuments(snapshot.documents);

    for (const doc of snapshot.documents.values()) {
      if (doc.parseError) {
        errors.push(issue("FRONTMATTER_PARSE", doc.path, undefined, doc.parseError, "Fix the YAML frontmatter"));
        continue;
      }
      const kind = documentKind(doc.path);
      if (kind === "source" || kind === "knowledge") {
        const name = noteName(doc.path);
        const slug = name.parsed?.slug;
        if (slug && !hasReadableSlug(slug)) {
          warnings.push(issue("SLUG_REQUIRED", doc.path, "id", "Legacy numeric slug. New names require an ASCII letter."));
        }
        if (!doc.hasFrontmatter) {
          errors.push(issue("FRONTMATTER_PARSE", doc.path, undefined, "missing YAML frontmatter", "Add the required frontmatter"));
          continue;
        }
        this.checkNote(doc, kind, name, errors);
      }
      if (kind === "source") {
        await this.checkOriginal(doc, snapshot, errors);
      } else if (kind === "knowledge") {
        const result = checkKnowledgeLinks(doc, sourceIds, knowledgeIds, documentPaths);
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
        if (publishedOnly) continue;
        errors.push(issue("MANIFEST_MISMATCH", entry.path, "manifest", `manifest entry ${entry.id} points at a missing file`, "Rebuild the manifest from Markdown"));
        continue;
      }
      if (doc.frontmatter.id !== entry.id) {
        const message = publishedOnly ? "manifest id does not match the published file"
          : `manifest id ${entry.id} does not match file id ${String(doc.frontmatter.id)}`;
        errors.push(issue("MANIFEST_MISMATCH", entry.path, "id", message, "Rebuild the manifest from Markdown"));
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

    if (targets) {
      const paths = new Set(changes.flatMap((change) => [change.target, change.staged_path]));
      for (const target of targets) {
        if (!paths.has(target)) errors.push(issue("TARGET_MISSING", target, "target", "No staged candidate matches this path"));
      }
    }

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
      if (change.kind === "knowledge" && change.id !== undefined && change.id !== id) {
        errors.push(issue("ID_CHANGED", doc.path, "id", `expected staged id ${change.id}`, "Keep the allocated or published id"));
      }
      this.checkNote(doc, change.kind, noteName(doc.path), errors);
      if (change.kind === "source") {
        await this.checkOriginal(doc, snapshot, errors, state);
        if (id !== state.source_id || (change.id !== undefined && change.id !== state.source_id)) {
          errors.push(issue("SOURCE_MISMATCH", doc.path, "id", `expected this run's source ${state.source_id}`, "Use the source id reported by /wiki-ingest"));
        }
      } else {
        const result = checkKnowledgeLinks(doc, sourceIds, knowledgeIds, documentPaths);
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

  private checkNote(
    doc: VaultDocument,
    kind: "source" | "knowledge",
    { stem, parsed }: ReturnType<typeof noteName>,
    errors: LintIssue[],
  ) {
    for (const problem of validateFrontmatter(this.schemas[kind], doc.frontmatter)) {
      errors.push(issue(problem.code, doc.path, problem.field, problem.message));
    }
    const { id, type } = doc.frontmatter;
    if (typeof id !== "string") return;
    const prefix = kind === "source" ? "src" : "kn";
    const validId = kind === "source" ? isSourceId(id) : isKnowledgeId(id);
    if (!validId) {
      errors.push(issue("ID_INVALID", doc.path, "id", `${id} is not a ${prefix}-<uuidv7> id`, "Let Core allocate the id"));
    }
    if (kind === "source" && !isSourceNotePath(doc.path)) {
      errors.push(issue("FILENAME_MISMATCH", doc.path, "id", "source note must sit at sources/<stem>/<stem>.md", "Rename the note to its stem"));
    }
    const expected = isKnowledgeType(type) ? KNOWLEDGE_DIRS[type] : undefined;
    if (kind === "knowledge" && !expected) return;
    if ((kind === "knowledge" && documentKind(doc.path) !== kind) || !stemBelongsToId(parsed, id, prefix)) {
      errors.push(issue("FILENAME_MISMATCH", doc.path, "id", `${stem} must use a slug and the id suffix ${entityTail(id)}`, "Rename the file to its id stem"));
    } else if (!parsed?.slug) {
      errors.push(issue("SLUG_REQUIRED", doc.path, "id", `${stem} has no readable slug`, "Pass an English slug containing at least one ASCII letter"));
    } else if (kind === "knowledge" && doc.path.split("/")[1] !== expected) {
      errors.push(issue("PATH_CONVENTION", doc.path, "type", `${type} belongs in wiki/${expected}/`, "Move the candidate to the directory matching its type"));
    }
  }

  private async checkOriginal(
    doc: VaultDocument,
    snapshot: VaultSnapshot,
    errors: LintIssue[],
    state?: { input_sha256: string; input_original_name: string },
  ): Promise<void> {
    const id = doc.frontmatter.id;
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
      return;
    }

    if (typeof id === "string" && typeof originalFile === "string") {
      const source = snapshot.sources.find((candidate) => candidate.id === id);
      if (!source) {
        errors.push(issue("ORIGINAL_MISSING", doc.path, "original_file", "stored original is missing for this source", "Commit the source before linting the vault"));
      } else {
        await this.hashSource(source.originalPath, doc.frontmatter.sha256, doc.path, errors);
      }
    }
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
}

function checkKnowledgeLinks(
  doc: VaultDocument,
  sourceIds: Set<string>,
  knowledgeIds: Set<string>,
  documentPaths: Set<string>,
) {
  const errors: LintIssue[] = [];
  const warnings: LintIssue[] = [];
  const id = doc.frontmatter.id;
  for (const ref of asStringArray(doc.frontmatter.source_refs) ?? []) {
    if (!isSourceId(ref)) {
      errors.push(issue("REF_INVALID", doc.path, "source_refs", `${ref} is not a source id`, "Use a src-<uuidv7> id"));
    } else if (!sourceIds.has(ref)) {
      errors.push(issue("LINK_NOT_FOUND", doc.path, "source_refs", `source ${ref} does not exist`, "Point at a staged or published source"));
    }
  }
  for (const ref of asStringArray(doc.frontmatter.related) ?? []) {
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

function indexDocuments(documents: Map<string, VaultDocument>) {
  const sourceIds = new Set<string>();
  const knowledgeIds = new Set<string>();
  const byId = new Map<string, string[]>();
  for (const doc of documents.values()) {
    const id = doc.frontmatter.id;
    if (typeof id !== "string") continue;
    byId.set(id, [...(byId.get(id) ?? []), doc.path]);
    const kind = documentKind(doc.path);
    if (kind === "source" && isSourceId(id)) sourceIds.add(id);
    if (kind === "knowledge" && isKnowledgeId(id) && isKnowledgeType(doc.frontmatter.type)) knowledgeIds.add(id);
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

function noteName(path: string) {
  const stem = (path.split("/").pop() ?? path).replace(/\.md$/, "");
  return { stem, parsed: parseEntityStem(stem) };
}

function normalizeTarget(target: string): string {
  const cleaned = target.replace(/^\.\//, "").replace(/^\/+/, "").trim();
  return cleaned.endsWith(".md") || cleaned === "" ? cleaned : `${cleaned}.md`;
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
