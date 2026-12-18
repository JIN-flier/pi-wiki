/**
 * Streamable HTTP front end for the shared MCP server.
 *
 * Fixed bind address 127.0.0.1 and fixed path /mcp. Host and Origin headers are
 * validated, bodies are bounded, and requests are never logged with their body
 * or headers. A client disconnect does not cancel a publish already handed to
 * Core; shutdown stops accepting new requests and waits for in-flight ones.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  createMcpHandler,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  validateHostHeader,
  validateOriginHeader,
} from "@modelcontextprotocol/server";
import type { WikiCore } from "../core/application/core.ts";
import { createMcpServer } from "./mcp-server.ts";

export const MCP_PATH = "/mcp";
export const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface HttpServerOptions {
  core: WikiCore;
  port: number;
  maxBodyBytes?: number;
}

export interface RunningHttpServer {
  port: number;
  url: string;
  server: ReturnType<typeof createServer>;
  /** Stop accepting requests, wait for in-flight ones, then release resources. */
  close(): Promise<void>;
}

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function hostPort(hostHeader: string): string | null {
  if (hostHeader.startsWith("[")) {
    const close = hostHeader.indexOf("]");
    if (close === -1) return null;
    const rest = hostHeader.slice(close + 1);
    return rest.startsWith(":") ? rest.slice(1) : null;
  }
  const index = hostHeader.lastIndexOf(":");
  return index === -1 ? null : hostHeader.slice(index + 1);
}

function originAllowed(origin: string | null, port: number): boolean {
  if (origin === null || origin === "") return true;
  const checked = validateOriginHeader(origin, localhostAllowedOrigins());
  if (!checked.ok) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:") return false;
    const effectivePort = parsed.port || "80";
    return effectivePort === String(port);
  } catch {
    return false;
  }
}

function hostAllowed(host: string | null, port: number): boolean {
  if (!host) return false;
  const checked = validateHostHeader(host, localhostAllowedHostnames());
  if (!checked.ok) return false;
  return hostPort(host) === String(port);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array | "too-large"> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > maxBytes) return "too-large";
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function toHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  if (res.destroyed || res.writableEnded) return;
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed) continue;
      res.write(Buffer.from(value));
    }
  } catch {
    // The client may have disconnected; the Core operation already completed
    // or is deliberately left to finish.
  } finally {
    if (!res.writableEnded) res.end();
  }
}

export async function startHttpServer(options: HttpServerOptions): Promise<RunningHttpServer> {
  const { core, port } = options;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const handler = createMcpHandler(() => createMcpServer(core), {
    legacy: "stateless",
    maxRequestBodySize: maxBodyBytes,
    onerror: () => {
      // Never log request bodies or sensitive headers.
      console.error("[pi-wiki] MCP request error");
    },
  });

  const active = new Set<Promise<void>>();
  let closing = false;

  const server = createServer((req, res) => {
    const task = (async () => {
      try {
        if (closing) {
          await writeResponse(res, jsonError(503, "server is shutting down"));
          return;
        }
        const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (path !== MCP_PATH) {
          await writeResponse(res, jsonError(404, "not found; MCP endpoint is /mcp"));
          return;
        }
        if (!hostAllowed(req.headers.host ?? null, port)) {
          await writeResponse(res, jsonError(403, "Host header is not allowed"));
          return;
        }
        if (!originAllowed(req.headers.origin ?? null, port)) {
          await writeResponse(res, jsonError(403, "Origin header is not allowed"));
          return;
        }
        const method = (req.method ?? "GET").toUpperCase();
        if (method !== "POST" && method !== "GET" && method !== "DELETE") {
          await writeResponse(res, jsonError(405, "method not allowed"));
          return;
        }
        const declared = Number(req.headers["content-length"] ?? "0");
        if (Number.isFinite(declared) && declared > maxBodyBytes) {
          await writeResponse(res, jsonError(413, "request body too large"));
          return;
        }
        let body: Uint8Array | undefined;
        if (method === "POST") {
          const read = await readBody(req, maxBodyBytes);
          if (read === "too-large") {
            await writeResponse(res, jsonError(413, "request body too large"));
            return;
          }
          body = read;
        }
        const request = new Request(`http://127.0.0.1:${port}${req.url ?? MCP_PATH}`, {
          method,
          headers: toHeaders(req),
          ...(body !== undefined ? { body } : {}),
        });
        const response = await handler.fetch(request);
        await writeResponse(res, response);
      } catch {
        await writeResponse(res, jsonError(500, "internal error")).catch(() => undefined);
      }
    })();
    active.add(task);
    task.finally(() => active.delete(task));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.removeListener("listening", onListening);
      if (error.code === "EADDRINUSE") {
        reject(new Error(`port ${port} is already in use on 127.0.0.1`));
      } else {
        reject(error);
      }
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });

  return {
    port,
    url: `http://127.0.0.1:${port}${MCP_PATH}`,
    server,
    async close() {
      if (closing) return;
      closing = true;
      const closed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      server.closeIdleConnections();
      // Wait for every request already handed to Core (including a publish)
      // before tearing sockets and resources down.
      await Promise.allSettled([...active]);
      server.closeAllConnections();
      await closed;
      await handler.close().catch(() => undefined);
      core.close();
    },
  };
}
