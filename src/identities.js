// Identity checks: one record per time a person proves their identity with One Login.
//
// An identity check belongs to a PERSON, not to an application. The same check can be used
// for many applications, or for none (someone can prove their identity before they have an
// application reference, and link it later).
//
//   identitycheck#<checkId> -> { checkId, userId, outcome, name?, birthDate?, levelOfConfidence?,
//                                verifiedAt, returnCodes?, usedFor: [<REF>, ...] }
//
// The person's profile points at their latest confirmed check (profile.identity.checkId).
// Each application's party entry points at the check it relies on (party.identityCheckId).
// A newer check does not silently replace the one an application already relies on.
import { randomUUID } from "node:crypto";
import { kv } from "./store.js";

const key = (checkId) => `identitycheck#${checkId}`;

export const getIdentityCheck = (checkId) => kv.get(key(checkId));

// Name and date of birth from the verified core identity credential.
export function identitySummary(identity) {
  const parts = identity?.vc?.credentialSubject?.name?.[0]?.nameParts ?? [];
  const name = [
    ...parts.filter((p) => p.type === "GivenName").map((p) => p.value),
    ...parts.filter((p) => p.type === "FamilyName").map((p) => p.value),
  ].join(" ");
  return {
    name: name || null,
    birthDate: identity?.vc?.credentialSubject?.birthDate?.[0]?.value ?? null,
    levelOfConfidence: identity?.vot ?? null,
  };
}

// Record the outcome of one identity journey. Returns the stored check.
export async function recordIdentityCheck(userId, { identity, returnCodes, verifiedAt } = {}) {
  const check = {
    checkId: randomUUID(),
    userId,
    outcome: identity ? "confirmed" : returnCodes ? "not_confirmed" : "details_missing",
    ...(identity ? identitySummary(identity) : {}),
    returnCodes: returnCodes ?? null,
    verifiedAt: verifiedAt ?? new Date().toISOString(),
    usedFor: [],
  };
  await kv.put(key(check.checkId), check);
  return check;
}

// Note that an application relies on this check (idempotent).
export async function markUsedFor(checkId, ref) {
  if (!checkId || !(await getIdentityCheck(checkId))) return undefined;
  return kv.update(key(checkId), (check) => {
    check.usedFor = [...new Set([...(check.usedFor ?? []), ref])];
    return check;
  });
}

// What the back office sees for one check.
export const forCaseworker = (check) => ({
  checkId: check.checkId,
  userId: check.userId,
  outcome: check.outcome,
  name: check.name ?? null,
  birthDate: check.birthDate ?? null,
  levelOfConfidence: check.levelOfConfidence ?? null,
  verifiedAt: check.verifiedAt,
  returnCodes: check.returnCodes ?? null,
  usedFor: check.usedFor ?? [],
});
