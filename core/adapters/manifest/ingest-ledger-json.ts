import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { writeJsonAtomic } from "../atomic-json.ts";
import { assertConfinedAbsoluteSync } from "../../bootstrap/paths.ts";
import type { IngestLedger, IngestLedgerData, LedgerEntry } from "../../ports/ingest-ledger.ts";

const VERSION = 1;
const ledgerSchema = Type.Object({
  version: Type.Literal(VERSION),
  updated_at: Type.String(),
  entries: Type.Record(
    Type.String({ pattern: "^[a-f0-9]{64}$" }),
    Type.Object({
      file: Type.String(),
      attempts: Type.Integer({ minimum: 1 }),
      status: Type.Union([Type.Literal("failed"), Type.Literal("quarantined")]),
      last_error: Type.Optional(Type.String()),
      last_run_id: Type.Optional(Type.String()),
      updated_at: Type.String(),
    }),
    { additionalProperties: false },
  ),
});

export class IngestLedgerJson implements IngestLedger {
  private readonly file: string;
  private readonly root: string;

  constructor(root: string, fileName = ".wiki/ingest-ledger.json") {
    this.root = root;
    this.file = join(root, fileName);
  }

  async load(): Promise<IngestLedgerData> {
    try {
      assertConfinedAbsoluteSync(this.root, this.file, "ledger path");
      const parsed: unknown = JSON.parse(await readFile(this.file, "utf8"));
      if (!Value.Check(ledgerSchema, parsed)) throw new Error("invalid ledger format");
      return parsed;
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
        return { version: VERSION, updated_at: "", entries: {} };
      }
      throw new Error(`Cannot load ${this.file}. Repair or restore the ledger before retrying.`, { cause });
    }
  }

  async recordAttempt(input: Parameters<IngestLedger["recordAttempt"]>[0]): Promise<LedgerEntry> {
    const data = await this.load();
    const previous = data.entries[input.sha256];
    if (previous?.last_run_id === input.run_id) return previous;
    const attempts = (previous?.attempts ?? 0) + 1;
    const entry: LedgerEntry = {
      file: input.file,
      attempts,
      status: attempts >= input.maxAttempts ? "quarantined" : "failed",
      last_error: input.error,
      last_run_id: input.run_id,
      updated_at: new Date().toISOString(),
    };
    data.entries[input.sha256] = entry;
    await this.save(data);
    return entry;
  }

  async clear(sha256: string): Promise<void> {
    const data = await this.load();
    if (!(sha256 in data.entries)) return;
    delete data.entries[sha256];
    await this.save(data);
  }

  private async save(data: IngestLedgerData): Promise<void> {
    assertConfinedAbsoluteSync(this.root, this.file, "ledger path");
    await writeJsonAtomic(this.file, { ...data, updated_at: new Date().toISOString() });
  }
}
