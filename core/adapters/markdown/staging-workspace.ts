/**
 * Staging workspace adapter: the only place an ingest run may write candidates.
 *
 * A candidate mirrors the vault-relative path it will take after commit, so
 * "what will land" is readable straight off the directory tree.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { writeJsonAtomic } from "../atomic-json.ts";
import { assertConfinedAbsoluteSync } from "../../bootstrap/paths.ts";
import { documentKind, isSafeRelativePath } from "../../domain/identity.ts";
import type {
  CandidateInput,
  IngestState,
  IngestWorkspace,
  StagedChange,
} from "../../ports/ingest-workspace.ts";

export const CHANGE_MANIFEST_FILE = "change-manifest.json";
export const STATE_FILE = "state.json";
export const CHANGES_DIR = "changes";

const manifestSchema = Type.Object({
  run_id: Type.String(),
  changes: Type.Array(Type.Object({
    target: Type.String(),
    action: Type.Union([Type.Literal("create"), Type.Literal("update")]),
    kind: Type.Union([Type.Literal("source"), Type.Literal("knowledge"), Type.Literal("map"), Type.Literal("index")]),
    staged_path: Type.String(),
    id: Type.Optional(Type.String()),
    base_sha256: Type.Optional(Type.String()),
  })),
});

function validChange(change: StagedChange): boolean {
  if (!isSafeRelativePath(change.target) || !change.target.endsWith(".md")) return false;
  if (change.staged_path !== `${CHANGES_DIR}/${change.target}`) return false;
  return documentKind(change.target) === change.kind;
}

interface ChangeManifest {
  run_id: string;
  changes: StagedChange[];
}

export class StagingWorkspace implements IngestWorkspace {
  readonly runId: string;
  readonly runDir: string;

  constructor(runDir: string, runId: string) {
    this.runDir = runDir;
    this.runId = runId;
  }

  static async create(stagingRoot: string, state: IngestState): Promise<StagingWorkspace> {
    const runDir = join(stagingRoot, `ingest-${state.run_id}`);
    await mkdir(join(runDir, CHANGES_DIR), { recursive: true });
    const workspace = new StagingWorkspace(runDir, state.run_id);
    await workspace.saveState(state);
    await workspace.writeManifest({ run_id: state.run_id, changes: [] });
    return workspace;
  }

  static async open(stagingRoot: string, runId: string): Promise<StagingWorkspace | null> {
    const runDir = join(stagingRoot, `ingest-${runId}`);
    try {
      await readFile(join(runDir, STATE_FILE), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
    return new StagingWorkspace(runDir, runId);
  }

  static async listRuns(stagingRoot: string): Promise<string[]> {
    try {
      const entries = await readdir(stagingRoot, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isDirectory() && entry.name.startsWith("ingest-"))
        .map((entry) => entry.name.slice("ingest-".length))
        .sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
  }

  async readState(): Promise<IngestState> {
    return JSON.parse(await readFile(join(this.runDir, STATE_FILE), "utf8")) as IngestState;
  }

  async saveState(state: IngestState): Promise<void> {
    await writeJsonAtomic(join(this.runDir, STATE_FILE), state);
  }

  async listChanges(): Promise<StagedChange[]> {
    return (await this.readManifest()).changes;
  }

  async readCandidate(stagedPath: string): Promise<string | null> {
    if (!isSafeRelativePath(stagedPath)) return null;
    try {
      const absolute = assertConfinedAbsoluteSync(this.runDir, join(this.runDir, stagedPath));
      return await readFile(absolute, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return null;
    }
  }

  async readCandidateByTarget(target: string): Promise<string | null> {
    if (!isSafeRelativePath(target)) return null;
    return this.readCandidate(`${CHANGES_DIR}/${target}`);
  }

  async writeCandidate(input: CandidateInput): Promise<StagedChange> {
    const change: StagedChange = {
      target: input.target,
      action: input.action,
      kind: input.kind,
      staged_path: `${CHANGES_DIR}/${input.target}`,
    };
    if (input.id) change.id = input.id;
    if (!validChange(change)) throw new Error(`unsafe staging target: ${input.target}`);
    const existing = await this.readManifest();
    const absolute = assertConfinedAbsoluteSync(this.runDir, join(this.runDir, change.staged_path));
    await mkdir(dirname(absolute), { recursive: true });
    assertConfinedAbsoluteSync(this.runDir, absolute);
    await writeFile(absolute, input.content, "utf8");

    const previous = existing.changes.find((entry) => entry.target === input.target);
    if (previous?.base_sha256) change.base_sha256 = previous.base_sha256;
    existing.changes = [...existing.changes.filter((entry) => entry.target !== input.target), change];
    await this.writeManifest(existing);
    return change;
  }

  async removeCandidate(stagedPath: string): Promise<void> {
    if (!isSafeRelativePath(stagedPath)) return;
    const manifest = await this.readManifest();
    await rm(join(this.runDir, stagedPath), { force: true });
    manifest.changes = manifest.changes.filter((entry) => entry.staged_path !== stagedPath);
    await this.writeManifest(manifest);
  }

  async candidatePaths(): Promise<string[]> {
    return (await this.readManifest()).changes.map((change) => join(this.runDir, change.staged_path));
  }

  async recordBaseHashes(base: Map<string, string | undefined>): Promise<void> {
    const manifest = await this.readManifest();
    for (const change of manifest.changes) {
      const hash = base.get(change.target);
      if (hash) change.base_sha256 = hash;
    }
    await this.writeManifest(manifest);
  }

  async cleanup(): Promise<void> {
    await rm(this.runDir, { recursive: true, force: true });
  }

  private async readManifest(): Promise<ChangeManifest> {
    const file = join(this.runDir, CHANGE_MANIFEST_FILE);
    let manifest: unknown;
    try {
      manifest = JSON.parse(await readFile(file, "utf8"));
    } catch (cause) {
      throw new Error(`Cannot read ${file}: ${String(cause)}`, { cause });
    }
    if (!Value.Check(manifestSchema, manifest) || manifest.run_id !== this.runId || !manifest.changes.every(validChange)) {
      throw new Error(`Invalid changes or run id in ${file}`);
    }
    return manifest;
  }

  private async writeManifest(manifest: ChangeManifest): Promise<void> {
    await writeJsonAtomic(join(this.runDir, CHANGE_MANIFEST_FILE), manifest);
  }
}
