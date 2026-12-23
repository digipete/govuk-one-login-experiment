// The user-facing service: what a member of the public sees when they use a service
// that is connected to GOV.UK One Login. No tokens, claims or JSON on these pages.
// The developer view (raw claims) is at /developer.
//
// Journey (see docs/USER-JOURNEY.md):
//   /  start page -> Start -> One Login sign in (Cl.Cm) -> /account
//   /account -> Prove your identity -> /prove-your-identity -> Continue -> One Login (Cl.Cm.P2)
//   -> /check-details -> Confirm -> /confirmation
//   Problems: /identity-not-confirmed (returnCode), cancelled or failed (access_denied),
//   /session-expired, service unavailable (unauthorized_client), technical problem.
//   In person (Post Office) return: One Login's email link -> /return (the LandingPageUrl)
//   -> sign in (Cl.Cm) -> /identity-check-result -> Continue -> Cl.Cm.P2 -> /check-details
import express from "express";
import { config } from "./config.js";
import { getApplication, isConfirmedOn, recordParty, STATUS, summarise, confirmedParty } from "./applications.js";
import {
  ROLES, checkAccount, claim, flagInvitation, getInvitation, hasClaimedInvitation, markNotForThem, markOpened, namesDiffer, resolveLink,
} from "./invitations.js";
import { addApplicationToProfile, getProfile, setIdentityCheckId, setPendingApplication } from "./users.js";
import { getIdentityCheck, recordIdentityCheck } from "./identities.js";
import {
  ALGS, AUTH_LEVELS, CLAIM_OPTIONS, IDENTITY_MODES, LOCALES, SCOPES,
  authorizeRequest, clearSettings, defaults, normalise, readSettings, summary, writeSettings,
} from "./settings.js";

export const esc = (v) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const serviceName = config.serviceName;

// GOV.UK Design System look (colours, type scale, spacing) written by hand, without the crown,
// the GOV.UK logotype or the Transport font, which are only for services on gov.uk.
const CSS = `
*{box-sizing:border-box}
body{margin:0;font-family:Arial,Helvetica,sans-serif;font-size:19px;line-height:1.32;color:#0b0c0c;background:#fff;-webkit-font-smoothing:antialiased}
a{color:#1d70b8;text-decoration:underline;text-decoration-thickness:max(1px,.0625rem);text-underline-offset:.15em}
a:visited{color:#4c2c92} a:hover{color:#003078;text-decoration-thickness:max(3px,.1875rem)}
a:focus,.btn:focus,summary:focus{outline:3px solid transparent;color:#0b0c0c;background:#fd0;box-shadow:0 -2px #fd0,0 4px #0b0c0c;text-decoration:none}
.skip{position:absolute;left:-9999px}.skip:focus{position:static;display:block;padding:10px 15px}
.header{background:#0b0c0c;color:#fff;border-bottom:10px solid #1d70b8}
.header .wrap{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;padding-top:12px;padding-bottom:12px}
.header a{color:#fff;text-decoration:none;font-weight:700}.header a:hover{text-decoration:underline}
.service-name{font-size:24px;font-weight:700}
.ol-bar{background:#1d70b8;color:#fff;font-size:16px}
.ol-bar .wrap{display:flex;justify-content:space-between;gap:12px;padding-top:0;padding-bottom:10px}
.ol-bar a{color:#fff;font-weight:700}
.wrap{max-width:960px;margin:0 auto;padding-left:15px;padding-right:15px}
@media(min-width:641px){.wrap{padding-left:30px;padding-right:30px}}
.phase{padding:10px 0;border-bottom:1px solid #b1b4b6;font-size:16px}
.small{font-size:14px;color:#505a5f}
.form-group{margin-bottom:30px;border:0;padding:0}.form-group legend{font-weight:700;font-size:24px;margin-bottom:10px}
.hint{color:#505a5f;margin:0 0 15px}
.choice{display:flex;gap:10px;align-items:flex-start;margin-bottom:10px}
.choice input{width:24px;height:24px;margin:2px 0 0;flex:none;accent-color:#0b0c0c}
.choice small{display:block;color:#505a5f;font-size:16px}
pre{background:#f3f2f1;padding:12px;overflow-x:auto;font-size:14px;white-space:pre-wrap;word-break:break-all}
.tag{display:inline-block;background:#d2e2f1;color:#0c2d4a;font-weight:700;padding:2px 8px;margin-right:8px}
main{padding:30px 0 60px;max-width:640px}
h1{font-size:32px;line-height:1.1;margin:0 0 30px}@media(min-width:641px){h1{font-size:48px;line-height:1.04}}
h2{font-size:24px;margin:30px 0 15px}
p,ul,ol{margin:0 0 20px}li{margin-bottom:5px}
.lead{font-size:24px}
.caption{color:#505a5f;font-size:19px;display:block;margin-bottom:5px}
.btn{display:inline-block;font-size:19px;line-height:1.19;padding:8px 10px 7px;border:2px solid transparent;color:#fff;background:#00703c;box-shadow:0 2px 0 #002d18;text-decoration:none;cursor:pointer;margin:0 15px 32px 0;font-family:inherit}
.btn:visited,.btn:hover{color:#fff}.btn:hover{background:#005a30}
.btn.start{font-size:24px;font-weight:700;display:inline-flex;align-items:center;gap:10px}
.btn.secondary{background:#f3f2f1;color:#0b0c0c;box-shadow:0 2px 0 #929191}.btn.secondary:hover{background:#dbdad9;color:#0b0c0c}
.inset{border-left:10px solid #b1b4b6;padding:15px;margin:20px 0 30px}
.warning{display:flex;gap:15px;align-items:flex-start;font-weight:700;margin:20px 0 30px}
.warning i{flex:none;width:35px;height:35px;border-radius:50%;background:#0b0c0c;color:#fff;font-style:normal;font-size:30px;line-height:35px;text-align:center}
.panel{background:#00703c;color:#fff;text-align:center;padding:35px;margin-bottom:30px}
.panel h1{margin:0 0 15px}.panel p{font-size:24px;margin:0}
.notice{border:5px solid #1d70b8;margin-bottom:30px}.notice .title{background:#1d70b8;color:#fff;padding:5px 15px 8px;font-size:19px;margin:0}
.notice .body{padding:15px 20px}.notice.success{border-color:#00703c}.notice.success .title{background:#00703c}
.summary{margin:0 0 30px;border-collapse:collapse;width:100%}
.summary th,.summary td{text-align:left;vertical-align:top;padding:10px 20px 10px 0;border-bottom:1px solid #b1b4b6}
.summary th{width:35%}
details{margin:0 0 30px}summary{color:#1d70b8;cursor:pointer;text-decoration:underline}
details .inner{border-left:5px solid #b1b4b6;padding:15px;margin-top:5px}
code{font-family:monospace;font-size:16px;word-break:break-all}
.footer{background:#f3f2f1;border-top:1px solid #b1b4b6;padding:25px 0;font-size:16px;color:#505a5f}
.footer a{color:#0b0c0c}
.ops main{max-width:none}.ops .header{border-bottom-color:#b58840}
.ops-tag{background:#f3f2f1;color:#0b0c0c;font-size:16px;font-weight:700;padding:2px 8px}
.table{border-collapse:collapse;width:100%;margin:0 0 30px;font-size:16px}
.table caption{text-align:left;font-weight:700;font-size:24px;margin-bottom:15px}
.table th,.table td{text-align:left;vertical-align:top;padding:10px 20px 10px 0;border-bottom:1px solid #b1b4b6}
.status{display:inline-block;font-weight:700;padding:2px 8px;font-size:16px;background:#e8f1f8;color:#0c2d4a}
.status.done{background:#cce2d8;color:#005a30}.status.bad{background:#f4cdc6;color:#2a0b06}.status.wait{background:#fff7bf;color:#594d00}
.flag{display:block;color:#942514;font-weight:700;font-size:16px;margin-top:4px}
.field{margin-bottom:30px}.field label{display:block;font-weight:700;margin-bottom:5px}
.field input,.field select{font:inherit;font-size:19px;padding:6px 8px;border:2px solid #0b0c0c;width:100%;max-width:24em;background:#fff}
.field.error{border-left:5px solid #d4351c;padding-left:15px}.field.error input,.field.error select{border-color:#d4351c}
.field .msg{color:#d4351c;font-weight:700;margin:0 0 10px}
.error-summary{border:5px solid #d4351c;padding:15px 20px;margin-bottom:30px}.error-summary h2{margin-top:0}.error-summary a{color:#d4351c;font-weight:700}
.email{border:1px solid #b1b4b6;background:#fff;padding:20px;margin:0 0 30px;box-shadow:0 2px 0 #b1b4b6}
.email .meta{font-size:16px;border-bottom:1px solid #b1b4b6;padding-bottom:10px;margin-bottom:20px}.email .meta p{margin:0 0 4px}
@media(max-width:640px){.stack thead{display:none}.stack tr{display:block;border-bottom:1px solid #b1b4b6;padding:10px 0}.stack td{display:block;border:0;padding:3px 0}.stack td[data-l]::before{content:attr(data-l) ": ";font-weight:700}}
`;

