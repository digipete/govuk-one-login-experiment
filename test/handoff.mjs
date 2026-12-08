// Front-end integration test: plays the part of the separate front-end server.
//   browser -> /sign-in?return_to=...&state=...  -> One Login (simulator) -> back to the front end with ?code
//   front-end server -> POST /internal/v1/handoff/redeem  (SigV4-signed on AWS)
// A stand-in front end listens on http://localhost:9090 (the browser redirect works the same
// whether this service runs locally or in AWS, so the AWS dev environment registers it too).
//   Local:  npm run test:handoff                    (INTERNAL_AUTH=none in .env.simulator)
//   AWS:    BASE_URL=https://... SIGV4=1 AWS_REGION=eu-west-2 npm run test:handoff
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { createServer } from "node:http";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const BASE = (process.env.BASE_URL ?? "http://localhost:8080").replace(/\/$/, "");
const FRONTEND = "http://localhost:9090";
const useSigV4 = process.env.SIGV4 === "1";

// Server-to-server call. On AWS it is signed with the caller's IAM credentials (SigV4),
// exactly as the real front-end server must do. See docs/FRONTEND-INTEGRATION.md.
async function internal(method, path, body) {
  const url = new URL(BASE + path);
  const headers = { host: url.host, accept: "application/json" };
  const payload = body ? JSON.stringify(body) : undefined;
  if (payload) headers["content-type"] = "application/json";
  if (useSigV4) {
    const { SignatureV4 } = await import("@smithy/signature-v4");
    const { Sha256 } = await import("@aws-crypto/sha256-js");
    const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
    const signer = new SignatureV4({
      service: "execute-api",
      region: process.env.AWS_REGION ?? "eu-west-2",
      credentials: defaultProvider(),
      sha256: Sha256,
    });
    const signed = await signer.sign({
      method,
      protocol: url.protocol,
      hostname: url.hostname,
      path: url.pathname,
      headers,
      body: payload,
    });
    Object.assign(headers, signed.headers);
  }
  const res = await fetch(url, { method, headers, body: payload });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// CHROMIUM_PATH: use an already-installed browser instead of `npx playwright install`.
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
// The prototype may sit behind HTTP basic auth (always on AWS); the front end on :9090 never asks for it.
const page = await browser.newPage(
  process.env.PROTOTYPE_USERNAME
    ? { httpCredentials: { username: process.env.PROTOTYPE_USERNAME, password: process.env.PROTOTYPE_PASSWORD } }
    : {}
);
const frontEnd = createServer((req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<p>front end</p>"));
await new Promise((r) => frontEnd.listen(9090, "127.0.0.1", r));

async function journey(path, expectedPath) {
  await page.goto(BASE + path);
  await page.waitForURL(`${FRONTEND}${expectedPath}**`, { timeout: 15000 });
  return new URL(page.url());
}
const ok = (msg) => console.log(`  ok - ${msg}`);

try {
  const signIn = await journey(`/sign-in?return_to=${encodeURIComponent(`${FRONTEND}/auth/callback`)}&state=fe-state-1`, "/auth/callback");
  assert.equal(signIn.searchParams.get("state"), "fe-state-1");
  const code = signIn.searchParams.get("code");
  assert.ok(code, "no code returned to front end");
  ok("sign-in returned a handoff code and echoed state to the front end");

  const redeemed = await internal("POST", "/internal/v1/handoff/redeem", { code });
  assert.equal(redeemed.status, 200, JSON.stringify(redeemed.body));
  const { user } = redeemed.body;
  assert.ok(user.userId && user.email, "profile missing userId/email");
  // identity is null for a new user, or kept from an earlier identity journey (persistent stores).
  assert.ok("identity" in user, "profile has no identity field");
  ok(`front-end server redeemed the code (userId ${user.userId})`);

  const replay = await internal("POST", "/internal/v1/handoff/redeem", { code });
  assert.equal(replay.status, 400);
  assert.equal(replay.body.error, "invalid_grant");
  ok("code is single-use (replay rejected)");

  const verify = await journey(`/verify?return_to=${encodeURIComponent(`${FRONTEND}/auth/callback`)}&state=fe-state-2`, "/auth/callback");
  const proven = await internal("POST", "/internal/v1/handoff/redeem", { code: verify.searchParams.get("code") });
  assert.equal(proven.status, 200);
  assert.equal(proven.body.user.userId, user.userId, "same person must keep the same userId");
  assert.ok(proven.body.user.identity?.vc, "no verified identity in profile");
  ok("identity journey: profile now carries the verified core identity");

  const lookup = await internal("GET", `/internal/v1/users/${user.userId}`);
  assert.equal(lookup.status, 200);
  assert.ok(lookup.body.user.identity);
  ok("user lookup by internal userId");

  await page.goto(`${BASE}/sign-in?return_to=${encodeURIComponent("https://evil.example/steal")}`);
  assert.ok((await page.textContent("#error")).includes("not a registered"));
  ok("unregistered return_to refused (no open redirect)");

  await journey(`/sign-out?return_to=${encodeURIComponent(`${FRONTEND}/signed-out`)}`, "/signed-out");
  ok("sign-out ended both sessions and returned to the front end");

  if (useSigV4) {
    const res = await fetch(`${BASE}/internal/v1/users/${user.userId}`);
    assert.equal(res.status, 403);
    ok("unsigned internal API call refused by API Gateway");
  }
  console.log("PASS");
} catch (err) {
  console.error("FAIL:", err.message);
  console.error("at", page.url());
  process.exitCode = 1;
} finally {
  await browser.close();
  frontEnd.close();
}
