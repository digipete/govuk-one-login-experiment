import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import express from "express";
import session from "express-session";
import createMemoryStore from "memorystore";
import { config, onLambda, paths } from "./config.js";
import { buildAuthorizeUrl, buildLogoutUrl, CLAIMS, defaultRequest, getOidcConfig, handleCallback } from "./onelogin.js";
import { authorizeRequest, claimUri, readSettings } from "./settings.js";
import { verifyCoreIdentity } from "./identity.js";
import { kv, KvSessionStore } from "./store.js";
import { log, metric, requestLogger, safePath } from "./log.js";
import { addApplicationToProfile, issueHandoffCode, linkUser, saveProfile } from "./users.js";
import { confirmedParty, getApplication, recordParty } from "./applications.js";
import { recordIdentityCheck } from "./identities.js";
import { recordEvidence } from "./evidence.js";
import { checkAccount, flagInvitation, getInvitation, hasClaimedInvitation, namesDiffer } from "./invitations.js";
import { operationalRoutes } from "./operational.js";
import { internalApi } from "./internal-api.js";
import { errorPage, problemPage, serviceDestination, serviceRoutes, sessionExpiredPage, signedOutPage } from "./service.js";

const SESSION_MS = 60 * 60 * 1000; // Docs: One Login's own session lasts 1 hour; keep ours no longer.
const MemoryStore = createMemoryStore(session);
const app = express();
app.disable("x-powered-by");
// Hosts (Render, API Gateway) terminate TLS in front of the app; trust that one proxy so secure cookies work.
if (config.isHttps) app.set("trust proxy", 1);
app.use(requestLogger);

// Health check for the host, readiness probe and scheduled monitor. Before any auth, no session.
app.get("/healthz", (_req, res) => res.set("cache-control", "no-store").json({ status: "ok", env: config.envName }));

app.use((_req, res, next) => {
  res.set({
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Cache-Control": "no-store",
    // form-action also covers redirects after a form is sent. No form may lead to One Login: its
    // authorize endpoint redirects on to other addresses, which this list can't name. Use links.
    "Content-Security-Policy": `default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self' ${new URL(config.issuer).origin}`,
  });
  if (config.isHttps) res.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});

// Server-to-server API for the front end (IAM-authorised on AWS). It sits before the prototype
// password because SigV4 already uses the Authorization header. No browser session involved.
app.use("/internal", internalApi);

// Password on the whole prototype (HTTP basic auth), so a hosted demo isn't open to the internet.
const digest = (s) => createHash("sha256").update(String(s)).digest();
if (config.basicAuth) {
  app.use((req, res, next) => {
    const [scheme, encoded] = (req.headers.authorization ?? "").split(" ");
    const [user, ...rest] = Buffer.from(encoded ?? "", "base64").toString().split(":");
    const ok =
      scheme === "Basic" &&
      timingSafeEqual(digest(user), digest(config.basicAuth.user)) &&
      timingSafeEqual(digest(rest.join(":")), digest(config.basicAuth.pass));
    if (ok) return next();
    res.set("WWW-Authenticate", 'Basic realm="Assent prototype", charset="UTF-8"').status(401).send("Password required");
  });
}

app.use(
  session({
    name: "experiment.sid",
    secret: config.sessionSecret,
    // DynamoDB on AWS (sessions survive cold starts and are shared between Lambda instances).
    // Otherwise a single-instance in-memory store, pruned as sessions expire; a restart signs everyone out.
    store: process.env.TABLE_NAME ? new KvSessionStore(kv, SESSION_MS / 1000) : new MemoryStore({ checkPeriod: SESSION_MS }),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax", secure: config.isHttps, maxAge: SESSION_MS },
  })
);

const esc = (v) =>
  String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const json = (v) => `<pre>${esc(JSON.stringify(v, null, 2))}</pre>`;

