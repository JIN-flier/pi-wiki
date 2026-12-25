import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

await rm("dist", { recursive: true, force: true });
await cp("resources", "dist/resources", { recursive: true });
await mkdir("dist/template/.wiki", { recursive: true });
for (const entry of [
  ".obsidian", ".wiki/config.yaml", ".wiki/index.db",
  "inbox", "index.md", "maps", "sources", "wiki",
]) {
  await cp(join("template", entry), join("dist/template", entry), { recursive: true });
}
// npm renames .gitignore to .npmignore on install and would omit index.db.
await cp("template/.gitignore", "dist/template/gitignore.template");
