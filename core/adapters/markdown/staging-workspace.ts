/**
 * Staging workspace adapter: the only place an ingest run may write candidates.
 *
 * A candidate mirrors the vault-relative path it will take after commit, so
 * "what will land" is readable straight off the directory tree.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isSafeRelativePath } from "../../domain/identity.ts";
import type {
  CandidateInput,
  IngestState,
  IngestWorkspace,
  StagedChange,
} from "../../ports/ingest-workspace.ts";

export const CHANGE_MANIFEST_FILE = "change-manifest.json";
export const STATE_FILE = "state.json";
export const CHANGES_DIR = "changes";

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
    } catch {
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
    } catch {
      return [];
    }
  }

  async readState(): Promise<IngestState> {
    return JSON.parse(await readFile(join(this.runDir, STATE_FILE), "utf8")) as IngestState;
  }

  async saveState(state: IngestState): Promise<void> {
    await mkdir(this.runDir, { recursive: true });
    await writeFile(join(this.runDir, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, "utf8");
  }

  async listChanges(): Promise<StagedChange[]> {
    return (await this.readManifest()).changes;
  }

  async readCandidate(stagedPath: string): Promise<string | null> {
    if (!isSafeRelativePath(stagedPath)) return null;
    try {
      return await readFile(join(this.runDir, stagedPath), "utf8");
    } catch {
      return null;
    }
  }

  async readCandidateByTarget(target: string): Promise<string | null> {
    if (!isSafeRelativePath(target)) return null;
    return this.readCandidate(`${CHANGES_DIR}/${target}`);
  }

  async writeCandidate(input: CandidateInput): Promise<StagedChange> {
    if (!isSafeRelativePath(input.target)) throw new Error(`unsafe staging target: ${input.target}`);
    const stagedPath = `${CHANGES_DIR}/${input.target}`;
    const absolute = join(this.runDir, stagedPath);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, input.content, "utf8");

    const change: StagedChange = {
      target: input.target,
      action: input.action,
      kind: input.kind,
      staged_path: stagedPath,
    };
    if (input.id) change.id = input.id;
    const existing = await this.readManifest();
    const previous = existing.changes.find((entry) => entry.target === input.target);
    if (previous?.base_sha256) change.base_sha256 = previous.base_sha256;
    existing.changes = [...existing.changes.filter((entry) => entry.target !== input.target), change];
    await this.writeManifest(existing);
    return change;
  }

  async removeCandidate(stagedPath: string): Promise<void> {
    if (!isSafeRelativePath(stagedPath)) return;
    await rm(join(this.runDir, stagedPath), { force: true });
    const manifest = await this.readManifest();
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
    try {
      return JSON.parse(
        await readFile(join(this.runDir, CHANGE_MANIFEST_FILE), "utf8"),
      ) as ChangeManifest;
    } catch {
      return { run_id: this.runId, changes: [] };
    }
  }

  private async writeManifest(manifest: ChangeManifest): Promise<void> {
    await mkdir(this.runDir, { recursive: true });
    await writeFile(
      join(this.runDir, CHANGE_MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
  }
}
