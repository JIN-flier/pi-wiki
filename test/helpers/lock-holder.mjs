import { withLocks } from "../../core/bootstrap/lock.ts";

const [stateDir, key] = process.argv.slice(2);
await withLocks([key], async () => {
  process.stdout.write("LOCKED\n");
  await new Promise((resolve) => setTimeout(resolve, 60_000));
}, { stateDir, timeoutMs: 10_000 });
