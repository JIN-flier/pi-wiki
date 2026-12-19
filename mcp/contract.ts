/**
 * What an MCP tool is here: one TypeBox schema, one thin handler, one flag.
 *
 * The adapter receives only Core's business interface. Transport types, MCP
 * SDK types and Pi host types stay in this layer.
 */
import type { Static, TSchema } from "typebox";

export interface ToolOutcome {
  text: string;
  isError?: boolean;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** False for a tool that only reads. Advertised as `readOnlyHint`. */
  mutates: boolean;
  /** TypeBox schema. Emits plain JSON Schema with no `~standard` key. */
  input: TSchema;
  run(args: unknown): Promise<ToolOutcome>;
}

export function defineTool<S extends TSchema>(spec: {
  name: string;
  description: string;
  mutates: boolean;
  input: S;
  run(args: Static<S>): Promise<ToolOutcome>;
}): ToolSpec {
  return {
    name: spec.name,
    description: spec.description,
    mutates: spec.mutates,
    input: spec.input,
    run: (args) => spec.run(args as Static<S>),
  };
}
