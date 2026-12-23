// References and invitations, created by an operational user.
//
// An operational user creates a reference (an application), then invites each person who needs
// to prove their identity. Each invitation has its own personal link. The person never types the
// reference: the link carries it. People can only join an application through an invitation.
//
//   application#<REF>        -> { reference, description, createdBy, createdAt, parties, invitations }
//   invitation               -> { inviteId, name, email, role, status, sentAt, openedAt?,
//                                 userId?, claimedAt?, oneLoginEmail?, emailMismatch?, flags? }
//   invite#<sha256(token)>   -> { reference, inviteId }        (we never store the link itself)
//   index#references         -> [REF, ...] newest first        (for the operational home page)
//
// Once someone signs in through an invitation and their account is accepted, the invitation is
// theirs: the same link can't be used by another One Login account. Their identity check is
// matched to the invitation by our userId.
//
// After signing in, the One Login email is checked against the invited email BEFORE the link is
// claimed. A match carries straight on. A mismatch is shown to the person, who can sign in with
// another account, continue with this one, or say the invitation isn't for them. Every route that
// isn't the straightforward one adds a review flag for caseworkers (see FLAGS).
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { kv } from "./store.js";
import { getApplication, normaliseReference } from "./applications.js";

export const ROLES = {
  executor: "Executor",
  administrator: "Administrator",
  beneficiary: "Beneficiary (transferee)",
  attorney: "Attorney",
  applicant: "Person lodging the application",
  other: "Other",
};

export const INVITE_STATUS = {
  sent: "Invitation sent",
  opened: "Invitation opened",
  signed_in: "Signed in",
  started: "Identity check started",
  identity_confirmed: "Identity confirmed",
  identity_not_confirmed: "Identity not confirmed",
  not_finished: "Did not finish",
  details_missing: "Identity details not received",
  not_for_them: "Opened by someone it wasn't for",
};

// Routes that weren't straightforward. Each one is kept on the invitation, with when it happened,
// so a caseworker can review it. Flags are never removed.
export const FLAGS = {
  different_email: "Continued with a different email address from the one invited",
  switched_account: "Signed in with another account first, then switched",
  not_for_them: "Someone who signed in said this invitation wasn't for them",
  link_reused: "Another One Login account tried to use this invitation link",
  name_differs: "The name confirmed by One Login differs from the name on the invitation",
  reused_identity: "Used an identity proved earlier, not a new check",
  identity_retry: "Identity was not confirmed at first, then confirmed later",
};

const LINK_DAYS = 28;
const appKey = (ref) => `application#${ref}`;
const tokenKey = (token) => `invite#${createHash("sha256").update(token).digest("hex")}`;
const tokenShape = /^[A-Za-z0-9_-]{43}$/;

export const isValidEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email ?? "").trim());
const sameEmail = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

// ASN-1234-AB style, avoiding letters that look like numbers.
function generateReference() {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  return `ASN-${randomInt(1000, 10000)}-${letters[randomInt(letters.length)]}${letters[randomInt(letters.length)]}`;
}

// Create a reference. Returns { reference, created: true } or { reference, created: false } if it exists.
export async function createReference({ reference, description }) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const ref = reference ?? generateReference();
    const now = new Date().toISOString();
    const record = {
      reference: ref,
      description: description || null,
      createdBy: "operational",
      createdAt: now,
      updatedAt: now,
      parties: {},
      invitations: {},
    };
    if ((await kv.putIfAbsent(appKey(ref), record)) === record) {
      await kv.update("index#references", (list) => [ref, ...(list ?? []).filter((r) => r !== ref)].slice(0, 200));
      return { reference: ref, created: true };
    }
    if (reference) return { reference: ref, created: false }; // the operational user's reference already exists
  }
  throw new Error("Could not generate a unique reference");
}

export async function recentReferences(limit = 20) {
  return ((await kv.get("index#references")) ?? []).slice(0, limit);
}

