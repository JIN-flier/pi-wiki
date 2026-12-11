/**
 * Ingest ledger adapter: `.wiki/ingest-ledger.json`.
 *
 * The file is a failure counter, not a source of truth. It is written through a
 * temporary file and a rename, so a crash mid-write leaves the previous file
 * intact; a missing or unparsable file reads as "no failures yet".
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { IngestLedger, IngestLedgerData, LedgerEntry } from "../../ports/ingest-ledger.ts";

const VERSION = 1;

export class IngestLedgerJson implements IngestLedger {
  private readonly file: string;

  constructor(root: string, fileName = ".wiki/ingest-ledger.json") {
    this.file = join(root, fileName);
  }

  async load(): Promise<IngestLedgerData> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as IngestLedgerData;
      return {
        version: VERSION,
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : "",
        entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {},
      };
    } catch {
      return { version: VERSION, updated_at: "", entries: {} };
    }
  }

  async recordAttempt(input: {
    sha256: string;
    file: string;
    error: string;
    maxAttempts: number;
  }): Promise<LedgerEntry> {
    const data = await this.load();
    const previous = data.entries[input.sha256];
    const attempts = (previous?.attempts ?? 0) + 1;
    const entry: LedgerEntry = {
      file: input.file,
      attempts,
      status: attempts >= input.maxAttempts ? "quarantined" : "failed",
      last_error: input.error,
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
    await mkdir(dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    await writeFile(
      temp,
      `${JSON.stringify({ ...data, version: VERSION, updated_at: new Date().toISOString() }, null, 2)}\n`,
      "utf8",
    );
    await rename(temp, this.file);
  }
}
