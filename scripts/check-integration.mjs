// Checks our client configuration against the REAL One Login integration environment,
// without needing a person to sign in:
//   1. discovery + JWKS + DID documents load
//   2. /authorize accepts our client_id + redirect_uri + scopes + vtr (no error redirect)
//   3. /token accepts our signed client assertion, i.e. the registered public key matches
//      our private key (a made-up code then fails with invalid_grant, NOT invalid_client)
// usage: node --env-file=.env.integration scripts/check-integration.mjs
import { randomUUID } from "node:crypto";
import { SignJWT, importPKCS8 } from "jose";
import { config } from "../src/config.js";

const UA = { "user-agent": config.userAgent };
let failures = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); failures++; };

const disco = await (await fetch(new URL(".well-known/openid-configuration", config.issuer), { headers: UA })).json();
disco.issuer === config.issuer ? ok(`discovery: issuer ${disco.issuer}`) : bad(`issuer mismatch: ${disco.issuer}`);
const jwks = await (await fetch(disco.jwks_uri, { headers: UA })).json();
jwks.keys?.length ? ok(`JWKS: ${jwks.keys.length} ID token signing keys`) : bad("JWKS empty");
const didHost = decodeURIComponent(config.ivDidUri.replace(/^did:web:/, ""));
const did = await (await fetch(`https://${didHost}/.well-known/did.json`, { headers: UA })).json();
did.id === config.ivDidUri ? ok(`DID document: ${did.id}`) : bad(`DID id mismatch: ${did.id}`);

// 2. /authorize - don't follow redirects; inspect where One Login sends us.
const auth = new URL(disco.authorization_endpoint);
Object.entries({
  response_type: "code", scope: config.scopes, client_id: config.clientId,
  redirect_uri: config.redirectUri, state: randomUUID(), nonce: randomUUID(),
  vtr: '["Cl.Cm"]', ui_locales: "en",
}).forEach(([k, v]) => auth.searchParams.set(k, v));
const ar = await fetch(auth, { headers: UA, redirect: "manual" });
const loc = ar.headers.get("location") ?? "";
if (ar.headers.get("x-amzn-waf-action") === "challenge") {
  // /authorize is behind a browser-only WAF challenge: a script can't learn anything here.
  console.log("  check /authorize is browser-only (WAF challenge). Open this URL in your browser:");
  console.log(`        ${auth.href}`);
  console.log("        Accepted = a GOV.UK One Login sign-in page. Rejected = an error page,");
  console.log(`        or a redirect to ${config.redirectUri}?error=...`);
} else if (ar.status === 302 && !loc.startsWith(config.redirectUri)) {
  ok(`/authorize accepted client_id, redirect_uri and scopes (302 to ${new URL(loc, auth).host})`);
} else if (loc.startsWith(config.redirectUri)) {
  const p = new URL(loc).searchParams;
  bad(`/authorize rejected the request: ${p.get("error")} - ${p.get("error_description")}`);
} else {
  bad(`/authorize returned HTTP ${ar.status} (usually unknown client_id or unregistered redirect_uri)`);
}

// 3. /token with a deliberately fake code, to test client authentication only.
const key = await importPKCS8(config.privateKeyPem, "RS256");
const now = Math.floor(Date.now() / 1000);
const assertion = await new SignJWT({})
  .setProtectedHeader({ alg: "RS256" })
  .setIssuer(config.clientId).setSubject(config.clientId).setAudience(disco.token_endpoint)
  .setJti(randomUUID()).setIssuedAt(now).setExpirationTime(now + 300).sign(key);
const tr = await fetch(disco.token_endpoint, {
  method: "POST",
  headers: { ...UA, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code", code: "deliberately-invalid-code", redirect_uri: config.redirectUri,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: assertion,
  }),
});
const tb = await tr.json().catch(() => ({}));
if (tb.error === "invalid_grant") ok("/token accepted our client assertion: registered public key matches our private key");
else if (tb.error === "invalid_client") bad(`/token rejected client authentication (${tb.error_description}): registered public key or client ID does not match`);
else bad(`/token unexpected response: HTTP ${tr.status} ${JSON.stringify(tb)}`);

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed - ready for a real sign-in with `npm run dev:int`");
process.exitCode = failures ? 1 : 0;
