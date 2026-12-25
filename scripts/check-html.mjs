import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const scripts = [...html.matchAll(/<script\\b[^>]*>([\\s\\S]*?)<\\/script>/gi)];
if (!scripts.length) {
  console.error("No inline application script found in index.html.");
  process.exit(1);
}
const result = spawnSync(process.execPath, ["--check", "-"], {
  input: scripts[scripts.length - 1][1],
  encoding: "utf8"
});
if (result.status !== 0) {
  process.stderr.write(result.stderr || "Inline application script syntax check failed.\\n");
  process.exit(result.status || 1);
}
console.log("index.html inline JavaScript syntax is valid.");
