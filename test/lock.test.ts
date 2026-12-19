import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { listLockFiles, withLocks } from "../core/bootstrap/lock.ts";
import { tempDir } from "./helpers/core.ts";

const HOLDER = resolve(import.meta.dirname, "helpers", "lock-holder.mjs");

async function holdLock(t: TestContext, stateDir: string, key: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [HOLDER, stateDir, key], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => {
    if (!child.killed) child.kill("SIGKILL");
  });
  await new Promise<void>((resolveReady, reject) => {
    let output = "";
    let error = "";
    const timer = setTimeout(() => reject(new Error(`lock holder did not start: ${error || output}`)), 10_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("LOCKED")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      error += chunk.toString();
    });
    child.once("exit", (code) => {
      if (!output.includes("LOCKED")) {
        clearTimeout(timer);
        reject(new Error(`lock holder exited early with ${code}: ${error}`));
      }
    });
  });
  return child;
}

async function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
}

test("a held lock serializes, a timeout never deletes it, and SIGKILL releases it", async (t) => {
  const stateDir = await tempDir(t, "pi-wiki-lock-");
  const key = join(stateDir, "target-a");
  const holder = await holdLock(t, stateDir, key);
  assert.ok((await listLockFiles(stateDir)).length > 0);

  await assert.rejects(
    withLocks([key], async () => "never", { stateDir, timeoutMs: 150, pollMs: 10 }),
    (error: Error & { code?: string }) => error.code === "BUSY" && /held by process/.test(error.message),
  );
  assert.ok((await listLockFiles(stateDir)).length > 0, "timeout must not delete the lock");

  holder.kill("SIGKILL");
  await waitForExit(holder);

  let ran = false;
  await withLocks([key], async () => {
    ran = true;
  }, { stateDir, timeoutMs: 3000, pollMs: 10 });
  assert.equal(ran, true, "a dead holder's lock is reclaimed by pid proof");
});

test("a delayed reaper cannot open a gap in a replacement holder's lock", async (t) => {
  const stateDir = await tempDir(t, "pi-wiki-lock-reap-");
  const key = join(stateDir, "target");
  const dead = await holdLock(t, stateDir, key);
  dead.kill("SIGKILL");
  await waitForExit(dead);
  const [name] = await listLockFiles(stateDir);
  assert.ok(name);
  const dir = join(stateDir, "locks", name);

  // Pause our first owner read after capturing the dead token. Let another
  // process reclaim it and enter its callback before returning that old read.
  const holders: ChildProcess[] = [];
  const { readFile, rename } = fs;
  const read = t.mock.method(fs, "readFile", async (...args: Parameters<typeof readFile>) => {
    const result = await readFile(...args);
    if (args[0] === join(dir, "owner.json") && !holders.length) {
      holders.push(await holdLock(t, stateDir, key));
    }
    return result;
  });
  const move = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    await rename(...args);
    // If the old observation displaced the live lock, a third caller can
    // enter before the delayed reaper gets a chance to restore it.
    if (args[0] === dir) holders.push(await holdLock(t, stateDir, key));
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(withLocks([key], async () => {}, { stateDir, timeoutMs: 300 }), { code: "BUSY" });
    assert.equal(holders.length, 1, "only the first reaper may enter while it holds the lock");
  } finally {
    read.mock.restore();
    move.mock.restore();
    syncBuiltinESMExports();
  }
});

test("different vault keys run in parallel while one key is held", async (t) => {
  const stateDir = await tempDir(t, "pi-wiki-lock-parallel-");
  const heldKey = join(stateDir, "target-held");
  const otherKey = join(stateDir, "target-other");
  const holder = await holdLock(t, stateDir, heldKey);
  let ran = false;
  await withLocks([otherKey], async () => {
    ran = true;
  }, { stateDir, timeoutMs: 1000, pollMs: 10 });
  assert.equal(ran, true);
  assert.equal(holder.exitCode, null);
  assert.equal(holder.signalCode, null);
  holder.kill("SIGKILL");
  await waitForExit(holder);
});

test("a not-yet-created target is locked by canonical key without creating the target", async (t) => {
  const stateDir = await tempDir(t, "pi-wiki-lock-missing-");
  const target = join(stateDir, "does", "not", "exist");
  let inside = false;
  await withLocks([target], async () => {
    inside = existsSync(target) === false;
  }, { stateDir, timeoutMs: 1000 });
  assert.equal(inside, true);
  assert.equal(existsSync(target), false);
});

test("same-process waiters queue instead of deadlocking on their own pid", async (t) => {
  const stateDir = await tempDir(t, "pi-wiki-lock-local-");
  const key = join(stateDir, "local-queue");
  const order: string[] = [];
  const first = withLocks([key], async () => {
    order.push("first-start");
    await new Promise<void>((resolve) => setImmediate(resolve));
    order.push("first-end");
  }, { stateDir, timeoutMs: 1000 });
  const second = withLocks([key], async () => {
    order.push("second");
  }, { stateDir, timeoutMs: 1000 });
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-start", "first-end", "second"]);
});

test("opposite key orders serialize without deadlocking", { timeout: 5000 }, async (t) => {
  const stateDir = await tempDir(t, "pi-wiki-lock-multi-");
  const a = join(stateDir, "a");
  const b = join(stateDir, "b");
  const events: string[] = [];
  const run = (keys: string[], name: string) => withLocks(keys, async () => {
    events.push(name + "-start");
    await new Promise<void>((resolve) => setImmediate(resolve));
    events.push(name + "-end");
  }, { stateDir, timeoutMs: 1000 });
  await Promise.all([run([b, a], "first"), run([a, b], "second")]);
  assert.deepEqual(events, ["first-start", "first-end", "second-start", "second-end"]);
});