export function layout(title, body, req, { settings, area } = {}) {
  const signedIn = Boolean(req.session?.user);
  if (area === "operational") {
    // Staff screens: no One Login sign-in bar or journey settings, wider for tables.
    return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} - ${esc(serviceName)} operational</title><style>${CSS}</style></head><body class="ops">
<a class="skip" href="#main">Skip to main content</a>
<header class="header"><div class="wrap"><a class="service-name" href="/operational">${esc(serviceName)} <span class="ops-tag">Operational</span></a></div></header>
<div class="wrap">
<div class="phase"><span class="tag">Prototype</span>Operational view for staff. Not a real service. Use test details only.</div>
<main id="main">${body}</main>
</div>
<footer class="footer"><div class="wrap">Prototype. A real service would need staff sign-in and permissions for these screens.
<a href="/operational">Operational home</a> · <a href="/">Public service</a></div></footer>
</body></html>`;
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} - ${esc(serviceName)}</title><style>${CSS}</style></head><body>
<a class="skip" href="#main">Skip to main content</a>
<header class="header"><div class="wrap"><a class="service-name" href="/">${esc(serviceName)}</a></div></header>
${
  signedIn
    ? `<div class="ol-bar"><div class="wrap"><span>Signed in with GOV.UK One Login</span><a href="/sign-out" id="sign-out">Sign out</a></div></div>`
    : ""
}
<div class="wrap">
<div class="phase"><span class="tag">Prototype</span>This is not a real service. It is for testing GOV.UK One Login. Use test details only.
<br><span class="small">Asking One Login for: ${esc(summary(settings ?? readSettings(req)))}. <a href="/settings" id="settings-link">Journey settings</a></span></div>
<main id="main">${body}</main>
</div>
<footer class="footer"><div class="wrap">Prototype connected to the GOV.UK One Login ${esc(config.envName === "local" ? "test" : "integration (test)")} environment.
<a href="/settings">Journey settings</a> · <a href="/developer">Developer view</a></div></footer>
</body></html>`;
}

// --- Reading what One Login returned, for display -----------------------------------------

function nameOf(identity) {
  const parts = identity?.vc?.credentialSubject?.name?.[0]?.nameParts ?? [];
  const given = parts.filter((p) => p.type === "GivenName").map((p) => p.value);
  const family = parts.filter((p) => p.type === "FamilyName").map((p) => p.value);
  return [...given, ...family].join(" ") || null;
}
function givenNameOf(identity) {
  const parts = identity?.vc?.credentialSubject?.name?.[0]?.nameParts ?? [];
  return parts.find((p) => p.type === "GivenName")?.value ?? null;
}
function birthDateOf(identity) {
  const raw = identity?.vc?.credentialSubject?.birthDate?.[0]?.value;
  if (!raw) return null;
  const d = new Date(`${raw}T00:00:00Z`);
  return Number.isNaN(d.getTime())
    ? raw
    : d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}
function addressLines(identity) {
  const a = identity?.address?.[0];
  if (!a) return [];
  const street = [a.buildingNumber, a.streetName].filter(Boolean).join(" ");
  return [a.subBuildingName, a.buildingName, street, a.dependentAddressLocality, a.addressLocality, a.postalCode].filter(
    Boolean
  );
}
// returnCode is [{ code: "C" }] in One Login's docs; accept bare letters too.
export const returnCodeLetters = (codes) => (codes ?? []).map((c) => (typeof c === "string" ? c : c?.code)).filter(Boolean);

// --- Pages used by server.js (callback outcomes) ------------------------------------------

const technical = (message, reference) =>
  message
    ? `<details><summary>Technical details (for testers)</summary><div class="inner">
       <p id="error">${esc(message)}</p>${reference ? `<p>Reference: <code>${esc(reference)}</code></p>` : ""}</div></details>`
    : "";

