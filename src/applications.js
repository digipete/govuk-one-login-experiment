// Applications: group identity checks by an application reference.
//
// Several people (parties) can be on one application. Each signs in with their own
// GOV.UK One Login, enters the application's reference, and proves their identity.
// The result of each person's check is recorded against the application:
//
//   application#<REF> -> { reference, createdAt, updatedAt, parties: { <userId>: party } }
//   party             -> { userId, status, linkedAt, updatedAt, identityCheckId?, name?, birthDate?, verifiedAt?, returnCodes? }
//
// An identity check (identities.js) belongs to the person, not the application: one check can
// be used for several applications, or none. The party entry points at the check it relies on
// (identityCheckId) and keeps a copy of the confirmed name and date of birth for the back office.
//
// userId is OUR identifier (see users.js), never One Login's `sub`.
// Any well-formed reference is accepted and the application is created on first use. A real
// service would check the reference exists, and that this person is expected on it.
import { kv } from "./store.js";
import { markUsedFor } from "./identities.js";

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
//
// Rule: once a person is confirmed on an application, the application stays on the identity
// check it was linked to. A later check (confirmed or not) never replaces or downgrades it;
// it belongs to the person and can be used for other applications instead.
export async function recordParty(ref, userId, patch) {
  const now = new Date().toISOString();
  const app = await kv.update(key(ref), (stored) => {
    const current = stored ?? { reference: ref, createdAt: now, parties: {} };
    const previous = current.parties[userId] ?? { userId, linkedAt: now };
    const locked = previous.status === "identity_confirmed";
    current.parties[userId] = locked ? { ...previous, updatedAt: now } : { ...previous, ...patch, updatedAt: now };
    current.updatedAt = now;
    return current;
  });
  const party = app.parties[userId];
  // Only record the link on the check if this application actually relies on it.
  if (party.status === "identity_confirmed" && party.identityCheckId === patch.identityCheckId) {
    await markUsedFor(party.identityCheckId, ref);
  }
  return app;
}

// The person is already confirmed on this application (so it keeps its identity check).
export const isConfirmedOn = (app, userId) => app?.parties?.[userId]?.status === "identity_confirmed";

// The party entry for an application that relies on a confirmed identity check.
export function confirmedParty(check) {
  return {
    status: "identity_confirmed",
    identityCheckId: check.checkId,
    name: check.name ?? null,
    birthDate: check.birthDate ?? null,
    levelOfConfidence: check.levelOfConfidence ?? null,
    verifiedAt: check.verifiedAt,
    returnCodes: null,
  };
}

// Plain summary for pages: never shows other people's details.
export function summarise(app, userId) {
  const parties = Object.values(app?.parties ?? {});
  // Everyone invited counts, including people who haven't signed in yet.
  const invited = Object.values(app?.invitations ?? {}).filter((i) => !i.userId || !app.parties?.[i.userId]).length;
  return {
    reference: app?.reference,
    total: parties.length + invited,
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
      identityCheckId: p.identityCheckId ?? null,
      returnCodes: p.returnCodes ?? null,
      linkedAt: p.linkedAt,
      updatedAt: p.updatedAt,
    })),
    // GOV.UK Pay payments for this application: our record of Pay's state (see payments.js).
    payments: Object.values(app.payments ?? {}).map((p) => ({
      paymentId: p.paymentId, reference: p.reference, feeId: p.feeId, description: p.description, amount: p.amount,
      userId: p.userId, status: p.status, finished: p.finished, failureCode: p.failureCode, createdAt: p.createdAt, updatedAt: p.updatedAt,
    })),
  };
}
