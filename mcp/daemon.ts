import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants, lstatSync } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import pkg from "../package.json" with { type: "json" };
import { withLocks } from "../core/bootstrap/lock.ts";
import { assertConfinedAbsoluteSync, globalConfigPath, homeDirectory } from "../core/bootstrap/paths.ts";

export type Command =
  | { action: "start" | "restart"; port?: number; foreground?: boolean }
  | { action: "stop" | "status" };

interface Instance {
  pid: number;
  port: number;
  startedAt: string;
  version: string;
  instanceId: string;
  foreground: boolean;
}

interface Result {
  message: string;
  code: number;
}

const home = resolve(homeDirectory());
const dir = join(home, ".pi", "pi-wiki-mcp");
const log = join(dir, "server.log");
const state = join(dir, "server.json");
// Use a relative socket name inside the private runtime directory. Absolute
// home paths can exceed the platform's Unix domain socket length limit.
const windows = process.platform === "win32";
const socketPath = windows
  ? `\\\\.\\pipe\\pi-wiki-mcp-${createHash("sha256").update(dir).digest("hex")}`
  : "control.sock";

function report(status: string, info: Instance): Result {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(info.startedAt)) / 1000));
  const mode = info.foreground ? "foreground" : "background";
  return {
    code: 0,
    message: [
      `pi-wiki MCP ${status}`,
      `  URL:     http://127.0.0.1:${info.port}/mcp`,
      `  PID:     ${info.pid}`,
      `  Uptime:  ${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`,
      `  Version: ${info.version}`,
      `  Mode:    ${mode}`,
      `  Config:  ${globalConfigPath(home)}`,
      `  Log:     ${info.foreground ? "stderr" : log}`,
    ].join("\n"),
  };
}

// Only the live server can answer. Never send a signal based on a PID file.
async function contact(stop?: Instance): Promise<Instance | undefined> {
  // A named pipe is outside the private Unix directory. Authenticate requests
  // with the instance ID in the user's state file on Windows.
  let token = "";
  if (windows) {
    try {
      token = JSON.parse(await readFile(state, "utf8"))?.instanceId ?? "";
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      agent: false,
      headers: { authorization: token },
      method: stop ? "DELETE" : "GET",
      path: stop ? `/${stop.instanceId}` : "/",
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error("MCP control socket rejected request"));
        return;
      }
      json(res).then(value => resolve(value as Instance), reject);
    });
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(undefined);
      else reject(error);
    });
    if (!stop) req.setTimeout(5000, () => req.destroy(new Error("MCP is not responding")));
    req.end();
  });
}

async function listen(portOverride?: number, previous?: Instance) {
  const { startServerCore } = await import("../core/application/core.ts");
  const { startHttpServer } = await import("./http.ts");
  const { core, port } = await startServerCore(home, portOverride);
  try {
    if (previous) {
      // Check a new port before interrupting the current service. The real
      // listener still handles a race with another program after the check.
      if (port !== previous.port) {
        const probe = createTcpServer(socket => socket.destroy()).listen(port, "127.0.0.1");
        await once(probe, "listening");
        probe.close();
        await once(probe, "close");
      }
      await contact(previous);
    }
    return await startHttpServer({ core, port });
  } catch (error) {
    core.close();
    throw error;
  }
}

async function serve(portOverride: number | undefined, foreground: boolean, previous?: Instance): Promise<Instance> {
  const running = await listen(portOverride, previous);
  const info: Instance = {
    pid: process.pid, port: running.port, startedAt: new Date().toISOString(),
    version: pkg.version, instanceId: randomUUID(), foreground,
  };
  let closing: Promise<void> | undefined;
  function shutdown(): Promise<void> {
    return closing ??= running.close().then(async () => {
      await rm(state, { force: true });
    }).finally(() => control.close());
  }
  const control = createServer((req, res) => {
    if (windows && req.headers.authorization !== info.instanceId) return res.writeHead(403).end();
    if (req.method === "GET" && req.url === "/") res.end(JSON.stringify(info));
    else if (req.method === "DELETE" && req.url === `/${info.instanceId}`) {
      shutdown().then(() => res.end(JSON.stringify(info)), () => res.writeHead(500).end());
    } else res.writeHead(404).end();
  });
  const temp = `${state}.${info.instanceId}`;
  try {
    control.listen(socketPath);
    await once(control, "listening");
    await writeFile(temp, JSON.stringify(info) + "\n", { flag: "wx", mode: 0o600 });
    await rename(temp, state);
  } catch (error) {
    control.close();
    await running.close();
    await rm(temp, { force: true });
    throw error;
  }
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  console.error(`pi-wiki MCP listening on ${running.url}`);
  return info;
}

// The child takes the command lock itself, so losing the parent during
// startup cannot leave an unlocked half-started server.
async function launch(entry: string): Promise<Result> {
  assertConfinedAbsoluteSync(home, log, "MCP log");
  const { O_APPEND, O_CREAT, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const file = await open(log, O_APPEND | O_CREAT | O_WRONLY | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unsafe log file: ${log}`);
    await file.chmod(0o600);
    const child = fork(entry, process.argv.slice(2), {
      env: { ...process.env, PI_WIKI_MCP_CHILD: "1" },
      detached: true, stdio: ["ignore", file.fd, file.fd, "ipc"],
      execArgv: [],
    });
    return await new Promise<Result>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => reject(new Error(`MCP exited before startup. See ${log}`)));
      child.once("message", (result: Result) => {
        child.disconnect();
        child.unref();
        if (result.code === 0) resolve(result);
        else reject(new Error(result.message));
      });
    });
  } finally {
    await file.close();
  }
}

export async function manage(command: Command, entry: string): Promise<Result> {
  for (const path of [state, join(dir, "locks"), join(dir, "reclaim.db"), join(dir, "control.sock")]) {
    assertConfinedAbsoluteSync(home, path, "MCP runtime");
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  if (command.action === "start" || command.action === "restart") {
    if (!command.foreground && !(process.send && process.env.PI_WIKI_MCP_CHILD)) return launch(entry);
  }
  if (!windows) process.chdir(dir);
  return withLocks(["service"], async () => {
    const current = await contact();
    if (!current) {
      await rm(state, { force: true });
      if (!windows && lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket()) await rm(socketPath);
    }
    switch (command.action) {
      case "status":
        return current ? report("is running", current) : { message: "pi-wiki MCP is not running", code: 3 };
      case "stop":
        if (current) await contact(current);
        return { message: current ? "pi-wiki MCP stopped" : "pi-wiki MCP is already stopped", code: 0 };
      case "start":
        if (current) {
          if (command.port !== undefined && command.port !== current.port) {
            throw new Error(`MCP already running on port ${current.port}. Use pi-wiki-mcp restart --port ${command.port}`);
          }
          return report("is already running", current);
        }
        break;
    }
    return report("started", await serve(command.port, !!command.foreground, current));
  }, { stateDir: dir });
}