// What a tester should check in the admin tool when One Login says no.
const ERROR_HINTS = {
  invalid_scope: "A scope this service asked for is not enabled for the client. Compare <strong>Scopes</strong> in the admin tool with the scopes ticked in Journey settings.",
  invalid_request: "One Login did not accept the request. Common causes: identity proving is not switched on for the client (asked for P2), a claim is not allowed for the client, the level of authentication is not allowed, or the client requires PKCE.",
  unauthorized_client: "The client is not allowed to make this request, or has been deactivated.",
  access_denied: "The user stopped, their One Login session was lost, or identity could not be proven and the return code claim was not requested.",
  login_required: "The user could not re-authenticate.",
  temporarily_unavailable: "One Login is temporarily unavailable. Try again later.",
};
const requestSent = (params) =>
  params ? `<p>Request sent to One Login:</p><pre>${esc(JSON.stringify(params, null, 2))}</pre>` : "";
const testerHint = (error, params) =>
  `<details><summary>What to check (for testers)</summary><div class="inner">
     <p>${ERROR_HINTS[error] ?? "See One Login's list of authorisation errors."}</p>${requestSent(params)}
     <p><a href="/settings">Change Journey settings</a></p></div></details>`;

// One Login sent the user back with ?error=... (docs: authorize errors)
export function problemPage(req, error, description, params) {
  if (error === "access_denied") {
    return layout(
      "You did not finish",
      `<h1>You did not finish signing in or proving your identity</h1>
       <p>This can happen if you stopped part way through, if your browser lost track of what you were doing (for example, you switched browser), or if GOV.UK One Login could not confirm your identity with the details you gave.</p>
       <p>Nothing has been saved. You can try again.</p>
       <a class="btn" href="/start" id="try-again">Try again</a>
       ${technical(`${error}: ${description ?? ""}`)}${testerHint(error, params)}`,
      req
    );
  }
  if (error === "unauthorized_client") {
    return layout(
      "Service unavailable",
      `<h1>Sorry, the service is unavailable</h1><p>You cannot use ${esc(serviceName)} at the moment.</p><p>Try again later.</p>${technical(`${error}: ${description ?? ""}`)}${testerHint(error, params)}`,
      req
    );
  }
  return layout(
    "Sorry, there is a problem",
    `<h1>Sorry, there is a problem with the service</h1><p>Try again later.</p><a class="btn" href="/start">Try again</a>${technical(`${error}: ${description ?? ""}`)}${testerHint(error, params)}`,
    req
  );
}

export function sessionExpiredPage(req) {
  return layout(
    "Your session has timed out",
    `<h1>Your session has timed out</h1>
     <p>We have not saved your answers. This happens if you do not do anything for 1 hour, or if you use the browser's back button after signing in.</p>
     <a class="btn" href="/start" id="sign-in-again">Sign in again</a>
     ${technical("No sign-in in progress for this browser (expired or replayed callback)")}`,
    req
  );
}

const TOKEN_HINTS = [
  [/alg|algorithm/i, "The ID token was signed with a different algorithm from the one this service expects. Compare <strong>ID token signing algorithm</strong> in the admin tool with Journey settings."],
  [/invalid_client|client assertion|unauthori[sz]ed/i, "One Login did not accept this service's private key. Check the <strong>public key</strong> in the admin tool matches the key this service uses."],
  [/invalid_grant|code_verifier|pkce/i, "The authorisation code was refused. If the client enforces PKCE, tick PKCE in Journey settings. A code can also only be used once."],
  [/vot/i, "One Login returned a different level of authentication from the one requested."],
];
export function errorPage(req, message, reference) {
  const hint = TOKEN_HINTS.find(([re]) => re.test(message ?? ""))?.[1];
  return layout(
    "Sorry, there is a problem",
    `<h1>Sorry, there is a problem with the service</h1>
     <p>Try again later.</p><p><a href="/">Go to the start page</a></p>${technical(message, reference)}
     ${hint ? `<details><summary>What to check (for testers)</summary><div class="inner"><p>${hint}</p><p><a href="/settings">Journey settings</a></p></div></details>` : ""}`,
    req
  );
}

export function signedOutPage(req) {
  return layout(
    "You have signed out",
    `<h1>You have signed out</h1>
     <p id="signed-out">You have signed out of ${esc(serviceName)} and GOV.UK One Login.</p>
     <p>If you're using a shared computer, close your browser to keep your details safe.</p>
     <a class="btn" href="/start">Sign in again</a>`,
    req
  );
}

function choices(type, name, options, selected) {
  return Object.entries(options)
    .map(([value, label], i) => {
      const id = `${name}-${i}`;
      const checked = type === "radio" ? selected === value : selected.includes(value);
      return `<div class="choice"><input type="${type}" id="${id}" name="${name}" value="${esc(value)}"${checked ? " checked" : ""}>
        <label for="${id}">${esc(label)}${type === "checkbox" && name === "claims" ? `<small><code>${esc(value)}</code></small>` : ""}${type === "checkbox" && name === "scopes" ? `<small><code>${esc(value)}</code></small>` : ""}</label></div>`;
    })
    .join("");
}

