#!/usr/bin/env bash
# Install the actual tarball outside the checkout, using a disposable global prefix.
set -euo pipefail
archive="$(realpath "${1:?usage: scripts/smoke-package.sh PACKAGE.tgz}")"
scratch="$(mktemp -d)"
cleanup() {
  if [[ "${HOME:-}" == "$scratch/home" ]]; then
    pi-wiki-mcp stop || cat "$HOME/.pi/pi-wiki-mcp/server.log" >&2
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT

npm install --global --prefix "$scratch/prefix" --no-audit --no-fund "$archive"
export PATH="$scratch/prefix/bin:$PATH"
export HOME="$scratch/home"
mkdir "$HOME"

# Exercise the TypeScript entry through Pi's loader with a separate registry.
HOME="$scratch/pi" node --input-type=module - "$scratch/prefix/lib/node_modules/@jin-flier/pi-wiki" <<'JS'
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverAndLoadExtensions } from "@earendil-works/pi-coding-agent";
import { commandContext } from "./test/helpers/pi.ts";

const root = process.argv[2];
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const project = join(process.env.HOME, "project");
await mkdir(project, { recursive: true });
const entries = pkg.pi.extensions.map(entry => join(root, entry));
const { extensions, errors } = await discoverAndLoadExtensions(entries, project, join(process.env.HOME, "agent"));
assert.deepEqual(errors, []);
const notices = [];
await extensions[0].commands.get("wiki-init").handler("pi-smoke wiki", commandContext(project, notices));
assert.match(notices.join("\n"), /verified: true/);
assert.deepEqual(await readFile(join(project, "wiki/.gitignore")), await readFile("template/.gitignore"));
JS

cd "$HOME"
port="$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => {
  console.log(s.address().port);
  s.close();
})')"
url="http://127.0.0.1:$port/mcp"
pi-wiki-mcp start --port "$port"
pi-wiki-mcp status | grep -F "$url"
pi-wiki-mcp | grep -F "already running"
diff -u <(printf 'version: 1\nvaults: {}\n') .pi/pi-wiki.yaml

request() {
  curl -fsS --max-time 30 -X POST "$url" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d "$1" | sed -n 's/^data: //p'
}
request '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"ci-smoke","version":"1"}}}' \
  | jq -e '.result.protocolVersion == "2025-11-25"'
request '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | jq -e 'any(.result.tools[]; .name == "wiki_read_search") and any(.result.tools[]; .name == "wiki_write_init")'
request '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"wiki_write_init","arguments":{"vault_label":"smoke","vault_path":"~/knowledge"}}}' \
  | jq -e '.result.content[0].text | contains("verified: true")'
test -s knowledge/.wiki/index.db
test -s knowledge/.gitignore
test -s knowledge/.wiki/config.yaml
test -d knowledge/wiki/concepts
pi-wiki-mcp restart --port "$port"
request '{"jsonrpc":"2.0","id":4,"method":"tools/list","params":{}}' \
  | jq -e 'any(.result.tools[]; .name == "wiki_read_search")'
pi-wiki-mcp stop
status=0
pi-wiki-mcp status || status=$?
test "$status" = 3
