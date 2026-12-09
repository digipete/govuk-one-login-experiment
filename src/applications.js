// Applications: group identity checks by an application reference.
//
// Several people (parties) can be on one application. Each signs in with their own
// GOV.UK One Login, enters the application's reference, and proves their identity.
// The result of each person's check is recorded against the application:
//
//   application#<REF> -> { reference, createdAt, updatedAt, parties: { <userId>: party } }
//   party             -> { userId, status, linkedAt, updatedAt, name?, birthDate?, verifiedAt?, returnCodes? }
//
// userId is OUR identifier (see users.js), never One Login's `sub`.
// Any well-formed reference is accepted and the application is created on first use. A real
// service would check the reference exists, and that this person is expected on it.
import { kv } from "./store.js";

export const STATUS = {
  started: "Started",
  identity_confirmed: "Identity confirmed",
  identity_not_confirmed: "Identity not confirmed",
  not_finished: "Did not finish",
  details_missing: "Identity details not received",
};

// "asn 4821-kq" -> "ASN-4821-KQ". Letters, digits and hyphens, 4 to 24 characters.
export function normaliseReference(raw) {
  const ref = String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "-");
  return /^[A-Z0-9](?:[A-Z0-9-]{2,22})[A-Z0-9]$/.test(ref) ? ref : null;
}

const key = (ref) => `application#${ref}`;

export const getApplication = (ref) => kv.get(key(ref));

// Add or update one person's entry on an application (creating the application if needed).
export function recordParty(ref, userId, patch) {
  const now = new Date().toISOString();
  return kv.update(key(ref), (app) => {
    const current = app ?? { reference: ref, createdAt: now, parties: {} };
    const previous = current.parties[userId] ?? { userId, linkedAt: now };
    // A confirmed identity is not downgraded by a later, abandoned attempt.
    const keepConfirmed = previous.status === "identity_confirmed" && patch.status !== "identity_confirmed";
    current.parties[userId] = keepConfirmed ? { ...previous, updatedAt: now } : { ...previous, ...patch, updatedAt: now };
    current.updatedAt = now;
    return current;
  });
}

// The party entry for a confirmed identity (from the verified core identity credential).
export function confirmedParty(identity, verifiedAt = new Date().toISOString()) {
  const parts = identity?.vc?.credentialSubject?.name?.[0]?.nameParts ?? [];
  const name = [
    ...parts.filter((p) => p.type === "GivenName").map((p) => p.value),
    ...parts.filter((p) => p.type === "FamilyName").map((p) => p.value),
  ].join(" ");
  return {
    status: "identity_confirmed",
    name: name || null,
    birthDate: identity?.vc?.credentialSubject?.birthDate?.[0]?.value ?? null,
    levelOfConfidence: identity?.vot ?? null,
    verifiedAt,
    returnCodes: null,
  };
}

// Plain summary for pages: never shows other people's details.
export function summarise(app, userId) {
  const parties = Object.values(app?.parties ?? {});
  return {
    reference: app?.reference,
    total: parties.length,
    confirmed: parties.filter((p) => p.status === "identity_confirmed").length,
    mine: app?.parties?.[userId] ?? null,
  };
}

// What the back office sees (internal API): every party's outcome for one application.
export function forCaseworker(app) {
  return {
    reference: app.reference,
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
    parties: Object.values(app.parties).map((p) => ({
      userId: p.userId,
      status: p.status,
      statusText: STATUS[p.status] ?? p.status,
      name: p.name ?? null,
      birthDate: p.birthDate ?? null,
      levelOfConfidence: p.levelOfConfidence ?? null,
      verifiedAt: p.verifiedAt ?? null,
      returnCodes: p.returnCodes ?? null,
      linkedAt: p.linkedAt,
      updatedAt: p.updatedAt,
    })),
  };
}
