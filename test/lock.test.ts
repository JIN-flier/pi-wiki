import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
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
  const key = "/tmp/pi-wiki-target-a";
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

test("different vault keys run in parallel while one key is held", async (t) => {
  const stateDir = await tempDir(t, "pi-wiki-lock-parallel-");
  const heldKey = "/tmp/pi-wiki-target-held";
  const otherKey = "/tmp/pi-wiki-target-other";
  const holder = await holdLock(t, stateDir, heldKey);
  const started = Date.now();
  let ran = false;
  await withLocks([otherKey], async () => {
    ran = true;
  }, { stateDir, timeoutMs: 1000, pollMs: 10 });
  assert.equal(ran, true);
  assert.ok(Date.now() - started < 500, "a different key must not wait for the held one");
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
  const key = "/tmp/pi-wiki-local-queue";
  const order: string[] = [];
  const first = withLocks([key], async () => {
    order.push("first-start");
    await new Promise((resolve) => setTimeout(resolve, 80));
    order.push("first-end");
  }, { stateDir, timeoutMs: 1000 });
  const second = withLocks([key], async () => {
    order.push("second");
  }, { stateDir, timeoutMs: 1000 });
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-start", "first-end", "second"]);
});

test("locks are acquired in sorted order across multiple keys", async (t) => {
  const stateDir = await tempDir(t, "pi-wiki-lock-multi-");
  const a = "/tmp/pi-wiki-multi-a";
  const b = "/tmp/pi-wiki-multi-b";
  const first = withLocks([b, a], async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    return "first";
  }, { stateDir, timeoutMs: 1000 });
  const second = withLocks([a, b], async () => "second", { stateDir, timeoutMs: 1000 });
  assert.deepEqual(await Promise.all([first, second]), ["first", "second"]);
});