export function settingsPage(req, settings, saved = false) {
  // Rendered with the settings just saved (the cookie only arrives on the next request).
  const preview = {
    "Sign in": authorizeRequest(settings, "auth"),
    ...(settings.identity === "separate" ? { "Prove identity": authorizeRequest(settings, "identity") } : {}),
  };
  const shown = Object.fromEntries(
    Object.entries(preview).map(([k, r]) => [
      k,
      { scope: r.scope, vtr: JSON.stringify([r.vtr]), ...(r.claims ? { claims: JSON.stringify(r.claims) } : {}), ...(r.uiLocales ? { ui_locales: r.uiLocales } : {}), ...(r.pkce ? { code_challenge_method: "S256" } : {}) },
    ])
  );
  const page = layout(
    "Journey settings",
    `${saved ? `<div class="notice success" id="saved"><h2 class="title">Settings saved</h2><div class="body"><p>The next journey in this browser will use them. <a href="/start">Start the journey</a></p></div></div>` : ""}
     <span class="caption">For testers</span>
     <h1>Journey settings</h1>
     <p>Choose what ${esc(serviceName)} asks GOV.UK One Login for. Match them to the client's settings in the <a href="https://admin.sign-in.service.gov.uk/">One Login admin tool</a>, or deliberately ask for something the client does not allow and see what One Login does.</p>
     <p>Settings are saved in this browser only. Client <code>${esc(config.clientId)}</code> at <code>${esc(config.issuer)}</code>.</p>
     <form method="post" action="/settings">
       <fieldset class="form-group"><legend>Scopes</legend>
         <p class="hint">Admin tool: <strong>Scopes</strong>. <code>openid</code> is always sent.</p>
         ${choices("checkbox", "scopes", SCOPES, settings.scopes)}</fieldset>
       <fieldset class="form-group"><legend>Level of authentication</legend>
         <p class="hint">Admin tool: <strong>Level of authentication</strong>.</p>
         ${choices("radio", "auth", AUTH_LEVELS, settings.auth)}</fieldset>
       <fieldset class="form-group"><legend>Prove the user's identity?</legend>
         <p class="hint">Admin tool: <strong>Prove user's identities</strong> (level of confidence P2).</p>
         ${choices("radio", "identity", IDENTITY_MODES, settings.identity)}</fieldset>
       <fieldset class="form-group"><legend>Identity claims</legend>
         <p class="hint">Admin tool: <strong>Claims</strong>. Only sent when proving identity.</p>
         ${choices("checkbox", "claims", CLAIM_OPTIONS, settings.claims)}</fieldset>
       <fieldset class="form-group"><legend>Language of One Login's pages</legend>
         <p class="hint">Sent as <code>ui_locales</code>.</p>
         ${choices("radio", "uiLocales", LOCALES, settings.uiLocales)}</fieldset>
       <fieldset class="form-group"><legend>PKCE</legend>
         <p class="hint">Needed if the client's configuration enforces PKCE.</p>
         <div class="choice"><input type="checkbox" id="pkce" name="pkce"${settings.pkce ? " checked" : ""}><label for="pkce">Send a PKCE code challenge (S256)</label></div></fieldset>
       <fieldset class="form-group"><legend>ID token signing algorithm</legend>
         <p class="hint">Admin tool: <strong>ID token signing algorithm</strong>. This service rejects tokens signed any other way.</p>
         ${choices("radio", "idTokenAlg", ALGS, settings.idTokenAlg)}</fieldset>
       <button class="btn" type="submit" id="save-settings">Save settings</button>
     </form>
     <form method="post" action="/settings/reset"><button class="btn secondary" type="submit" id="reset-settings">Reset to defaults</button></form>
     <h2>What will be sent</h2>
     <pre id="preview">${esc(JSON.stringify(shown, null, 2))}</pre>
     <p class="small">Defaults come from the server's settings: ${esc(summary(defaults()))}.</p>`,
    req,
    { settings }
  );
  return page;
}

// Where the callback sends someone using the service (not the developer view).
export function serviceDestination({ journey, inPersonReturn, returnCodes, identityMissing }) {
  if (journey === "identity") {
    if (returnCodes) return "/identity-not-confirmed";
    return identityMissing ? "/identity-details-missing" : "/check-details";
  }
  return inPersonReturn ? "/identity-check-result" : "/account";
}

// For testers: the request this browser last sent and what came back (names, not tokens).
function testerPanel(u) {
  if (!u?.lastRequest) return "";
  const returned = Object.keys(u.userinfo ?? {}).map((k) => k.replace("https://vocab.account.gov.uk/v1/", ""));
  return `<details id="tester-panel"><summary>What was asked for and returned (for testers)</summary><div class="inner">
    <p>Last request sent to One Login (${esc(u.lastJourney === "identity" ? "sign in and prove identity" : "sign in")}):</p>
    <pre>${esc(JSON.stringify(u.lastRequest, null, 2))}</pre>
    <p>Level of authentication achieved (<code>vot</code>): <code>${esc(u.idClaims?.vot ?? "none")}</code></p>
    <p>Returned by <code>/userinfo</code>: ${returned.map((k) => `<code>${esc(k)}</code>`).join(", ") || "nothing"}</p>
    <p><a href="/settings">Change Journey settings</a></p></div></details>`;
}