export async function findReference(raw) {
  const ref = normaliseReference(raw);
  if (!ref) return { ref: null, app: undefined };
  return { ref, app: await getApplication(ref) };
}

// A new personal link. Only a hash of it is stored, so the link can't be read back from the database.
async function issueLink(reference, inviteId) {
  const token = randomBytes(32).toString("base64url");
  await kv.put(tokenKey(token), { reference, inviteId }, LINK_DAYS * 24 * 3600);
  return { token, key: tokenKey(token) };
}

// Invite someone to prove their identity for a reference. Returns { token, invitation } or { duplicate }.
export async function invite(reference, { name, email, role }) {
  const app = await getApplication(reference);
  if (!app) throw new Error(`No such reference ${reference}`);
  const duplicate = Object.values(app.invitations ?? {}).find((i) => sameEmail(i.email, email));
  if (duplicate) return { duplicate };
  const inviteId = randomUUID();
  const link = await issueLink(reference, inviteId);
  const invitation = {
    inviteId,
    lastTokenKey: link.key,
    name: name.trim(),
    email: email.trim(),
    role,
    status: "sent",
    sentAt: new Date().toISOString(),
  };
  await kv.update(appKey(reference), (current) => {
    current.invitations = { ...(current.invitations ?? {}), [invitation.inviteId]: invitation };
    current.updatedAt = invitation.sentAt;
    return current;
  });
  return { token: link.token, invitation };
}

// A new link for an invitation (the old one stops working).
export async function resend(reference, inviteId) {
  const app = await getApplication(reference);
  const invitation = app?.invitations?.[inviteId];
  if (!invitation) return undefined;
  if (invitation.lastTokenKey) await kv.del(invitation.lastTokenKey);
  const link = await issueLink(reference, inviteId);
  await kv.update(appKey(reference), (current) => {
    current.invitations[inviteId] = { ...current.invitations[inviteId], sentAt: new Date().toISOString(), lastTokenKey: link.key };
    return current;
  });
  return { token: link.token, invitation };
}

// The invitation a link is for, or undefined.
export async function resolveLink(token) {
  if (typeof token !== "string" || !tokenShape.test(token)) return undefined;
  const entry = await kv.get(tokenKey(token));
  if (!entry) return undefined;
  const app = await getApplication(entry.reference);
  const invitation = app?.invitations?.[entry.inviteId];
  return invitation ? { reference: entry.reference, inviteId: entry.inviteId, app, invitation } : undefined;
}

export function markOpened(reference, inviteId) {
  return kv.update(appKey(reference), (current) => {
    const i = current.invitations[inviteId];
    if (i.status === "sent") current.invitations[inviteId] = { ...i, status: "opened", openedAt: new Date().toISOString() };
    return current;
  });
}

