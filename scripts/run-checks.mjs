/**
 * Runs every scripts/check-*.mjs, several at a time. Each one is a process of its
 * own with its own ports and temp files, so the order does not matter. They all run
 * even if one fails, and the output of the failed ones is at the end.
 *
 * To run only one: node scripts/check-<name>.mjs
 */
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
const pending = readdirSync(dir).filter((f) => /^check-.*\.mjs$/.test(f)).sort();
const total = pending.length;
const failed = [];

function run(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [dir + file], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("close", (code, signal) => {
      if (code === 0) process.stdout.write(output);
      else failed.push({ file, output, why: signal ?? `exit ${code}` });
      resolve();
    });
  });
}

async function worker() {
  while (pending.length) await run(pending.shift());
}
await Promise.all(Array.from({ length: Math.min(8, availableParallelism()) }, worker));

for (const { file, output, why } of failed) console.error(`\n--- ${file} FAILED (${why})\n${output}`);
console.log(`${total - failed.length} of ${total} checks ok${failed.length ? `, failed: ${failed.map((f) => f.file).join(", ")}` : ""}`);
process.exitCode = total > 0 && failed.length === 0 ? 0 : 1;