function page(title, body, req) {
  const signedIn = Boolean(req.session?.user);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>
 body{font-family:Arial,sans-serif;margin:0;color:#0b0c0c;background:#fff}
 header{background:#0b0c0c;color:#fff;padding:12px 16px;display:flex;justify-content:space-between;align-items:center}
 header a{color:#fff} main{max-width:960px;margin:0 auto;padding:16px}
 .btn{display:inline-block;background:#00703c;color:#fff;padding:8px 12px;text-decoration:none;margin:4px 8px 4px 0;border:0;font-size:1rem}
 .btn.secondary{background:#f3f2f1;color:#0b0c0c;box-shadow:0 2px 0 #929191}
 pre{background:#f3f2f1;padding:12px;overflow-x:auto;font-size:.85rem}
 .err{border-left:5px solid #d4351c;padding:8px 12px} .ok{border-left:5px solid #00703c;padding:8px 12px}
</style></head><body>
<header><strong>One Login experiment: developer view</strong><span><a href="/">User view</a>${signedIn ? ' &middot; <a href="/sign-out" id="sign-out">Sign out</a>' : ""}</span></header>
<main><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

class BadRequest extends Error {
  status = 400;
}

// Front-end redirects: only exact, pre-registered URLs (origin + path) are accepted,
// so we can never be used as an open redirect.
function checkReturnTo(raw) {
  if (raw === undefined) return undefined;
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw new BadRequest("return_to is not a valid URL");
  }
  const normalised = url.origin + url.pathname;
  if (url.search || url.hash || !config.frontendReturnUrls.includes(normalised)) {
    throw new BadRequest("return_to is not a registered front-end URL");
  }
  return normalised;
}
function checkClientState(raw) {
  if (raw === undefined) return undefined;
  const s = String(raw);
  if (s.length > 512 || !/^[\x21-\x7e]*$/.test(s)) throw new BadRequest("state must be up to 512 printable ASCII characters");
  return s;
}
function withParams(base, params) {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  return url.href;
}

// Developer view: raw claims, for the team. The user-facing service is in service.js.
app.get("/developer", (req, res) => {
  const u = req.session.user;
  const body = u
    ? `<p class="ok">Signed in. Our internal user ID: <code id="user-id">${esc(u.userId)}</code></p>
       <p><a class="btn" id="verify" href="/verify">Prove identity (Cl.Cm.P2)</a></p>
       <h2>ID token claims</h2>${json(u.idClaims)}
       <h2>/userinfo</h2>${json(u.userinfo)}
       ${u.identity ? `<h2>Verified core identity</h2><div id="identity">${json(u.identity)}</div>` : ""}
       ${u.returnCodes ? `<p class="err" id="return-codes">Identity not proven. Return codes: ${esc(JSON.stringify(u.returnCodes))}</p>` : ""}`
    : `<p>Issuer: <code>${esc(config.issuer)}</code><br>Client ID: <code>${esc(config.clientId)}</code></p>
       <p><a class="btn" id="sign-in" href="/sign-in">Sign in with GOV.UK One Login (Cl.Cm)</a></p>`;
  res.send(page(u ? "You are signed in" : "Start", body, req));
});

// flow: "developer" (this page), "service" (the user-facing pages) or a separate front end (return_to).
// separate: sign in only, even if Journey settings ask for identity in the same request. Invitations
// use it, so the account can be checked against the invitation before any identity check.
async function startJourney(req, res, journey, { flow = "developer", inPersonReturn = false, applicationRef, separate = false } = {}) {
  const returnTo = checkReturnTo(req.query.return_to);
  const clientState = checkClientState(req.query.state);
  // The user-facing service asks for what Journey settings say; the rest use the fixed request.
  const settings = readSettings(req);
  if (separate && settings.identity === "single") settings.identity = "separate";
  const request = flow === "service" && !returnTo ? authorizeRequest(settings, journey) : defaultRequest(journey);
  const pending = await buildAuthorizeUrl(request);
  req.session.pending = {
    state: pending.state, nonce: pending.nonce, vtr: pending.vtr, journey: pending.journey, codeVerifier: pending.codeVerifier,
    idTokenAlg: pending.idTokenAlg, params: pending.params, returnTo, clientState, flow, inPersonReturn,
    // The application this identity check is for (user-facing service only).
    applicationRef: flow === "service" ? (applicationRef ?? req.session.applicationRef) : undefined,
    // The invitation this sign-in came from, if any (user-facing service only).
    invite: flow === "service" ? req.session.invite : undefined,
    // The email of an account they signed out of to switch accounts (flagged for caseworkers).
    switchedFrom: flow === "service" && req.session.invite ? req.session.switchedFrom : undefined,
  };
  // What we asked One Login for (no personal data), so its answer can be matched in the logs.
  log("info", "authorize request", {
    requestId: req.requestId, flow, journey: pending.journey, scope: request.scope, vtr: request.vtr,
    claims: request.claims ? Object.keys(request.claims.userinfo ?? {}).map((c) => c.split("/").pop()) : [],
    pkce: Boolean(request.pkce), uiLocales: request.uiLocales ?? null,
  });
  req.session.save((err) => (err ? res.status(500).end() : res.redirect(pending.url)));
}

app.get("/sign-in", (req, res, next) => startJourney(req, res, "auth").catch(next));
app.get("/verify", (req, res, next) => {
  // Docs: authenticate first, then make a separate identity request.
  if (!req.session.user) {
    const qs = new URLSearchParams(req.query).toString();
    return res.redirect(`/sign-in${qs ? `?${qs}` : ""}`);
  }
  startJourney(req, res, "identity").catch(next);
});

app.get(paths.callback, async (req, res, next) => {
  const pending = req.session.pending;
  try {
    if (req.query.error) {
      // e.g. access_denied, login_required - show it (or pass it to the front end) rather than crash
      metric("OneLoginError", 1, { requestId: req.requestId, error: String(req.query.error) });
      log("warn", "One Login returned an error", {
        requestId: req.requestId,
        error: String(req.query.error),
        description: String(req.query.error_description ?? "").slice(0, 300),
        requested: pending?.params ? { scope: pending.params.scope, vtr: pending.params.vtr, claims: pending.params.claims } : "no sign-in in progress",
      });
      if (pending?.returnTo) {
        return res.redirect(withParams(pending.returnTo, { error: String(req.query.error), state: pending.clientState }));
      }
      if (pending?.flow === "service" && pending.journey === "identity" && pending.applicationRef && req.session.user) {
        await recordParty(pending.applicationRef, req.session.user.userId, { status: "not_finished" });
      }
      if (pending?.flow === "service") {
        return res.status(400).send(problemPage(req, String(req.query.error), req.query.error_description, pending.params));
      }
      return res.status(400).send(
        page("Sign in failed", `<p class="err" id="error">${esc(req.query.error)}: ${esc(req.query.error_description ?? "")}</p><p><a href="/">Start again</a></p>`, req)
      );
    }
    // No sign-in in progress: the session expired, or the user went back and replayed the callback.
    if (!pending) return res.status(400).send(sessionExpiredPage(req));
    const currentUrl = new URL(req.originalUrl, config.baseUrl);
    const { tokens, idClaims, userinfo } = await handleCallback(currentUrl, pending);
    const linked = await linkUser(idClaims.sub);

    let identity;
    let core;
    let returnCodes;
    let identityMissing = false;
    if (pending.journey === "identity") {
      // returnCode is present but EMPTY ([]) on success - only a non-empty list means "not proven".
      const codes = userinfo[CLAIMS.returnCode];
      if (Array.isArray(codes) && codes.length > 0) {
        returnCodes = codes;
        metric("IdentityNotProven", 1, { requestId: req.requestId });
      } else if (userinfo[CLAIMS.coreIdentity]) {
        core = await verifyCoreIdentity(userinfo[CLAIMS.coreIdentity], idClaims.sub);
        identity = {
          vot: core.vot,
          vc: core.vc,
          address: userinfo[CLAIMS.address],
          passport: userinfo[claimUri("passport")],
          drivingPermit: userinfo[claimUri("drivingPermit")],
        };
        metric("IdentityProven", 1, { requestId: req.requestId });
      } else if (pending.flow === "service") {
        // e.g. coreIdentityJWT not requested, or not allowed for the client: show the tester.
        identityMissing = true;
      } else {
        throw new Error("Identity journey returned neither coreIdentityJWT nor returnCode");
      }
    }
    metric("SignInCompleted", 1, { requestId: req.requestId, journey: pending.journey });
    // Every identity journey is recorded as a check that belongs to the person. It may be for an
    // application, or for none yet; the same confirmed check can be linked to other applications later.
    const identityCheck =
      pending.journey === "identity" ? await recordIdentityCheck(linked.userId, { identity, returnCodes }) : undefined;
    // Keep what One Login returned for a confirmed check, for caseworkers and HMLR retention.
    if (identity && identityCheck) {
      await recordEvidence({
        checkId: identityCheck.checkId, userId: linked.userId, sub: idClaims.sub,
        coreIdentityJWT: userinfo[CLAIMS.coreIdentity], core, userinfo, inPersonReturn: pending.inPersonReturn,
        claimNames: { address: CLAIMS.address, passport: claimUri("passport"), drivingPermit: claimUri("drivingPermit") },
      });
    }
    const profile = await saveProfile(linked.userId, {
      idClaims, userinfo, identity, identityCheck: identity ? identityCheck : undefined,
    });

    // Signed in through an invitation. The link is NOT claimed here: /invite/continue checks the
    // account's email against the invitation first. If another account already claimed it,
    // nothing is linked, the person is told, and the attempt is flagged for caseworkers.
    const inviteState = pending.invite
      ? await checkAccount(pending.invite.reference, pending.invite.inviteId, linked.userId, userinfo.email)
      : undefined;
    const inviteOk = Boolean(pending.invite) && !["someone_else", "missing"].includes(inviteState);
    if (inviteState === "someone_else") {
      log("warn", "invitation already used by another account", { requestId: req.requestId });
      await flagInvitation(pending.invite.reference, pending.invite.inviteId, "link_reused");
    }

    // Link the check to the application it was for, if there is one, and only if this account has
    // claimed an invitation to it (also true for someone returning from a Post Office).
    const invitedTo = pending.invite && inviteState !== "mine" ? undefined : pending.applicationRef;
    const applicationRef = (await hasClaimedInvitation(invitedTo, linked.userId)) ? invitedTo : undefined;
    const before = applicationRef ? (await getApplication(applicationRef))?.parties?.[linked.userId]?.status : undefined;
    if (applicationRef && pending.journey === "identity") {
      const party = identity
        ? confirmedParty(identityCheck)
        : returnCodes
          ? { status: "identity_not_confirmed", returnCodes }
          : { status: "details_missing" };
      const app = await recordParty(applicationRef, linked.userId, party);
      await addApplicationToProfile(linked.userId, applicationRef);
      const kept = identityCheck && app.parties[linked.userId].identityCheckId !== identityCheck.checkId;
      // Routes that weren't straightforward are flagged for caseworkers.
      if (pending.invite && identity && !kept) {
        const { reference, inviteId } = pending.invite;
        if (before === "identity_not_confirmed") await flagInvitation(reference, inviteId, "identity_retry");
        const invited = (await getInvitation(reference, inviteId))?.name;
        if (namesDiffer(invited, identityCheck.name)) {
          await flagInvitation(reference, inviteId, "name_differs", `Invited as ${invited}, confirmed as ${identityCheck.name}`);
        }
      }
      log("info", "application identity outcome", {
        requestId: req.requestId, applicationRef, status: party.status,
        // Already confirmed on this application: it stays on its original check.
        ...(kept ? { keptEarlierCheck: true } : {}),
      });
    } else if (identityCheck) {
      log("info", "identity check not linked to an application", { requestId: req.requestId, outcome: identityCheck.outcome });
    }

    const user = {
      ...linked, idClaims, userinfo, idToken: tokens.id_token, returnCodes, identityMissing,
      lastRequest: pending.params, lastJourney: pending.journey,
      // The profile keeps an identity proven earlier, so a returning user is recognised.
      // The stored version carries the identity check's id and date.
      identity: profile.identity ?? identity ?? undefined,
      identityAt: profile.identity?.verifiedAt,
    };
    const destination = pending.returnTo
      ? withParams(pending.returnTo, {
          code: await issueHandoffCode(linked.userId),
          state: pending.clientState,
          ...(returnCodes ? { identity_error: "not_proven" } : {}),
        })
      : pending.invite && !inviteOk
        ? "/invite/used"
        : pending.invite && pending.journey !== "identity"
        ? "/invite/continue"
        : pending.flow === "service"
        ? serviceDestination({ journey: pending.journey, inPersonReturn: pending.inPersonReturn, returnCodes, identityMissing })
        : "/developer";
    // Rotate the session ID on sign-in to prevent session fixation.
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.user = user;
      if (applicationRef) req.session.applicationRef = applicationRef;
      if (inviteOk) req.session.invite = pending.invite;
      if (inviteOk && pending.switchedFrom) req.session.switchedFrom = pending.switchedFrom;
      if (pending.inPersonReturn) req.session.user.inPersonReturn = true;
      req.session.save((saveErr) => (saveErr ? next(saveErr) : res.redirect(destination)));
    });
  } catch (err) {
    // Any failure here is a token/response we refused to trust: count it, it is a security signal.
    metric("CallbackRejected", 1, { requestId: req.requestId, reason: err.message });
    if (pending?.returnTo) {
      log("error", "callback rejected", { requestId: req.requestId, error: err.message });
      return res.redirect(withParams(pending.returnTo, { error: "server_error", state: pending.clientState }));
    }
    next(err);
  }
});

app.get("/sign-out", async (req, res, next) => {
  try {
    const returnTo = checkReturnTo(req.query.return_to);
    const idToken = req.session.user?.idToken;
    const state = randomUUID();
    if (returnTo) await kv.put(`logout#${state}`, { returnTo }, 600);
    req.session.destroy(async (err) => {
      try {
        if (err) throw err;
        res.clearCookie("experiment.sid");
        if (!idToken) return res.redirect(returnTo ?? paths.signedOut);
        // Must also end the One Login session: its cookie is persistent.
        res.redirect(await buildLogoutUrl(idToken, state));
      } catch (e) {
        next(e);
      }
    });
  } catch (err) {
    next(err);
  }
});

// Sign out of this service AND One Login, then carry on at one of our own invitation pages, with a
// few session values carried over (for example the invitation, to sign in with another account).
async function signOutThen(req, res, next, { after, carry = {} }) {
  try {
    const idToken = req.session.user?.idToken;
    const state = randomUUID();
    await kv.put(`logout#${state}`, { after, carry }, 600);
    req.session.destroy(async (err) => {
      try {
        if (err) throw err;
        res.clearCookie("experiment.sid");
        res.redirect(idToken ? await buildLogoutUrl(idToken, state) : `${paths.signedOut}?state=${state}`);
      } catch (e) {
        next(e);
      }
    });
  } catch (err) {
    next(err);
  }
}

app.get(paths.signedOut, async (req, res, next) => {
  try {
    const pendingLogout = typeof req.query.state === "string" ? await kv.take(`logout#${req.query.state}`) : undefined;
    if (pendingLogout?.returnTo) return res.redirect(pendingLogout.returnTo);
    if (typeof pendingLogout?.after === "string" && pendingLogout.after.startsWith("/invite/")) {
      Object.assign(req.session, pendingLogout.carry ?? {});
      return req.session.save((err) => (err ? next(err) : res.redirect(pendingLogout.after)));
    }
    res.send(signedOutPage(req));
  } catch (err) {
    next(err);
  }
});

// The user-facing service: start page, account, prove identity, check details, problems.
app.use(operationalRoutes());
app.use(serviceRoutes({ startJourney, signOutThen }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  const status = err.status === 400 ? 400 : 500;
  log("error", "request failed", { requestId: req.requestId, path: safePath(req.path), status, error: err.message, stack: err.stack });
  res.status(status).send(errorPage(req, err.message, req.requestId));
});

try {
  await getOidcConfig(); // fail fast if discovery/keys are wrong
} catch (err) {
  // Locally: crash so you notice. On Lambda: stay up (health check still answers) and retry
  // discovery on the next sign-in, so a One Login blip does not take the service down.
  if (!onLambda) throw err;
  log("error", "OIDC discovery failed at startup; will retry on demand", { error: err.message });
}
app.listen(config.port, "0.0.0.0", () => {
  log("info", "started", { baseUrl: config.baseUrl, issuer: config.issuer, clientId: config.clientId, store: kv.kind });
});
