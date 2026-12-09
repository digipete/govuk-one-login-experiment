// User records and the front-end handoff.
//
// Docs: do NOT use `sub` (or email) as your primary key - map it to your own ID.
//   sub#<sub>       -> { userId, firstSeen }          (link table)
//   user#<userId>   -> profile returned to the front end
//   code#<code>     -> { userId }  single-use, 60 s   (handoff code)
import { randomBytes, randomUUID } from "node:crypto";
import { kv } from "./store.js";

export const HANDOFF_TTL_SECONDS = 60;

export async function linkUser(sub) {
  return kv.putIfAbsent(`sub#${sub}`, { userId: randomUUID(), firstSeen: new Date().toISOString() });
}

// Keep only what a front end needs. Never store or return One Login tokens.
// `identityCheck` is the stored check (identities.js) when this sign-in confirmed an identity.
export async function saveProfile(userId, { idClaims, userinfo, identity, identityCheck }) {
  const previous = (await kv.get(`user#${userId}`)) ?? {};
  const profile = {
    userId,
    email: userinfo.email ?? null,
    emailVerified: userinfo.email_verified ?? null,
    phoneNumber: userinfo.phone_number ?? null,
    phoneNumberVerified: userinfo.phone_number_verified ?? null,
    authLevel: idClaims.vot,
    // An auth-only sign-in must not wipe an identity proven earlier.
    identity: identity
      ? { ...identity, checkId: identityCheck?.checkId ?? null, verifiedAt: identityCheck?.verifiedAt ?? new Date().toISOString() }
      : (previous.identity ?? null),
    // Every identity check this person has done, newest last (ids only; see identities.js).
    identityChecks: [...(previous.identityChecks ?? []), ...(identityCheck ? [identityCheck.checkId] : [])],
    firstSeen: previous.firstSeen ?? new Date().toISOString(),
    // Application references this person has linked to (see applications.js).
    applications: previous.applications ?? [],
    lastApplicationRef: previous.lastApplicationRef ?? null,
    lastSignInAt: new Date().toISOString(),
  };
  await kv.put(`user#${userId}`, profile);
  return profile;
}

export const getProfile = (userId) => kv.get(`user#${userId}`);

export async function issueHandoffCode(userId) {
  const code = randomBytes(32).toString("base64url");
  await kv.put(`code#${code}`, { userId }, HANDOFF_TTL_SECONDS);
  return code;
}

export async function redeemHandoffCode(code) {
  if (typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code)) return undefined;
  const entry = await kv.take(`code#${code}`);
  return entry ? getProfile(entry.userId) : undefined;
}

// Set (or clear, with null) the application a new identity check is for. A Post Office
// result days later goes to this application, and to none if the person had no reference.
export function setPendingApplication(userId, ref) {
  return kv.update(`user#${userId}`, (profile) => ({ ...(profile ?? { userId }), lastApplicationRef: ref ?? null }));
}

// Point the person's confirmed identity at its stored check (for identities proven before
// checks were stored separately).
export function setIdentityCheckId(userId, checkId) {
  return kv.update(`user#${userId}`, (profile) => {
    const p = profile ?? { userId };
    if (p.identity) p.identity.checkId = checkId;
    p.identityChecks = [...new Set([...(p.identityChecks ?? []), checkId])];
    return p;
  });
}

// Remember which applications a person is on, and the one they most recently started
// proving their identity for (used when they come back from a Post Office check days later).
export function addApplicationToProfile(userId, ref) {
  return kv.update(`user#${userId}`, (profile) => {
    const p = profile ?? { userId };
    p.applications = [...new Set([...(p.applications ?? []), ref])];
    p.lastApplicationRef = ref;
    return p;
  });
}
