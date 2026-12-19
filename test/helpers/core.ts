/**
 * Shared fixtures for Core, Pi and MCP tests.
 *
 * Every fixture creates its own temporary HOME and project directory, so no
 * test touches the operator's real ~/.pi/pi-wiki.yaml or knowledge bases.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createWikiCore, type WikiCore } from "../../core/application/core.ts";
import { readProjectConfigDisk } from "../../core/bootstrap/project-config.ts";
import { describeLabelFormat } from "../../core/bootstrap/registry.ts";

export async function tempDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export async function makeHome(t: TestContext): Promise<string> {
  return tempDir(t, "pi-wiki-home-");
}

export function registryText(vaults: Record<string, string>, port?: number): string {
  const lines = ["version: 1"];
  if (port !== undefined) lines.push("server:", `  port: ${port}`);
  const entries = Object.entries(vaults);
  if (entries.length === 0) {
    lines.push("vaults: {}");
  } else {
    lines.push("vaults:");
    for (const [label, path] of entries) {
      lines.push(`  ${label}:`, `    path: ${JSON.stringify(path)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function writeRegistry(home: string, vaults: Record<string, string>, port?: number): Promise<string> {
  await mkdir(join(home, ".pi"), { recursive: true });
  const file = join(home, ".pi", "pi-wiki.yaml");
  await writeFile(file, registryText(vaults, port), "utf8");
  return file;
}

export async function writeProjectConfig(
  project: string,
  config: { managed?: string[]; linked?: string[] },
): Promise<string> {
  await mkdir(join(project, ".pi"), { recursive: true });
  const file = join(project, ".pi", "pi-wiki.json");
  await writeFile(
    file,
    `${JSON.stringify({ "managed-vaults": config.managed ?? [], "linked-vaults": config.linked ?? [] }, null, 2)}\n`,
    "utf8",
  );
  return file;
}

export async function readProject(project: string) {
  return readProjectConfigDisk(join(project, ".pi", "pi-wiki.json"));
}

export interface World {
  home: string;
  project: string;
  core: WikiCore;
}

export async function makeWorld(
  t: TestContext,
  options: { vaults?: Record<string, string>; managed?: string[]; linked?: string[]; project?: string; port?: number } = {},
): Promise<World & { project: string }> {
  const home = await makeHome(t);
  const project = options.project ?? join(home, "project");
  await mkdir(project, { recursive: true });
  await writeRegistry(home, options.vaults ?? {}, options.port);
  if (options.managed || options.linked) {
    await writeProjectConfig(project, {
      ...(options.managed ? { managed: options.managed } : {}),
      ...(options.linked ? { linked: options.linked } : {}),
    });
  }
  const core = createWikiCore({ home });
  t.after(() => core.close());
  return { home, project, core };
}

/** A minimal readable vault directory for query/read fixtures. */
export async function makeMinimalVault(t: TestContext, parent: string, name: string): Promise<string> {
  void t;
  const root = join(parent, name);
  await mkdir(join(root, ".wiki"), { recursive: true });
  await mkdir(join(root, "wiki"), { recursive: true });
  await mkdir(join(root, "sources"), { recursive: true });
  await mkdir(join(root, "maps"), { recursive: true });
  await mkdir(join(root, "inbox"), { recursive: true });
  await writeFile(join(root, ".wiki", "config.yaml"), "schema:\n  version: 1\n", "utf8");
  await writeFile(join(root, "index.md"), "# Knowledge Base\n", "utf8");
  await writeFile(join(root, ".gitignore"), ".wiki/index.db\n", "utf8");
  return root;
}

export { describeLabelFormat };
export async function readText(path: string): Promise<string> {
  return readFile(path, "utf8");
}
