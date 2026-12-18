# Chinese and bilingual retrieval

Use Node 24 and `npm ci`. The locked `@tobilu/qmd` 2.9.0 SDK uses native
`better-sqlite3`, `sqlite-vec` and `node-llama-cpp` packages. Keep platform
dependencies installed even if embeddings are disabled. No QMD server is
required.

## Upgrade an existing vault

1. Stop other writers and back up the vault. Ignore `.wiki/previous-index-*/`
   in existing vaults. If you moved `index.database`, ignore the equivalent
   paths and SQLite sidecars there.
2. Register the vault by a globally unique label in `~/.pi/pi-wiki.yaml` and
   declare it in the project's `.pi/pi-wiki.json` (`managed-vaults` for the
   owner, `linked-vaults` for other projects). The runtime no longer accepts a
   raw vault root path.
3. From the package checkout run `npm run rebuild:index -- <vault_label>` as
   the owner. The first rebuild or sync saves a recognized legacy index under
   `previous-index-*/` next to the database. The backup can contain old note
   text. Protect it like the vault.
4. Restart Pi or the HTTP MCP server after changing host-level configuration.
   Repeat rebuild for each vault from its owning project. Search never creates
   a missing index or upgrades an old one. Wiki can still answer if the database
   is unavailable.

A vault's config change invalidates its cached container; a registry label
remap invalidates the old mapping and a waiting operation re-reads config
before writing. Read-only search/read/lint never triggers transaction recovery,
content repair or index rebuild; QMD may still update its SQLite cache/journal
files, which is distinct from vault content bytes.

BM25 and Wiki work without a model. To match another language, add an alias
such as `aliases: ["transaction rollback"]` to a Chinese note, or
`aliases: ["向量检索"]` to an English note. Sync as the owner. Without shared
terms or aliases, BM25 cannot translate. Related notes can still appear
through Wiki links.

## Choose a model

Merge this block into `.wiki/config.yaml`. The default mode is `off`.
The other modes are `local` and `remote`. The profile name refers to
`PI_WIKI_MODEL_PROFILES` in the Pi, MCP or rebuild process environment.

```yaml
retrieval:
  retrievers:
    vector:
      mode: local
      profile: smoke
      top_k: 3
      timeout_ms: 30000
  fusion:
    rrf_k: 60
```

For local inference, supply a trusted multilingual GGUF file on the host.
The following example uses Qwen3-Embedding-0.6B Q4_K_M from
[smarttasks](https://huggingface.co/smarttasks/Qwen3-Embedding-0.6B-GGUF).
Change the path and verify the digest independently before loading a model.

```sh
export PI_WIKI_MODEL_PROFILES='{"smoke":{"mode":"local","path":"/models/Qwen3-Embedding-0.6B-Q4_K_M.gguf","sha256":"17c3e3f2eaabc6e321702b4a13680d042e72afc5d602f359f27a670c3e54718c"}}'
export QMD_LLAMA_GPU=off
node scripts/lab/check-local-qmd.ts
npm run rebuild:index -- <vault_label>
```

The check uses two temporary published notes with no aliases. It blocks
fetch and checks both target ranks and context IDs. The model loads in
process. pi-wiki serializes model use, hashes the file for each operation
and closes each store afterwards. The process defaults to
`QMD_EMBED_PARALLELISM=1` and `QMD_EMBED_CONTEXT_SIZE=512` unless set before
SDK import. These controls do not guarantee a 1 GiB ceiling.

For remote inference, explicitly authorize the canonical path of each vault.
Use `mode: remote` and `profile: approved` in that vault's config. Selecting a
`vault_label` never grants remote egress: the host profile must name the real
canonical path in `vaults` and supply the key through its environment. The
following example describes the configuration only. Remote inference has not
been exercised against a network endpoint.

```sh
export PI_WIKI_MODEL_PROFILES='{"approved":{"mode":"remote","uri":"https://example.org/v1#model-id","apiKeyEnv":"EMBEDDING_KEY","revision":"1","vaults":["/absolute/path/to/vault"]}}'
```

Set `EMBEDDING_KEY` through your host secret manager. This permission lets the
endpoint receive published titles, tags, aliases, summaries and body chunks
during indexing, and user questions during search, including questions from a
linked project. Never grant it to a vault whose content or questions must stay
local. A vault cannot set the endpoint or key. Bump `revision` when the
deployment changes and rebuild. Restart the host to revoke access.

## Diagnose and roll back

- The SDK stores FTS5 and vectors in one SQLite file. Indexing uses up to
  8,000 body characters per document. Chunks span 352 code points with 32
  overlapping. Query context reads up to 6,000 body characters independently.
  A hit can therefore cite a note without including the matching passage.
- Search checks published content again. Withdrawal, deletion or changed
  indexed fields invalidate stale hits before the next owner sync.
  Sync updates active chunks. Rebuild to remove inactive index data.
- Vector search falls back to the remaining enabled channels on a missing
  profile, authorization failure, timeout or model mismatch. Check `failures`
  and `vectorError`. The timeout covers query waiting and is also passed to
  the SDK for the whole embedding run. Native work may finish later.
  Increase it for larger builds. No automatic switch to a network provider
  occurs. Top-k and RRF defaults are starting values. Nearest neighbours
  can be unrelated even when no answer exists.
- To disable embeddings, set `mode: off` and restart. Rebuild in off mode to
  discard stored vectors. For a full rollback, stop readers and writers,
  move the database and its journals aside together, restore the old package
  and configuration without `vector`, then rebuild from current Markdown
  using that version. Only restore a previous database if the notes still
  match that snapshot.