// Does the name One Login confirmed look like a different person from the invited name? Compares
// the last name and the first initial, ignoring case and punctuation (Kim / Kimberley is fine).
export function namesDiffer(invited, verified) {
  const words = (n) => String(n ?? "").toLowerCase().replace(/[^a-z\s'-]/g, " ").split(/\s+/).filter(Boolean);
  const a = words(invited), b = words(verified);
  if (!a.length || !b.length) return false;
  return a.at(-1) !== b.at(-1) || a[0][0] !== b[0][0];
}

export async function getInvitation(reference, inviteId) {
  return (await getApplication(reference))?.invitations?.[inviteId];
}

// Add a review flag (once per code and note). Returns nothing.
export async function flagInvitation(reference, inviteId, code, note = null) {
  if (!FLAGS[code]) throw new Error(`Unknown flag ${code}`);
  await kv.update(appKey(reference), (current) => {
    const i = current?.invitations?.[inviteId];
    if (!i) return current;
    const flags = i.flags ?? [];
    if (!flags.some((f) => f.code === code && f.note === note)) {
      current.invitations[inviteId] = { ...i, flags: [...flags, { code, note, at: new Date().toISOString() }].slice(-50) };
    }
    return current;
  });
}

// Before claiming: is this account allowed to use the invitation, and does its email match?
// "mine" = already claimed by this account; "someone_else" = claimed by another account;
// "match" / "mismatch" = not claimed yet, emails compared ignoring case and spaces.
export async function checkAccount(reference, inviteId, userId, oneLoginEmail) {
  const i = await getInvitation(reference, inviteId);
  if (!i) return "missing";
  if (i.userId) return i.userId === userId ? "mine" : "someone_else";
  return sameEmail(oneLoginEmail, i.email) ? "match" : "mismatch";
}

// Has this person claimed an invitation to this application? Nobody's identity check may be added
// to an application without one, whatever page or address the request came from.
export async function hasClaimedInvitation(reference, userId) {
  if (!reference || !userId) return false;
  const app = await getApplication(reference);
  return Object.values(app?.invitations ?? {}).some((i) => i.userId === userId);
}

// Someone who signed in says the invitation isn't for them. The link stays unclaimed.
export async function markNotForThem(reference, inviteId, oneLoginEmail) {
  await kv.update(appKey(reference), (current) => {
    const i = current?.invitations?.[inviteId];
    if (i && !i.userId) current.invitations[inviteId] = { ...i, status: "not_for_them" };
    return current;
  });
  await flagInvitation(reference, inviteId, "not_for_them", oneLoginEmail ? `Signed in as ${oneLoginEmail}` : null);
}

// Tie the invitation to the One Login account that signed in through it. Returns { ok } or
// { ok: false, reason: "someone_else" } if a different account already used this invitation.
// Callers check the email first (checkAccount); a different email is recorded and flagged.
export async function claim(reference, inviteId, userId, oneLoginEmail) {
  let result = { ok: true };
  await kv.update(appKey(reference), (current) => {
    const i = current.invitations?.[inviteId];
    if (!i) {
      result = { ok: false, reason: "missing" };
      return current;
    }
    if (i.userId && i.userId !== userId) {
      result = { ok: false, reason: "someone_else" };
      return current;
    }
    current.invitations[inviteId] = {
      ...i,
      userId,
      claimedAt: i.claimedAt ?? new Date().toISOString(),
      status: ["sent", "opened", "not_for_them"].includes(i.status) ? "signed_in" : i.status,
      oneLoginEmail: oneLoginEmail ?? i.oneLoginEmail ?? null,
      emailMismatch: oneLoginEmail ? !sameEmail(oneLoginEmail, i.email) : (i.emailMismatch ?? false),
    };
    return current;
  });
  return result;
}

// What the operational user sees for each invitation: the person's progress comes from their
// identity check on the application once they've signed in.
export function invitationRows(app) {
  return Object.values(app?.invitations ?? {})
    .sort((a, b) => a.sentAt.localeCompare(b.sentAt))
    .map((i) => {
      const party = i.userId ? app.parties?.[i.userId] : undefined;
      const status = party?.status ?? i.status;
      return {
        inviteId: i.inviteId,
        name: i.name,
        email: i.email,
        role: i.role,
        roleText: ROLES[i.role] ?? i.role,
        status,
        statusText: INVITE_STATUS[status] ?? status,
        sentAt: i.sentAt,
        openedAt: i.openedAt ?? null,
        oneLoginEmail: i.oneLoginEmail ?? null,
        emailMismatch: Boolean(i.emailMismatch),
        flags: (i.flags ?? []).map((f) => ({ ...f, text: FLAGS[f.code] ?? f.code })),
        verifiedName: party?.name ?? null,
        verifiedAt: party?.status === "identity_confirmed" ? party.verifiedAt : null,
        identityCheckId: party?.identityCheckId ?? null,
        returnCodes: party?.returnCodes ?? null,
        userId: i.userId ?? null,
      };
    });
}
