import type { ProjectContext } from "../core/application/core.ts";

/** Host-provided project context: the session cwd and Pi's trust decision. */
export function projectContextFrom(ctx: unknown): ProjectContext {
  const context = ctx as { cwd?: string; isProjectTrusted?: () => boolean };
  if (!context?.cwd) throw new Error("host did not provide a project directory (ctx.cwd)");
  return {
    root: context.cwd,
    trusted: typeof context.isProjectTrusted === "function" ? context.isProjectTrusted() : true,
  };
}