const documentRows = (identity) => {
  const rows = [];
  const passport = identity?.passport?.[0];
  if (passport) rows.push(["Passport", `Number ending ${String(passport.documentNumber ?? "").slice(-4)}, expires ${passport.expiryDate ?? "unknown"}`]);
  const licence = identity?.drivingPermit?.[0];
  if (licence) rows.push(["Driving licence", `Number ending ${String(licence.personalNumber ?? "").slice(-4)}, issued by ${licence.issuedBy ?? "unknown"}`]);
  return rows.map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${esc(v)}</td></tr>`).join("");
};

// The person's applications and where each one stands. Other people's details are never shown.
async function applicationsList(userId) {
  const refs = (await getProfile(userId))?.applications ?? [];
  if (!refs.length) return "";
  const rows = await Promise.all(
    refs.map(async (ref) => {
      const app = summarise(await getApplication(ref), userId);
      const mine = STATUS[app.mine?.status] ?? "Not started";
      return `<tr><th scope="row">${esc(ref)}</th><td>${esc(mine)}</td><td>${app.confirmed} of ${app.total} confirmed</td></tr>`;
    })
  );
  return `<h2>Your applications</h2>
    <table class="summary" id="applications"><thead><tr><th>Reference</th><th>Your identity check</th><th>Everyone on it</th></tr></thead>
    <tbody>${rows.join("")}</tbody></table>`;
}


// --- Routes ---------------------------------------------------------------------------------

export function serviceRoutes({ startJourney, signOutThen }) {
  const r = express.Router();
  r.use(express.urlencoded({ extended: false, limit: "4kb" }));
  const signedIn = (req, res, next) => (req.session.user ? next() : res.redirect("/session-expired"));
  // Signed in through an invitation, but it isn't (yet) this account's: back to the account check,
  // which claims it, asks about a different email, or refuses. Never skipped by going to a later page.
  const invitationClaimed = async (req, res, next) => {
    try {
      const inv = req.session.invite;
      if (!inv) return next();
      const { userId, userinfo } = req.session.user;
      const state = await checkAccount(inv.reference, inv.inviteId, userId, userinfo?.email);
      if (state === "mine" && req.session.applicationRef === inv.reference) return next();
      res.redirect(req.method === "POST" ? 303 : 302, "/invite/continue");
    } catch (err) {
      next(err);
    }
  };
  const go = (journey, extra) => (req, res, next) => startJourney(req, res, journey, { flow: "service", ...extra }).catch(next);

  r.get("/", (req, res) => {
    res.send(
      layout(
        serviceName,
        `<h1>${esc(serviceName)}</h1>
         <p class="lead">Use this service to confirm who you are online, so you can use ${esc(serviceName)}.</p>
         <p>You can use this service to:</p>
         <ul><li>sign in securely</li><li>prove your identity once and reuse it</li><li>check the details we hold about you</li></ul>
         <p>It takes around 10 minutes if you need to prove your identity.</p>
         <a class="btn start" href="/start" id="start" role="button" draggable="false">Start now
           <svg width="17.5" height="19" viewBox="0 0 33 40" aria-hidden="true" focusable="false"><path fill="currentColor" d="M0 0h13l20 20-20 20H0l20-20z"/></svg></a>
         <h2>Before you start</h2>
         <p>You'll need to sign in with GOV.UK One Login. If you do not have a GOV.UK One Login, you can create one. You'll need an email address and a mobile phone or authenticator app.</p>
         <p>To prove your identity you'll also need one of these:</p>
         <ul><li>a UK photocard driving licence</li><li>a UK passport</li><li>another type of photo ID, if you prove your identity at a Post Office</li></ul>
         <div class="inset">This is a prototype. Only use the test identity details from the GOV.UK One Login team, never your own.</div>`,
        req
      )
    );
  });

  // Docs: "Go to your service start page. Select Start." Already signed in? Skip straight on.
  // People join an application only through an invitation link (/invite/...), never by typing a reference.
  r.get("/start", (req, res, next) => {
    if (req.session.user) return res.redirect("/account");
    go("auth")(req, res, next);
  });

  r.get("/account", signedIn, async (req, res) => {
    const u = req.session.user;
    const name = givenNameOf(u.identity);
    const settings = readSettings(req);
    // One identity can be used for any number of applications, including none.
    const check = u.identity?.checkId ? await getIdentityCheck(u.identity.checkId) : undefined;
    const usedFor = check?.usedFor ?? [];
    const body = u.identityMissing && !u.identity
      ? `<div class="notice"><h2 class="title">Important</h2><div class="body"><p>We did not receive your identity details.</p>
           <p><a href="/identity-details-missing">Find out why</a></p></div></div>`
      : settings.identity === "off" && !u.identity
      ? `<p>You do not need to prove your identity to use ${esc(serviceName)}.</p>`
      : u.identity
      ? `<div class="notice success"><h2 class="title">Identity confirmed</h2><div class="body">
           <p>You proved your identity on ${esc(new Date(u.identityAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }))}.</p>
           <p id="identity-used-for">${usedFor.length
             ? `You've used it for ${usedFor.length === 1 ? "application" : `${usedFor.length} applications`}: ${usedFor.map((r) => `<strong>${esc(r)}</strong>`).join(", ")}.`
             : "It is not linked to an application yet. If you're invited to prove your identity for an application, you can use it without proving it again."}</p>
           <p><a href="/check-details">View your details</a></p></div></div>`
      : `<div class="notice"><h2 class="title">Important</h2><div class="body">
           <p><strong>You need to prove your identity before you can continue.</strong></p>
           <p>You only need to do this once.</p>
           <a class="btn" href="/prove-your-identity" id="prove-identity">Prove your identity</a></div></div>`;
    const applications = await applicationsList(u.userId);
    res.send(
      layout(
        "Your account",
        `<span class="caption">${esc(serviceName)}</span>
         <h1>${name ? `Welcome, ${esc(name)}` : "You've signed in"}</h1>
         ${body}
         ${applications}
         <h2>Your GOV.UK One Login</h2>
         <table class="summary"><tbody>
           <tr><th scope="row">Email address</th><td id="email">${esc(u.userinfo?.email ?? "Not shared")}</td></tr>
           <tr><th scope="row">Phone number</th><td>${esc(u.userinfo?.phone_number ?? "Not shared")}</td></tr>
         </tbody></table>
         <p>To change your email address, phone number or password, go to your <a href="${esc(config.accountUrl)}">GOV.UK One Login</a>.</p>
         ${testerPanel(u)}`,
        req
      )
    );
  });

  r.get("/prove-your-identity", signedIn, invitationClaimed, (req, res) => {
    res.send(
      layout(
        "Prove your identity",
        `${req.session.applicationRef ? `<span class="caption">Application ${esc(req.session.applicationRef)}</span>` : ""}
         <h1>Prove your identity with GOV.UK One Login</h1>
         <p>You'll go to GOV.UK One Login to prove your identity, then come back here.${req.session.applicationRef ? ` We'll add the result to application <strong id="reference-shown">${esc(req.session.applicationRef)}</strong>.` : ""}</p>
         <h2>What you'll need</h2>
         <ul><li>a UK photocard driving licence or a UK passport</li>
             <li>to answer some security questions, if you do not use the GOV.UK ID Check app</li></ul>
         <h2>How you can do it</h2>
         <ul><li><strong>using the GOV.UK ID Check app</strong> on a smartphone, which scans your photo ID and your face</li>
             <li><strong>online</strong>, by entering your photo ID details and answering security questions</li>
             <li><strong>at a Post Office</strong>, if you cannot do it online. You'll get an email when the result is ready</li></ul>
         <div class="warning"><i aria-hidden="true">!</i><span>In this prototype, use the test identity details from the GOV.UK One Login team, not your own.</span></div>
         <a class="btn" href="/prove-your-identity/start" id="continue-to-one-login">Continue</a>
         <p><a href="/account">I'll do this later</a></p>`,
        req
      )
    );
  });
  r.get("/prove-your-identity/start", signedIn, invitationClaimed, async (req, res, next) => {
    try {
      // After a Post Office check, the result belongs to the application they started it for.
      // Only an invitation links a check to an application.
      let applicationRef = req.session.invite ? req.session.applicationRef : undefined;
      if (!applicationRef && req.session.user.inPersonReturn) {
        applicationRef = (await getProfile(req.session.user.userId))?.lastApplicationRef ?? undefined;
      }
      // Only someone who has claimed an invitation to the application can add their check to it.
      if (!(await hasClaimedInvitation(applicationRef, req.session.user.userId))) applicationRef = undefined;
      if (applicationRef) {
        await recordParty(applicationRef, req.session.user.userId, { status: "started" });
        await addApplicationToProfile(req.session.user.userId, applicationRef);
      } else {
        // No application: the check belongs to the person only (and so does a later Post Office result).
        await setPendingApplication(req.session.user.userId, null);
      }
      await startJourney(req, res, "identity", { flow: "service", applicationRef });
    } catch (err) {
      next(err);
    }
  });

  r.get("/check-details", signedIn, (req, res) => {
    const u = req.session.user;
    if (!u.identity) return res.redirect("/account");
    const address = addressLines(u.identity);
    res.send(
      layout(
        "Check your details",
        `<span class="caption">Identity confirmed</span>
         <h1>Check your details</h1>
         <p>GOV.UK One Login has confirmed these details. We'll use them for ${esc(serviceName)}.</p>
         <table class="summary" id="identity"><tbody>
           ${req.session.applicationRef ? `<tr><th scope="row">Application reference</th><td id="application-ref">${esc(req.session.applicationRef)}</td></tr>` : ""}
           <tr><th scope="row">Name</th><td id="full-name">${esc(nameOf(u.identity) ?? "Not provided")}</td></tr>
           <tr><th scope="row">Date of birth</th><td id="birth-date">${esc(birthDateOf(u.identity) ?? "Not provided")}</td></tr>
           <tr><th scope="row">Address</th><td>${address.length ? address.map(esc).join("<br>") : "Not provided"}</td></tr>
           ${documentRows(u.identity)}
           <tr><th scope="row">Email address</th><td>${esc(u.userinfo?.email ?? "Not shared")}</td></tr>
         </tbody></table>
         <form method="post" action="/check-details"><button class="btn" id="confirm-details" type="submit">Confirm and continue</button></form>
         <details><summary>These details are wrong</summary><div class="inner">
           <p>Your name and date of birth come from the photo ID you used. If they're wrong, or you've changed your name, you'll need to prove your identity again with GOV.UK One Login.</p>
           <p>To update your address, prove your identity again from your <a href="${esc(config.accountUrl)}">GOV.UK One Login</a>.</p></div></details>
         ${testerPanel(u)}`,
        req
      )
    );
  });
  r.post("/check-details", signedIn, (req, res) => {
    if (!req.session.user.identity) return res.redirect("/account");
    req.session.user.detailsConfirmedAt = new Date().toISOString();
    req.session.save(() => res.redirect(303, "/confirmation"));
  });

  r.get("/confirmation", signedIn, async (req, res) => {
    const u = req.session.user;
    if (!u.detailsConfirmedAt) return res.redirect("/check-details");
    const appRef = req.session.applicationRef;
    const app = appRef ? summarise(await getApplication(appRef), u.userId) : null;
    const others = app ? app.total - 1 : 0;
    res.send(
      layout(
        "You've proved your identity",
        `<div class="panel" id="confirmation"><h1>You've proved your identity</h1>${
          appRef
            ? `<p>For application<br><strong id="confirmation-ref">${esc(appRef)}</strong></p>`
            : `<p>Your reference number<br><strong>${esc(u.userId.slice(0, 8).toUpperCase())}</strong></p>`
        }</div>
         ${
           app
             ? `<h2>Who's on this application</h2>
                <p id="application-progress">${app.confirmed} of ${app.total} ${app.total === 1 ? "person has" : "people have"} confirmed their identity for ${esc(appRef)}.${
                  others > 0 ? "" : " Anyone else on this application will be sent their own invitation."
                }</p>`
             : ""
         }
         ${appRef ? "" : `<p id="no-application">Your identity is not linked to an application yet. If you're invited to prove your identity for an application, you can use it without proving it again.</p>`}
         <p>We've confirmed who you are. You will not need to do this again when you use ${esc(serviceName)}.</p>
         <p>The next time you sign in with GOV.UK One Login, we'll recognise you.</p>
         <h2>What happens next</h2>
         <p>In a real service you would carry on with your application here.</p>
         <p><a href="/account">Go to your account</a></p>`,
        req
      )
    );
  });

  r.get("/identity-not-confirmed", signedIn, (req, res) => {
    const codes = returnCodeLetters(req.session.user.returnCodes);
    res.send(
      layout(
        "We could not confirm your identity",
        `<h1>We could not confirm your identity</h1>
         <p>GOV.UK One Login was not able to confirm your identity with the details you gave.</p>
         <p>This might be because some details did not match, or you did not finish all the checks.</p>
         <h2>What you can do</h2>
         <ul><li>try again, checking your photo ID details carefully</li>
             <li>try a different way, for example with the GOV.UK ID Check app or at a Post Office</li></ul>
         <a class="btn" href="/prove-your-identity" id="try-again">Try again</a>
         <details><summary>Technical details (for testers)</summary><div class="inner">
           <p id="return-codes">Return codes: ${esc(codes.join(", ") || "none")}</p>
           <p>Ask the GOV.UK One Login team what each code means. Their meaning is not published, so do not show it to users.</p></div></details>`,
        req
      )
    );
  });

  // LandingPageUrl: where One Login sends people after an in-person (Post Office) identity check.
  // Docs: remember this is an in-person return, sign in (Cl.Cm) - their One Login session means no
  // password - then show a screen that continues to the identity request (Cl.Cm.P2).
  r.get("/return", go("auth", { inPersonReturn: true }));
  r.get("/identity-check-result", signedIn, (req, res) => {
    res.send(
      layout(
        "Get the result of your identity check",
        `<h1>Get the result of your identity check</h1>
         <p>You've been to a Post Office to prove your identity.</p>
         <p>Continue to GOV.UK One Login to get your result and bring it back to ${esc(serviceName)}. You may be asked to check your details.</p>
         <a class="btn" href="/prove-your-identity/start" id="get-result">Continue</a>`,
        req
      )
    );
  });

  r.get("/identity-details-missing", signedIn, (req, res) => {
    res.send(
      layout(
        "We did not receive your identity details",
        `<h1>We did not receive your identity details</h1>
         <p>You finished at GOV.UK One Login, but it did not send us your name and date of birth, so we cannot confirm who you are yet.</p>
         <a class="btn" href="/prove-your-identity" id="try-again">Try again</a>
         <details open><summary>What to check (for testers)</summary><div class="inner">
           <p>One Login only sends identity details that are both <strong>asked for</strong> (the <code>coreIdentityJWT</code> claim in Journey settings) and <strong>allowed</strong> for the client in the admin tool (identity proving switched on, claim enabled).</p>
           <p><a href="/settings">Change Journey settings</a></p></div></details>
         ${testerPanel(req.session.user)}`,
        req
      )
    );
  });

  // Journey settings: line the request up with the client's configuration in the admin tool.
  r.get("/settings", (req, res) => res.send(settingsPage(req, readSettings(req))));
  r.post("/settings", (req, res) => {
    const settings = normalise({ ...req.body, _form: true });
    writeSettings(res, settings);
    res.send(settingsPage(req, settings, true));
  });
  r.post("/settings/reset", (req, res) => {
    clearSettings(res);
    res.redirect(303, "/settings");
  });

  // Invitations: an operational user invites each person, and their personal link carries the
  // application reference, so they never type it. See invitations.js and operational.js.
  const fmt = (iso) => new Date(iso ?? Date.now()).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
  const invitationProblem = (req, title, text) =>
    layout(title, `<h1>${esc(title)}</h1>${text}<p>If you think this is wrong, contact the person who sent you the invitation.</p>`, req);

  // Once the invitation belongs to this account: where to go next.
  async function afterClaim(req, res, status = 302) {
    const inv = req.session.invite;
    const u = req.session.user;
    req.session.applicationRef = inv.reference;
    delete req.session.switchedFrom;
    await addApplicationToProfile(u.userId, inv.reference);
    // Already confirmed on this application? It keeps the identity check it was linked to.
    // Already proved their identity? Offer to use it rather than doing it all again.
    const next = isConfirmedOn(await getApplication(inv.reference), u.userId)
      ? "/invite/already-confirmed"
      : u.identity ? "/invite/use-identity" : "/prove-your-identity";
    req.session.save(() => res.redirect(status, next));
  }
  // Claim the invitation for this account, flagging anything a caseworker should review.
  async function claimFor(req) {
    const inv = req.session.invite;
    const u = req.session.user;
    const email = u.userinfo?.email ?? null;
    const claimed = await claim(inv.reference, inv.inviteId, u.userId, email);
    if (!claimed.ok) return false;
    const invitation = await getInvitation(inv.reference, inv.inviteId);
    if (invitation?.emailMismatch) {
      await flagInvitation(inv.reference, inv.inviteId, "different_email", `Invited at ${invitation.email}, signed in as ${email ?? "no email"}`);
    }
    if (req.session.switchedFrom) {
      await flagInvitation(inv.reference, inv.inviteId, "switched_account", `First signed in as ${req.session.switchedFrom}`);
    }
    return true;
  }
  const inviteUsed = (req, res) => {
    delete req.session.invite;
    delete req.session.applicationRef;
    req.session.save(() => res.redirect("/invite/used"));
  };

  // After signing in through an invitation: check the account against the invitation BEFORE the
  // link is claimed. A matching email carries straight on; a different one is shown to the person.
  r.get("/invite/continue", signedIn, async (req, res, next) => {
    try {
      const inv = req.session.invite;
      if (!inv) return res.redirect("/account");
      const u = req.session.user;
      const state = await checkAccount(inv.reference, inv.inviteId, u.userId, u.userinfo?.email);
      if (state === "missing") {
        delete req.session.invite;
        delete req.session.applicationRef;
        return req.session.save(() => res.redirect("/account"));
      }
      if (state === "someone_else") {
        await flagInvitation(inv.reference, inv.inviteId, "link_reused");
        return inviteUsed(req, res);
      }
      if (state === "mismatch") return res.redirect("/invite/check-account");
      if (state === "match" && !(await claimFor(req))) return inviteUsed(req, res);
      await afterClaim(req, res);
    } catch (err) {
      next(err);
    }
  });

  // The email they signed in with is different from the one they were invited at.
  r.get("/invite/check-account", signedIn, async (req, res, next) => {
    try {
      const inv = req.session.invite;
      const u = req.session.user;
      if (!inv) return res.redirect("/account");
      if ((await checkAccount(inv.reference, inv.inviteId, u.userId, u.userinfo?.email)) !== "mismatch") {
        return res.redirect("/invite/continue");
      }
      const invitation = await getInvitation(inv.reference, inv.inviteId);
      const triedAgain = Boolean(req.session.switchedFrom);
      res.send(
        layout(
          "Check the account you signed in with",
          `<span class="caption">Application ${esc(inv.reference)}</span>
           <h1>Check the account you signed in with</h1>
           <p>This invitation was sent to <strong id="invited-email">${esc(invitation.email)}</strong>.</p>
           <p>You signed in to GOV.UK One Login as <strong id="signed-in-email">${esc(u.userinfo?.email ?? "an account with no email address")}</strong>.</p>
           ${triedAgain ? `<div class="inset" id="tried-again">You've already tried signing in with another account. If you cannot sign in with ${esc(invitation.email)}, you can continue with this account.</div>` : ""}
           <h2>If you have a GOV.UK One Login for ${esc(invitation.email)}</h2>
           <p>Sign in with that account instead. We'll sign you out of GOV.UK One Login first.</p>
           <p><a class="btn" href="/invite/switch-account" id="switch-account">Sign in with a different account</a></p>
           <h2>If this is the account you want to use</h2>
           <p>For example, if you were invited at an old or work email address. We'll let the people handling the application know you used a different email address.</p>
           <form method="post" action="/invite/check-account"><button class="btn secondary" type="submit" id="continue-with-account">Continue with this account</button></form>
           <h2>If this invitation is not for you</h2>
           <p><a href="/invite/not-for-me" id="not-for-me">This invitation is not for me</a></p>`,
          req
        )
      );
    } catch (err) {
      next(err);
    }
  });
  r.post("/invite/check-account", signedIn, async (req, res, next) => {
    try {
      const inv = req.session.invite;
      const u = req.session.user;
      if (!inv) return res.redirect(303, "/account");
      const state = await checkAccount(inv.reference, inv.inviteId, u.userId, u.userinfo?.email);
      if (state === "someone_else") {
        await flagInvitation(inv.reference, inv.inviteId, "link_reused");
        delete req.session.invite;
        delete req.session.applicationRef;
        return req.session.save(() => res.redirect(303, "/invite/used"));
      }
      if (state === "missing") return res.redirect(303, "/account");
      if (state !== "mine" && !(await claimFor(req))) return res.redirect(303, "/invite/used");
      await afterClaim(req, res, 303);
    } catch (err) {
      next(err);
    }
  });
  // Links, not forms: both go on to One Login's sign-out page.
  r.get("/invite/switch-account", signedIn, (req, res, next) => {
    const inv = req.session.invite;
    if (!inv) return res.redirect("/account");
    signOutThen(req, res, next, {
      after: "/invite/sign-in",
      carry: { invite: inv, switchedFrom: req.session.user.userinfo?.email ?? "an account with no email" },
    });
  });
  r.get("/invite/sign-in", (req, res, next) => {
    if (!req.session.invite) return res.redirect("/");
    if (req.session.user) return res.redirect("/invite/continue");
    go("auth", { separate: true })(req, res, next);
  });
  r.get("/invite/not-for-me", signedIn, async (req, res, next) => {
    try {
      const inv = req.session.invite;
      if (!inv) return res.redirect("/account");
      const state = await checkAccount(inv.reference, inv.inviteId, req.session.user.userId, req.session.user.userinfo?.email);
      if (state === "mismatch" || state === "match") await markNotForThem(inv.reference, inv.inviteId, req.session.user.userinfo?.email);
      signOutThen(req, res, next, { after: "/invite/not-for-you" });
    } catch (err) {
      next(err);
    }
  });
  r.get("/invite/not-for-you", (req, res) =>
    res.send(
      layout(
        "You've been signed out",
        `<h1 id="not-for-you">You've been signed out</h1>
         <p>Thank you for telling us. We've let the people handling the application know that this invitation reached someone it was not meant for.</p>
         <p>You do not need to do anything else. If you were expecting an invitation, contact the person who asked you to prove your identity.</p>`,
        req
      )
    )
  );
  r.get("/invite/used", (req, res) =>
    res.status(403).send(
      invitationProblem(req, "This invitation has already been used", `<p id="invite-used">Someone else has already signed in with this invitation. Each invitation link can only be used by one person.</p>`)
    )
  );
  r.get("/invite/already-confirmed", signedIn, async (req, res) => {
    const ref = req.session.applicationRef;
    const mine = ref ? (await getApplication(ref))?.parties?.[req.session.user.userId] : undefined;
    if (mine?.status !== "identity_confirmed") return res.redirect("/account");
    res.send(
      layout(
        "Your identity is already confirmed for this application",
        `<span class="caption">Application ${esc(ref)}</span>
         <h1>Your identity is already confirmed for this application</h1>
         <p id="already-linked">Application ${esc(ref)} uses the identity you proved on ${esc(fmt(mine.verifiedAt))}. You do not need to do anything else.</p>
         <p><a class="btn" href="/account">Go to your account</a></p>`,
        req
      )
    );
  });
  r.get("/invite/use-identity", signedIn, invitationClaimed, (req, res) => {
    const u = req.session.user;
    const ref = req.session.applicationRef;
    if (!ref || !u.identity || !req.session.invite) return res.redirect("/account");
    res.send(
      layout(
        "Use your confirmed identity",
        `<span class="caption">Application ${esc(ref)}</span>
         <h1>You've already proved your identity</h1>
         <p>GOV.UK One Login confirmed your identity on ${esc(fmt(u.identityAt))}, as <strong>${esc(nameOf(u.identity) ?? "you")}</strong>.</p>
         <p>You can use this for application ${esc(ref)}, or prove your identity again.</p>
         <form method="post" action="/invite/use-identity"><button class="btn" type="submit" id="reuse-identity">Use my confirmed identity</button></form>
         <p><a href="/prove-your-identity" id="prove-again">Prove my identity again</a></p>`,
        req
      )
    );
  });
  r.post("/invite/use-identity", signedIn, invitationClaimed, async (req, res, next) => {
    try {
      const u = req.session.user;
      const ref = req.session.applicationRef;
      if (!ref || !u.identity || !req.session.invite) return res.redirect(303, "/account");
      // Link the application to the person's existing identity check (one check, many applications).
      let check = u.identity.checkId ? await getIdentityCheck(u.identity.checkId) : undefined;
      if (!check) {
        // Identity proven before checks were stored separately: record it once, keeping its date.
        check = await recordIdentityCheck(u.userId, { identity: u.identity, verifiedAt: u.identityAt });
        u.identity.checkId = check.checkId;
        await setIdentityCheckId(u.userId, check.checkId);
      }
      const app = await recordParty(ref, u.userId, { ...confirmedParty(check), reused: true });
      // Reusing an earlier check is a route caseworkers may want to look at (it could be old).
      if (app.parties[u.userId]?.identityCheckId === check.checkId) {
        const { inviteId } = req.session.invite;
        await flagInvitation(ref, inviteId, "reused_identity", `Proved on ${fmt(check.verifiedAt)}`);
        const invited = (await getInvitation(ref, inviteId))?.name;
        if (namesDiffer(invited, check.name)) await flagInvitation(ref, inviteId, "name_differs", `Invited as ${invited}, confirmed as ${check.name}`);
      }
      u.detailsConfirmedAt = new Date().toISOString();
      req.session.save(() => res.redirect(303, "/confirmation"));
    } catch (err) {
      next(err);
    }
  });

  // The personal link from the invitation email.
  r.get("/invite/:token", async (req, res, next) => {
    try {
      const found = await resolveLink(req.params.token);
      if (!found) {
        return res.status(404).send(
          invitationProblem(req, "This invitation link does not work", `<p id="invite-invalid">The link may have been copied wrongly, may have expired, or may have been replaced by a newer invitation.</p>`)
        );
      }
      await markOpened(found.reference, found.inviteId);
      const { invitation, reference } = found;
      res.send(
        layout(
          "You've been invited to prove your identity",
          `<span class="caption">Application ${esc(reference)}</span>
           <h1>You've been invited to prove your identity</h1>
           <p>You've been asked to prove your identity for an application. You'll do this with GOV.UK One Login.</p>
           <table class="summary"><tbody>
             <tr><th scope="row">Application reference</th><td id="invite-reference">${esc(reference)}</td></tr>
             <tr><th scope="row">Invitation for</th><td>${esc(invitation.name)}</td></tr>
             <tr><th scope="row">Your recorded role</th><td>${esc(ROLES[invitation.role] ?? invitation.role)}</td></tr>
           </tbody></table>
           <h2>Use your GOV.UK One Login if you have one</h2>
           <p>This invitation was sent to <strong id="landing-email">${esc(invitation.email)}</strong>. If you have a GOV.UK One Login for that email address, sign in with it.</p>
           <p>You may already have one if you've used other government services online. Your <a href="${esc(config.accountUrl)}">GOV.UK One Login home</a> lists the services you've used. Only create a new one if you do not have one.</p>
           <h2>What happens next</h2>
           <p>You'll sign in with GOV.UK One Login, then come back here to check the account you used. After that you'll prove your identity, usually with photo ID such as a passport or driving licence. Only you can do this: nobody else can prove your identity for you.</p>
           <p>If you've already proved your identity with us, you can use that instead.</p>
           <a class="btn start" href="/invite/${esc(req.params.token)}/continue" id="accept-invite">Continue</a>
           <p class="small">If this invitation is not for you, do not continue.</p>`,
          req
        )
      );
    } catch (err) {
      next(err);
    }
  });
  // A link, not a form: this goes on to One Login, and browsers block a form submission whose
  // redirects leave the site's allowed form targets (One Login moves between several addresses).
  r.get("/invite/:token/continue", async (req, res, next) => {
    try {
      const found = await resolveLink(req.params.token);
      if (!found) return res.redirect(`/invite/${encodeURIComponent(req.params.token)}`);
      req.session.invite = { reference: found.reference, inviteId: found.inviteId };
      // The application is only set once the invitation belongs to this account (afterClaim).
      delete req.session.applicationRef;
      if (req.session.user) return req.session.save(() => res.redirect("/invite/continue"));
      // Always sign in on its own first, so the account can be checked before any identity check.
      go("auth", { separate: true })(req, res, next);
    } catch (err) {
      next(err);
    }
  });

  r.get("/session-expired", (req, res) => res.send(sessionExpiredPage(req)));
  return r;
}
