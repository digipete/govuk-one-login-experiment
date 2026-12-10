// Evidence records: what GOV.UK One Login returned for a completed identity check, kept so that
// caseworkers can see it and HMLR can apply its own retention policy to it.
//
//   evidence#<checkId> -> {
//     checkId, userId, collectedAt, reviewBy (placeholder, not enforced),
//     sub,                       One Login's pairwise identifier (needed to re-check the credential)
//     coreIdentityJWT,           the signed credential exactly as received (name and date of birth)
//     identity: { vot, vtm, iss, issuedAt, names: [{ name, validFrom?, validUntil? }], birthDates },
//     addresses, passport, drivingPermit,     as returned, if requested and if used
//     route: { postOffice, document },        what we can infer; One Login doesn't say
//     oneLoginEmail,
//     redactions: [{ fields, at, by }], accessLog: [{ at, what, by }]
//   }
//
// One Login does NOT return GPG 45 evidence scores, contra-indicators or the route taken.
// Nothing here is written to logs. Deleting or redacting is done through the internal API.
import { decodeJwt } from "jose";
import { kv } from "./store.js";
import { verifyCoreIdentity } from "./identity.js";

const key = (checkId) => `evidence#${checkId}`;
const REVIEW_YEARS = 6; // placeholder until HMLR's retention schedule says otherwise
const MAX_ACCESS_LOG = 200;

export const REDACTABLE = {
  documents: "Passport and driving licence details",
  addresses: "Addresses",
  credential: "Signed credential (name and date of birth as signed by One Login)",
};

const fullName = (nameParts = []) =>
  [
    ...nameParts.filter((p) => p.type === "GivenName").map((p) => p.value),
    ...nameParts.filter((p) => p.type === "FamilyName").map((p) => p.value),
  ].join(" ");

// Build and store the evidence record for a confirmed check. Never throws on odd data.
export async function recordEvidence({ checkId, userId, sub, coreIdentityJWT, core, userinfo, claimNames, inPersonReturn }) {
  const collectedAt = new Date();
  const reviewBy = new Date(collectedAt);
  reviewBy.setUTCFullYear(reviewBy.getUTCFullYear() + REVIEW_YEARS);
  const subject = core?.vc?.credentialSubject ?? {};
  const passport = userinfo[claimNames.passport] ?? null;
  const drivingPermit = userinfo[claimNames.drivingPermit] ?? null;
  const record = {
    checkId,
    userId,
    collectedAt: collectedAt.toISOString(),
    reviewBy: reviewBy.toISOString().slice(0, 10),
    reviewByNote: `Placeholder: ${REVIEW_YEARS} years after collection, not enforced. HMLR's retention schedule should set this.`,
    sub,
    coreIdentityJWT,
    identity: {
      vot: core?.vot ?? null,
      vtm: core?.vtm ?? null,
      iss: core?.iss ?? null,
      issuedAt: core?.iat ? new Date(core.iat * 1000).toISOString() : null,
      names: (subject.name ?? []).map((n) => ({ name: fullName(n.nameParts), validFrom: n.validFrom ?? null, validUntil: n.validUntil ?? null })),
      birthDates: (subject.birthDate ?? []).map((b) => b.value),
    },
    addresses: userinfo[claimNames.address] ?? null,
    passport,
    drivingPermit,
    route: {
      // Inferred by Assent: One Login doesn't say which route was used.
      postOffice: Boolean(inPersonReturn),
      document: passport?.length ? "passport" : drivingPermit?.length ? "drivingPermit" : null,
    },
    oneLoginEmail: userinfo.email ?? null,
    redactions: [],
    accessLog: [],
  };
  await kv.put(key(checkId), record);
  return record;
}

export const getEvidence = (checkId) => (checkId ? kv.get(key(checkId)) : undefined);

// Record that someone looked at the full details (who, what and when; never the details).
export function logAccess(checkId, what, by = "prototype user") {
  return kv.update(key(checkId), (r) => {
    if (!r) return r;
    r.accessLog = [...(r.accessLog ?? []), { at: new Date().toISOString(), what, by }].slice(-MAX_ACCESS_LOG);
    return r;
  });
}

// Remove parts of the record (HMLR retention). Returns the updated record, or undefined.
export async function redact(checkId, fields, by = "internal API") {
  const wanted = fields.filter((f) => REDACTABLE[f]);
  const existing = await getEvidence(checkId);
  if (!wanted.length || !existing || existing.deletedAt) return undefined;
  return kv.update(key(checkId), (r) => {
    if (wanted.includes("documents")) Object.assign(r, { passport: null, drivingPermit: null });
    if (wanted.includes("addresses")) r.addresses = null;
    if (wanted.includes("credential")) r.coreIdentityJWT = null;
    r.redactions = [...(r.redactions ?? []), { fields: wanted, at: new Date().toISOString(), by }];
    return r;
  });
}

// Delete the whole record, leaving a note (no personal data) that it was deleted.
export async function deleteEvidence(checkId, by = "internal API") {
  const existing = await kv.take(key(checkId));
  if (!existing) return false;
  if (existing.deletedAt) {
    await kv.put(key(checkId), existing); // already deleted: keep the original note
    return true;
  }
  await kv.put(key(checkId), { checkId, deletedAt: new Date().toISOString(), deletedBy: by });
  return true;
}

// Does the stored credential still check out? Verified as at the time it was issued, against
// One Login's published keys. Fails if it was altered, or if One Login no longer publishes the key.
export async function checkCredential(record) {
  if (!record?.coreIdentityJWT) return { ok: false, reason: "No signed credential stored" };
  try {
    const { iat } = decodeJwt(record.coreIdentityJWT);
    await verifyCoreIdentity(record.coreIdentityJWT, record.sub, { asOf: new Date(iat * 1000) });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

// "123456789" -> "•••••6789"
export const mask = (value) => {
  const s = String(value ?? "");
  return s.length <= 4 ? "••••" : `${"•".repeat(Math.min(s.length - 4, 8))}${s.slice(-4)}`;
};
