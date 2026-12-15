import { open, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { WikiConfig } from "../../bootstrap/config.ts";
import { sha256File, sha256Text } from "../validation/hash.ts";

export type VectorConfig = WikiConfig["retrieval"]["retrievers"]["vector"];
export type ModelSelection = { uri: string; identity: string; apiKeyEnv?: string; revision?: string };
let pending = Promise.resolve();

// Model locations and credentials can only come from the host, never a linked vault.
async function resolveProfile(config: VectorConfig, root: string): Promise<ModelSelection> {
  let profiles;
  try {
    profiles = JSON.parse(process.env.PI_WIKI_MODEL_PROFILES ?? "{}");
  } catch {
    throw new Error("Invalid PI_WIKI_MODEL_PROFILES JSON");
  }
  const profile = profiles && Object.hasOwn(profiles, config.profile) && profiles[config.profile];
  if (!profile || profile.mode !== config.mode) throw new Error("No matching host vector profile");
  if (config.mode === "local") {
    if (typeof profile.path !== "string" || !isAbsolute(profile.path) || !profile.path.endsWith(".gguf")) {
      throw new Error("Expected an absolute GGUF path");
    }
    const uri = await realpath(profile.path);
    const file = await open(uri, "r");
    try {
      const magic = Buffer.alloc(4);
      if (!(await file.stat()).isFile() || (await file.read(magic)).bytesRead !== 4 || magic.toString() !== "GGUF") {
        throw new Error("Invalid GGUF file");
      }
    } finally { await file.close(); }
    const digest = await sha256File(uri);
    if (profile.sha256 !== digest) throw new Error("GGUF fingerprint mismatch");
    return { uri, identity: sha256Text(JSON.stringify([uri, digest])) };
  }
  const uri = profile.uri;
  if (config.mode !== "remote" || !Array.isArray(profile.vaults) ||
      !profile.vaults.includes(await realpath(root)) || typeof uri !== "string" ||
      !/^https:\/\/[^?#]+#[^?#]+$/.test(uri) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(profile.apiKeyEnv ?? "")) {
    throw new Error("Remote model not authorized for this library");
  }
  const url = new URL(uri);
  if (url.username || url.password) throw new Error("Credentials must be in the environment");
  return {
    uri, identity: sha256Text(JSON.stringify([uri, profile.revision])),
    apiKeyEnv: profile.apiKeyEnv, revision: profile.revision,
  };
}

// Each QMD store owns a separate native model. Release it before the next library loads.
export function withModel<T>(
  config: VectorConfig,
  root: string,
  fn: (model: ModelSelection) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const job = pending.then(async () => {
    signal?.throwIfAborted();
    const model = await resolveProfile(config, root);
    signal?.throwIfAborted();
    return fn(model);
  });
  pending = job.then(() => {}, () => {});
  return job;
}
