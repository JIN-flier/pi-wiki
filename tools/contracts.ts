/** Business arguments shared by Pi and MCP. Only the host may supply project context. */
import { Type, type Static, type TObject } from "typebox";

function contract<S extends TObject>(schema: S) {
  return {
    schema,
    args(input: Static<S>): Static<S> {
      return Object.fromEntries(
        Object.entries(input).filter(([key]) => Object.hasOwn(schema.properties, key)),
      ) as Static<S>;
    },
  };
}

const vault_label = Type.String({ description: "Registered vault label from ~/.pi/pi-wiki.yaml" });
const run_id = Type.String({ description: "Run ID returned when the inbox file was prepared" });
const type = Type.String({ description: "Knowledge type: concept, method, topic, question" });
const slugFormat = "English slug without an extension, e.g. bci-2026. Keep at least one ASCII letter after normalization.";
const runFields = { vault_label, run_id };

export const vault = contract(Type.Object({ vault_label }));
export const run = contract(Type.Object(runFields));
export const search = contract(Type.Object({
  vault_label,
  query: Type.String({ description: "Topic or keywords" }),
  top_k: Type.Optional(Type.Integer({ minimum: 1, description: "How many fused hits to return" })),
}));
export const read = contract(Type.Object({
  vault_label,
  id: Type.Optional(Type.String({ description: "Entity id, e.g. kn-... or src-..." })),
  path: Type.Optional(Type.String({ description: "Vault-relative path, e.g. maps/EEG.md" })),
}));
export const stageWrite = contract(Type.Object({
  ...runFields,
  kind: Type.String({ description: "source, knowledge, map or index" }),
  action: Type.Optional(Type.String({ description: "create (default) or update" })),
  id: Type.Optional(Type.String({ description: "Allocated or published knowledge ID. A source ID must match the run." })),
  type: Type.Optional(type),
  target: Type.Optional(Type.String({ description: "Map name or explicit target for map candidates" })),
  slug: Type.Optional(Type.String({
    description: `${slugFormat} Required on the first write of a new note if its title yields no ASCII letters.`,
  })),
  content: Type.String({ description: "Complete Markdown file, including YAML frontmatter" }),
}));
export const stageRead = contract(Type.Object({
  ...runFields,
  target: Type.Optional(Type.String({ description: "Vault-relative target path" })),
  path: Type.Optional(Type.String({ description: "Staged path inside the run, e.g. changes/wiki/..." })),
}));
export const allocateId = contract(Type.Object({
  ...runFields, type,
  slug: Type.Optional(Type.String({ description: `${slugFormat} Optional path preview only.` })),
}));
export const lint = contract(Type.Object({
  vault_label,
  scope: Type.Optional(Type.Union([Type.Literal("staged"), Type.Literal("vault")], { default: "staged" })),
  run_id: Type.Optional(Type.String({ description: "Required when scope is staged" })),
  target: Type.Optional(Type.Array(Type.String(), { description: "Limit staged checks to these target paths" })),
}));
export function lintArgs(input: Static<typeof lint.schema>) {
  return { ...lint.args(input), scope: input.scope ?? "staged" };
}
export const abandon = contract(Type.Object({
  ...runFields,
  failure_reason: Type.Optional(Type.String({
    minLength: 1,
    description: "Only for an irreparable input. Record one failed attempt. Omit for cancellation.",
  })),
}));
export const index = contract(Type.Object({
  vault_label,
  action: Type.Optional(Type.Union([Type.Literal("sync"), Type.Literal("rebuild")], { default: "sync" })),
}));
