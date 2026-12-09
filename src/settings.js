// Journey settings: what this service asks GOV.UK One Login for. Testers change them on
// /settings to match (or deliberately not match) the client's configuration in the One Login
// admin tool, then run the journey and see what One Login does.
//
// Kept per browser in a cookie. Nothing in here is secret: every value is validated against
// the allowlists below, and they only change the /authorize request this browser makes.
import { config } from "./config.js";

export const SCOPES = {
  email: "Email address and whether it's verified",
  phone: "Phone number and whether it's verified",
  "wallet-subject-id": "Identifier used by GOV.UK Wallet",
};

const VOCAB = "https://vocab.account.gov.uk/v1/";
export const CLAIM_OPTIONS = {
  coreIdentityJWT: "Name and date of birth (core identity)",
  address: "Address",
  passport: "Passport details, if a passport was used",
  drivingPermit: "Driving licence details, if a licence was used",
  returnCode: "Return code, if identity could not be proven",
};
export const claimUri = (name) => VOCAB + name;

export const AUTH_LEVELS = {
  "Cl.Cm": "Medium (Cl.Cm): password and a security code",
  Cl: "Low (Cl): password only",
};

export const IDENTITY_MODES = {
  separate: "Yes, as a separate step after signing in (recommended by One Login)",
  single: "Yes, in the same request as signing in",
  off: "No, sign in only (P0)",
};

export const LOCALES = { en: "English", cy: "Welsh (Cymraeg)", "": "Not sent (One Login's default)" };
export const ALGS = { ES256: "ES256 (One Login's default)", RS256: "RS256" };

export function defaults() {
  const scopes = config.scopes.split(/\s+/).filter((s) => s in SCOPES);
  return {
    scopes,
    auth: "Cl.Cm",
    identity: "separate",
    claims: ["coreIdentityJWT", "address", "returnCode"],
    uiLocales: "en",
    pkce: false,
    idTokenAlg: config.idTokenAlg in ALGS ? config.idTokenAlg : "ES256",
    askReference: true,
  };
}

// Accepts form fields or stored JSON. Anything unexpected is dropped, never passed on.
export function normalise(input = {}) {
  const d = defaults();
  const list = (v) => (Array.isArray(v) ? v : v === undefined ? [] : [v]).map(String);
  const pick = (v, allowed, fallback) => (Object.hasOwn(allowed, String(v ?? "")) ? String(v ?? "") : fallback);
  return {
    scopes: [...new Set(list(input.scopes).filter((s) => Object.hasOwn(SCOPES, s)))],
    auth: pick(input.auth, AUTH_LEVELS, d.auth),
    identity: pick(input.identity, IDENTITY_MODES, d.identity),
    claims: [...new Set(list(input.claims).filter((c) => Object.hasOwn(CLAIM_OPTIONS, c)))],
    uiLocales: pick(input.uiLocales, LOCALES, d.uiLocales),
    pkce: input.pkce === true || input.pkce === "on",
    idTokenAlg: pick(input.idTokenAlg, ALGS, d.idTokenAlg),
    // Form posts send "on" or nothing; stored JSON sends a boolean.
    askReference: input.askReference === undefined && !input._form ? d.askReference : input.askReference === true || input.askReference === "on",
  };
}

const COOKIE = "journey-settings";
export function readSettings(req) {
  const raw = (req.headers.cookie ?? "")
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE}=`));
  if (!raw) return defaults();
  try {
    return normalise(JSON.parse(Buffer.from(raw.slice(COOKIE.length + 1), "base64url").toString()));
  } catch {
    return defaults();
  }
}
export function writeSettings(res, settings) {
  res.cookie(COOKIE, Buffer.from(JSON.stringify(settings)).toString("base64url"), {
    httpOnly: true,
    sameSite: "lax",
    secure: config.isHttps,
    maxAge: 180 * 24 * 60 * 60 * 1000,
  });
}
export const clearSettings = (res) => res.clearCookie(COOKIE);

// The /authorize request for a journey ("auth" = sign in, "identity" = prove identity).
export function authorizeRequest(settings, journey) {
  const withIdentity = journey === "identity" || (journey === "auth" && settings.identity === "single");
  const request = {
    journey: withIdentity ? "identity" : "auth",
    scope: ["openid", ...settings.scopes].join(" "),
    vtr: withIdentity ? `${settings.auth}.P2` : settings.auth,
    uiLocales: settings.uiLocales || undefined,
    pkce: settings.pkce,
    idTokenAlg: settings.idTokenAlg,
  };
  if (withIdentity && settings.claims.length) {
    request.claims = { userinfo: Object.fromEntries(settings.claims.map((c) => [claimUri(c), null])) };
  }
  return request;
}

export function summary(settings) {
  const id = settings.identity === "off" ? "no identity" : `identity P2 (${settings.identity === "single" ? "same request" : "separate step"})`;
  return `${settings.auth}, ${id}${settings.identity !== "off" && settings.askReference ? ", application reference" : ""}, scopes: openid${settings.scopes.map((s) => ` ${s}`).join("")}`;
}
