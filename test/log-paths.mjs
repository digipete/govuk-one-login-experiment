// Personal invitation links must never reach the logs. No server needed.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

process.loadEnvFile(new URL("../.env.simulator", import.meta.url));
const { safePath } = await import("../src/log.js");
const token = randomBytes(32).toString("base64url");
for (const p of [`/invite/${token}`, `/invite/${token}/continue`, `/Invite/${token}`, `/invite/${token}/`, `/invite/%41${token}`]) {
  assert(!safePath(p).includes(token), `link logged for ${p}`);
}
assert.equal(safePath(`/invite/${token}/continue`), "/invite/[link hidden]/continue");
// Our own pages, and everything else, are logged as they are. Every /invite page must be listed.
const pages = [...readFileSync(new URL("../src/service.js", import.meta.url), "utf8").matchAll(/r\.(?:get|post)\("(\/invite\/[a-z-]+)"/g)].map((m) => m[1]);
assert(pages.length > 5);
for (const p of [...pages, "/account", "/operational/references/ASN-1234-AB"]) assert.equal(safePath(p), p);
console.log("PASS: invitation links are hidden in logs");
