/**
 * What an MCP tool is here: one TypeBox schema, one thin handler, one flag.
 *
 * A handler returns text, because the tools it wraps already speak in text
 * lines the extension shows the model. The SDK validates the arguments against
 * the schema before the handler runs, so a handler can read them as the
 * schema's `Static` type. `defineTool` is the one place that erases that type
 * back to `unknown`, which is what lets tools with different schemas sit in one
 * array.
 */
import type { Static, TSchema } from "typebox";

/** A tool's answer: the text a client shows its model, and whether it failed. */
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

/** A read-only document a client can fetch without calling a tool. */
export interface ResourceSpec {
  name: string;
  uri: string;
  title: string;
  mimeType: string;
  read(): Promise<string>;
}

/** One server's surface, and the process-lifetime resources behind it. */
export interface Capability {
  name: string;
  tools: ToolSpec[];
  resources: ResourceSpec[];
  close(): void;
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
