/**
 * Cross-process locks in the user runtime state directory.
 *
 * A lock is a directory holding `owner.json`. It is first staged in a private
 * temporary directory and then renamed into place, so a contender never sees a
 * lock without an owner. A lock is never deleted because a timeout expired: a
 * dead holder is detected by its pid and process start token, and only that
 * proof allows reclaiming it. Multiple locks are always taken in sorted key
 * order so two multi-lock operations cannot form a cycle.
 */
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, mkdir, writeFile, readdir } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { WikiError } from "../domain/errors.ts";
import { runtimeStateDir } from "./paths.ts";

interface LockOwner {
  pid: number;
  host: string;
  token: string;
  processStart: string | null;
  acquiredAt: string;
  key: string;
}

export interface LockOptions {
  /** Runtime state directory; `~/.pi/pi-wiki` by default. */
  stateDir?: string;
  /** Maximum wait for a live holder. On expiry the request fails; the lock stays. */
  timeoutMs?: number;
  pollMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_MS = 25;

function lockPath(stateDir: string, key: string): string {
  // The filename is a digest so arbitrary absolute paths, including long ones,
  // map to a stable fixed-size entry. The key itself stays inside owner.json.
  return join(stateDir, "locks", `${encodeURIComponent(key).slice(0, 64)}-${hashString(key)}.lock`);
}

function hashString(value: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

async function processStartToken(pid: number): Promise<string | null> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close === -1) return null;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    // Field 22 in proc(5); after comm the tokens start at field 3.
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function ownerIsAlive(owner: LockOwner): Promise<boolean> {
  if (owner.host !== hostname()) {
    // A lock from another host cannot be checked safely; treat it as alive
    // rather than deleting a lock another machine may still hold.
    return true;
  }
  if (!isProcessAlive(owner.pid)) return false;
  if (owner.processStart) {
    const current = await processStartToken(owner.pid);
    if (current && current !== owner.processStart) return false;
  }
  return true;
}

async function readOwner(dir: string): Promise<LockOwner | null> {
  try {
    const raw = await readFile(join(dir, "owner.json"), "utf8");
    const parsed = JSON.parse(raw) as LockOwner;
    if (typeof parsed?.token === "string" && typeof parsed?.pid === "number" && typeof parsed?.host === "string") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Per-process queues: two async operations in one process must not deadlock on
 * our own pid. The queue is held for the whole operation, not only acquisition.
 */
const localQueues = new Map<string, Promise<void>>();

async function acquireLocal(path: string): Promise<() => void> {
  const previous = localQueues.get(path) ?? Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const chained = previous.then(() => gate);
  localQueues.set(path, chained);
  await previous.catch(() => undefined);
  return () => {
    releaseGate();
    if (localQueues.get(path) === chained) localQueues.delete(path);
  };
}

async function acquireOne(path: string, key: string, options: LockOptions): Promise<() => Promise<void>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const dir = path;
  await mkdir(join(dir, ".."), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();
  const owner: LockOwner = {
    pid: process.pid,
    host: hostname(),
    token,
    processStart: await processStartToken(process.pid),
    acquiredAt: new Date().toISOString(),
    key,
  };

  for (;;) {
    const scratch = `${dir}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    await mkdir(scratch, { recursive: true });
    await writeFile(join(scratch, "owner.json"), `${JSON.stringify(owner)}\n`, "utf8");
    try {
      await rename(scratch, dir);
      return async () => {
        const current = await readOwner(dir);
        if (!current || current.token !== token) return;
        const stale = `${dir}.release-${process.pid}-${randomUUID().slice(0, 8)}`;
        try {
          await rename(dir, stale);
        } catch {
          return;
        }
        const moved = await readOwner(stale);
        if (moved && moved.token === token) {
          await rm(stale, { recursive: true, force: true });
        } else if (moved) {
          // Someone else replaced the lock between our read and rename;
          // restore their lock if the slot is still empty.
          await rename(stale, dir).catch(() => rm(stale, { recursive: true, force: true }));
        }
      };
    } catch (error) {
      await rm(scratch, { recursive: true, force: true });
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM" && code !== "EACCES") throw error;
    }

    const seen = await readOwner(dir);
    if (!seen) {
      // A directory without an owner should not happen with the rename
      // protocol. Give an in-flight creator a moment, never delete by age.
      if (Date.now() >= deadline) {
        throw new WikiError("BUSY", `lock for ${key} is held by an unreadable owner`, {
          details: `lock path: ${dir}`,
        });
      }
      await sleep(pollMs);
      continue;
    }
    if (!(await ownerIsAlive(seen))) {
      const stale = `${dir}.stale-${process.pid}-${randomUUID().slice(0, 8)}`;
      try {
        await rename(dir, stale);
        const moved = await readOwner(stale);
        if (moved && moved.token === seen.token) {
          await rm(stale, { recursive: true, force: true });
        } else if (moved) {
          // We raced with a fresh owner; restore it.
          await rename(stale, dir).catch(() => rm(stale, { recursive: true, force: true }));
        }
      } catch {
        // Another contender reaped it first.
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new WikiError("BUSY", `lock for ${key} is held by process ${seen.pid}`, {
        details: `waited ${timeoutMs}ms; lock path: ${dir}`,
      });
    }
    await sleep(pollMs);
  }
}

/** Acquire locks in sorted key order and run `fn`. Release order is reversed. */
export async function withLocks<T>(
  keys: string[],
  fn: () => Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  const unique = [...new Set(keys)].sort();
  const stateDir = options.stateDir ?? runtimeStateDir();
  const releases: Array<() => Promise<void>> = [];
  try {
    for (const key of unique) {
      const path = lockPath(stateDir, key);
      const releaseLocal = await acquireLocal(path);
      try {
        const releaseFile = await acquireOne(path, key, { ...options, stateDir });
        releases.push(async () => {
          try {
            await releaseFile();
          } finally {
            releaseLocal();
          }
        });
      } catch (error) {
        releaseLocal();
        throw error;
      }
    }
    return await fn();
  } finally {
    for (const release of releases.reverse()) {
      await release().catch(() => undefined);
    }
  }
}

export async function listLockFiles(stateDir = runtimeStateDir()): Promise<string[]> {
  try {
    return (await readdir(join(stateDir, "locks"))).sort();
  } catch {
    return [];
  }
}
