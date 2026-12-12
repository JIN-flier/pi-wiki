/**
 * A minimal fake for the Pi extension API: records command handlers, tool
 * definitions and user messages, so command and tool layers can be driven
 * without a session or a model.
 */
export interface FakeTool {
  name: string;
  execute(
    id: string,
    params: Record<string, unknown>,
    signal: undefined,
    onUpdate: undefined,
    ctx: { cwd: string; hasUI: boolean },
  ): Promise<{ content: Array<{ text: string }>; details: unknown; isError?: boolean }>;
}

export interface FakeCommand {
  handler: (args: string, ctx: unknown) => Promise<void>;
}

export function fakePi(): {
  pi: Record<string, unknown>;
  tools: Map<string, FakeTool>;
  commands: Map<string, FakeCommand>;
  sent: string[];
  notices: string[];
} {
  const tools = new Map<string, FakeTool>();
  const commands = new Map<string, FakeCommand>();
  const sent: string[] = [];
  const notices: string[] = [];
  const pi = {
    registerTool: (definition: FakeTool) => tools.set(definition.name, definition),
    registerCommand: (name: string, options: FakeCommand) => commands.set(name, options),
    on: () => undefined,
    sendUserMessage: async (text: string) => {
      sent.push(text);
    },
  };
  return { pi, tools, commands, sent, notices };
}

export function commandContext(root: string, notices: string[] = [], trusted = true): unknown {
  return {
    cwd: root,
    hasUI: true,
    isProjectTrusted: () => trusted,
    ui: {
      notify: (message: string) => {
        notices.push(message);
      },
    },
  };
}

export const toolContext = (root: string) => ({ cwd: root, hasUI: false });
