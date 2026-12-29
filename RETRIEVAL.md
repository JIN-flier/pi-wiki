# Retrieval

Try `/wiki-query "向量检索" --top-k 5` in Pi or [`wiki_read_search`](mcp/README.md#connect-and-search)
over MCP. By default (`mode: off`), BM25 matches keywords and wiki links
lead to related notes. Neither needs an embedding model.

## Enable embedding search

1. Merge these settings into the vault's `.wiki/config.yaml`. For remote
   inference change `mode` to `remote` and `profile` to `approved`.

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

2. Set `PI_WIKI_MODEL_PROFILES` as shown below in each host that builds or
   queries the index (Pi, MCP or CLI). Restart hosts after environment changes.
3. [Rebuild the index](#sync-or-rebuild) and repeat your query.

### Local embeddings

Use a trusted multilingual GGUF file. This example uses
[Qwen3-Embedding-0.6B Q4_K_M from smarttasks](https://huggingface.co/smarttasks/Qwen3-Embedding-0.6B-GGUF).
Adjust the path and verify the digest independently before loading it.

```sh
export PI_WIKI_MODEL_PROFILES='{"smoke":{"mode":"local","path":"/models/Qwen3-Embedding-0.6B-Q4_K_M.gguf","sha256":"17c3e3f2eaabc6e321702b4a13680d042e72afc5d602f359f27a670c3e54718c"}}'
export QMD_LLAMA_GPU=off
node scripts/lab/check-local-qmd.ts
```

The probe blocks fetch and checks ranks and context IDs for two temporary
published notes without aliases. pi-wiki serializes in-process inference,
hashes the model on each operation and closes each store afterward.
To change the defaults (`QMD_EMBED_PARALLELISM=1` and
`QMD_EMBED_CONTEXT_SIZE=512`), set them before SDK import. Neither setting
guarantees a 1 GiB memory ceiling.

### Remote embeddings

**Only authorize vaults whose content and questions may leave the host.**
The endpoint receives published titles, tags, aliases, summaries and body
chunks during indexing, and questions during search, including those from
linked projects. This configuration example has not been tested against a
live remote endpoint.

```sh
export PI_WIKI_MODEL_PROFILES='{"approved":{"mode":"remote","uri":"https://example.org/v1#model-id","apiKeyEnv":"EMBEDDING_KEY","revision":"1","vaults":["/absolute/path/to/vault"]}}'
```

Set the URI and list each authorized canonical vault path in `vaults`.
A label alone grants no permission. The host controls the endpoint and
supplies `EMBEDDING_KEY` through its secret manager. On deployment changes,
increment `revision` and rebuild. To revoke access, remove the authorization
and restart the host.

## Sync or rebuild

Use `wiki_index` in Pi or `wiki_write_index` over MCP.

- **`action: sync`** updates active chunks. Search checks hits against
  published content and drops withdrawn, deleted or changed entries
  even before sync.
- **`action: rebuild`** replaces missing indexes, applies model changes
  and removes inactive data. From the checkout, specify the managing project.

  ```sh
  npm run rebuild:index -- review-notes --project ~/work/review
  ```

To disable embeddings, set `mode: off` and restart. Rebuild to discard vectors.

For CLI commands and probes, use Node 24 and `npm ci`. The locked
`@tobilu/qmd` 2.9.0 SDK needs the native `better-sqlite3`, `sqlite-vec`
and `node-llama-cpp` dependencies even with vectors off. No QMD server
is required. QMD stores FTS5 and vectors in one SQLite file. Chunks span
352 code points with 32 overlapping.

## Ranking and troubleshooting

Reciprocal rank fusion (RRF) merges BM25, wiki link and optional vector
rankings. BM25 and vector `top_k` limit their candidates. Wiki `top_k` caps
the matching seed notes. The link walk follows at most two hops and returns
up to `min(60, 3 × top_k)` nodes including seeds.

With one open vault, `fusionScore` sums the contributions of matching
retrievers using the vault's `rrf_k`. For example, two first-place matches
with `rrf_k: 60` score `2/61`. With multiple open vaults, the final score
uses the rank within each vault and a fixed cross-vault RRF constant of 60.
A retriever failure does not switch the scoring rule.

Each vault contributes up to its own `retrieval.fused_top_k` results. When more
than one vault opens, the merged list defaults to 10 results. Tool `top_k` or
Pi `--top-k` overrides both fusion limits. For each displayed ID, Core checks
the published versions in responding vaults for conflicts even when a copy
fell below the ranking cutoff.

| Symptom | Explanation or next step |
| --- | --- |
| Database unavailable | Wiki links can still return results. Reads never build an index. See [cache and reload behavior](ARCHITECTURE.md#configuration-and-caches). |
| Vector results missing | Check `vectorError` (indexing) or `failures` (search) for profile, authorization, model or timeout errors. Search falls back to other enabled retrievers and never switches to a network provider automatically. |
| Large builds time out | Increase `timeout_ms`. It limits query waiting and also applies to the SDK's entire embedding run. Native work may finish later. |
| A citation omits the matching passage | Read the full note. Indexing takes up to 8,000 body characters. Answer context separately takes up to 6,000. |
