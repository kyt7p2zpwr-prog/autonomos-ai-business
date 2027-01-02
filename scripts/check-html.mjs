import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";

const app = await readFile(new URL("../app.html", import.meta.url), "utf8");
const scripts = [...app.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
if (!scripts.length) {
  console.error("No inline application script found in app.html.");
  process.exit(1);
}
const result = spawnSync(process.execPath, ["--check", "-"], {
  input: scripts[scripts.length - 1][1],
  encoding: "utf8"
});
if (result.status !== 0) {
  process.stderr.write(result.stderr || "Inline application script syntax check failed.\n");
  process.exit(result.status || 1);
}

const pages = ["index.html", "services.html", "distance-sales.html", "refund.html", "privacy.html", "kvkk.html", "contact.html", "checkout.html"];
for (const page of pages) {
  const html = await readFile(new URL("../website/" + page, import.meta.url), "utf8");
  if (!/^<!doctype html>/i.test(html) || !/<html lang="tr">/i.test(html) || !/<title>[^<]+<\/title>/i.test(html)) {
    throw new Error("Invalid public website document: " + page);
  }
  if (!html.includes("/site.css")) throw new Error("Missing stylesheet link: " + page);
}
const checkoutScript = await readFile(new URL("../website/checkout.js", import.meta.url), "utf8");
const checkoutSyntax = spawnSync(process.execPath, ["--check", "-"], { input: checkoutScript, encoding: "utf8" });
if (checkoutSyntax.status !== 0) {
  process.stderr.write(checkoutSyntax.stderr || "Checkout JavaScript syntax check failed.\\n");
  process.exit(checkoutSyntax.status || 1);
}
console.log("Admin app, checkout JavaScript, and all public website documents passed structural checks.");
