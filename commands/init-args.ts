export interface InitArgs {
  vault_label: string;
  vault_path: string;
  project?: string;
}

export function parseInitTokens(tokens: string[], source: "cli" | "pi"): InitArgs | { error: string } {
  const usage = source === "cli"
    ? "usage: node scripts/init-vault.ts <vault_label> <vault_path> [--project <dir>]"
    : "usage: /wiki-init <vault_label> <vault_path>";
  const values: Partial<InitArgs> = {};
  const positional: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    let key: keyof InitArgs;
    if (token === "--label" || token === "--vault-label") key = "vault_label";
    else if (token === "--path" || token === "--vault-path") key = "vault_path";
    else if (token === "--project" && source === "cli") key = "project";
    else return { error: `unknown option ${token}. ${usage}` };
    if (values[key] !== undefined) return { error: `duplicate option for ${key}` };
    const value = tokens[++index];
    if (!value || value.startsWith("--")) return { error: `${token} needs a value. ${usage}` };
    values[key] = value;
  }
  const vault_label = values.vault_label ?? positional.shift();
  const vault_path = values.vault_path ?? positional.shift();
  if (!vault_label || !vault_path || positional.length > 0) return { error: usage };
  return { vault_label, vault_path, ...(values.project ? { project: values.project } : {}) };
}
