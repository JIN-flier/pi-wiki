#!/usr/bin/env node
/**
 * Real Streamable HTTP probe using the installed @earendil-works/pi-mcp client.
 * Usage: node scripts/lab/probe-http-client.ts <url> [modern|auto]
 */
import { McpClient, StreamableHttpTransport } from "@earendil-works/pi-mcp";

const url = process.argv[2];
if (!url) {
  console.error("usage: probe-http-client.ts <url> [modern|auto]");
  process.exit(2);
}
const mode = process.argv[3] ?? "auto";
const seenContentTypes = new Set<string>();
const client = new McpClient({
  name: "pi-wiki-probe",
  version: "1.0.0",
  ...(mode === "modern" ? { protocol: "2026-07-28" as const } : {}),
});
const transport = new StreamableHttpTransport({
  url,
  openGetStream: false,
  fetch: async (input, init) => {
    const response = await fetch(input, init);
    seenContentTypes.add(response.headers.get("content-type") ?? "(none)");
    return response;
  },
});
const init = await client.connect(transport);
console.log(`connected protocol=${init.protocolVersion} server=${init.serverInfo?.name}`);
const tools = await client.listTools();
console.log(`tools=${tools.length} ${tools.map((tool: { name: string }) => tool.name).join(",")}`);
const resource = await client.readResource("wiki://libraries");
console.log(`resource ${((resource.contents?.[0] as { text?: string } | undefined)?.text ?? "").slice(0, 80).replace(/\s+/g, " ")}`);
console.log(`content-types=${[...seenContentTypes].join(",")}`);
await client.close();
