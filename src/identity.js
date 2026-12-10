// Step 11: validate the core identity JWT returned in /userinfo, following
// "Prove your user's identity" in the One Login docs:
//   - key comes from the issuer's DID document (did:web), selected by `kid`
//   - controller in kid must match the DID document id
//   - alg must be ES256
//   - iss = identity issuer, aud = our client_id, sub = ID token sub, not expired
import { decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { config } from "./config.js";

const DID_CACHE_MS = 60 * 60 * 1000; // docs: honour Cache-Control; 1h is a safe default
let didCache = { fetchedAt: 0, doc: null };

function didToUrl(did) {
  // did:web:identity.integration.account.gov.uk -> https://identity.integration.account.gov.uk/.well-known/did.json
  const host = decodeURIComponent(did.replace(/^did:web:/, ""));
  const scheme = config.allowInsecureHttp ? "http" : "https";
  return `${scheme}://${host}/.well-known/did.json`;
}

async function getDidDocument(forceRefresh = false) {
  if (!forceRefresh && didCache.doc && Date.now() - didCache.fetchedAt < DID_CACHE_MS) {
    return didCache.doc;
  }
  const res = await fetch(didToUrl(config.ivDidUri), { headers: { "user-agent": config.userAgent } });
  if (!res.ok) throw new Error(`DID document fetch failed: HTTP ${res.status}`);
  const doc = await res.json();
  didCache = { fetchedAt: Date.now(), doc };
  return doc;
}

// `asOf`: check a stored credential as at the time it was issued (it expires soon after).
export async function verifyCoreIdentity(jwt, expectedSub, { asOf } = {}) {
  const { kid, alg } = decodeProtectedHeader(jwt);
  if (alg !== "ES256") throw new Error(`Core identity alg must be ES256, got ${alg}`);
  if (!kid || !kid.includes("#")) throw new Error("Core identity JWT has no DID-style kid");

  const [controller] = kid.split("#");
  if (controller !== config.ivDidUri) {
    throw new Error(`Unexpected DID controller ${controller}`);
  }

  let doc = await getDidDocument();
  let method = doc.assertionMethod?.find((m) => m.id === kid);
  if (!method) {
    // Key may have rotated since we cached the document - refresh once.
    doc = await getDidDocument(true);
    method = doc.assertionMethod?.find((m) => m.id === kid);
  }
  if (doc.id !== controller) throw new Error("DID document id does not match kid controller");
  if (!method) throw new Error(`No assertionMethod with id ${kid} - do not trust this JWT`);

  const key = await importJWK(method.publicKeyJwk, "ES256");
  const { payload } = await jwtVerify(jwt, key, {
    algorithms: ["ES256"],
    issuer: config.ivIssuer,
    audience: config.clientId,
    ...(asOf ? { currentDate: asOf } : {}),
  }); // also enforces exp
  if (payload.sub !== expectedSub) throw new Error("Core identity sub does not match ID token sub");
  return payload;
}
