import { randomUUID, timingSafeEqual, createHash } from "node:crypto";
import express from "express";
import session from "express-session";
import createMemoryStore from "memorystore";
import { config, paths } from "./config.js";
import { buildAuthorizeUrl, buildLogoutUrl, CLAIMS, getOidcConfig, handleCallback } from "./onelogin.js";
import { verifyCoreIdentity } from "./identity.js";

const SESSION_MS = 60 * 60 * 1000; // Docs: One Login's own session lasts 1 hour; keep ours no longer.
const MemoryStore = createMemoryStore(session);
const app = express();
app.disable("x-powered-by");
// Hosts terminate TLS in front of the app; trust that proxy so secure cookies work.
if (config.isHttps) app.set("trust proxy", 1);

// Health check for the host, before any auth.
app.get("/healthz", (_req, res) => res.type("text").send("ok"));

app.use((_req, res, next) => {
  res.set({
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  });
  if (config.isHttps) res.set("Strict-Transport-Security", "max-age=31536000");
  next();
});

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
    // Single-instance prototype: in-memory sessions that are pruned when they expire.
    // A restart signs everyone out. Use Redis or a database for anything beyond a prototype.
    store: new MemoryStore({ checkPeriod: SESSION_MS }),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax", secure: config.isHttps, maxAge: SESSION_MS },
  })
);

// Docs: do NOT use `sub` (or email) as your primary key - map it to your own ID.
// In-memory for the experiment; this would be a database table in a real service.
const usersBySub = new Map();
function linkUser(sub) {
  if (!usersBySub.has(sub)) usersBySub.set(sub, { userId: randomUUID(), firstSeen: new Date().toISOString() });
  return usersBySub.get(sub);
}

const esc = (v) =>
  String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const json = (v) => `<pre>${esc(JSON.stringify(v, null, 2))}</pre>`;

function page(title, body, req) {
  const signedIn = Boolean(req.session.user);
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
<header><strong>One Login experiment</strong>${signedIn ? '<a href="/sign-out" id="sign-out">Sign out</a>' : ""}</header>
<main><h1>${esc(title)}</h1>${body}</main></body></html>`;
}

app.get("/", (req, res) => {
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

async function startJourney(req, res, journey) {
  const pending = await buildAuthorizeUrl(journey);
  req.session.pending = { state: pending.state, nonce: pending.nonce, vtr: pending.vtr, journey };
  req.session.save(() => res.redirect(pending.url));
}

app.get("/sign-in", (req, res, next) => startJourney(req, res, "auth").catch(next));
app.get("/verify", (req, res, next) => {
  // Docs: authenticate first, then make a separate identity request.
  if (!req.session.user) return res.redirect("/sign-in");
  startJourney(req, res, "identity").catch(next);
});

app.get(paths.callback, async (req, res, next) => {
  try {
    if (req.query.error) {
      // e.g. access_denied, login_required - show it rather than crash
      return res.status(400).send(
        page("Sign in failed", `<p class="err" id="error">${esc(req.query.error)}: ${esc(req.query.error_description ?? "")}</p><p><a href="/">Start again</a></p>`, req)
      );
    }
    const pending = req.session.pending;
    if (!pending) throw new Error("No pending authorisation request in session (expired or replayed callback)");
    const currentUrl = new URL(req.originalUrl, config.baseUrl);
    const { tokens, idClaims, userinfo } = await handleCallback(currentUrl, pending);
    const linked = linkUser(idClaims.sub);

    let identity;
    let returnCodes;
    if (pending.journey === "identity") {
      // returnCode is present but EMPTY ([]) on success - only a non-empty list means "not proven".
      const codes = userinfo[CLAIMS.returnCode];
      if (Array.isArray(codes) && codes.length > 0) {
        returnCodes = codes;
      } else if (userinfo[CLAIMS.coreIdentity]) {
        const core = await verifyCoreIdentity(userinfo[CLAIMS.coreIdentity], idClaims.sub);
        identity = { vot: core.vot, vc: core.vc, address: userinfo[CLAIMS.address] };
      } else {
        throw new Error("Identity journey returned neither coreIdentityJWT nor returnCode");
      }
    }

    const user = { ...linked, idClaims, userinfo, idToken: tokens.id_token, identity, returnCodes };
    // Rotate the session ID on sign-in to prevent session fixation.
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.user = user;
      req.session.save(() => res.redirect("/"));
    });
  } catch (err) {
    next(err);
  }
});

app.get("/sign-out", async (req, res, next) => {
  try {
    const idToken = req.session.user?.idToken;
    const state = randomUUID();
    req.session.destroy(async () => {
      res.clearCookie("experiment.sid");
      if (!idToken) return res.redirect(paths.signedOut);
      // Must also end the One Login session: its cookie is persistent.
      res.redirect(await buildLogoutUrl(idToken, state));
    });
  } catch (err) {
    next(err);
  }
});

app.get(paths.signedOut, (req, res) =>
  res.send(page("Signed out", '<p id="signed-out">You have signed out of this service and GOV.UK One Login.</p><p><a href="/">Start again</a></p>', req))
);

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).send(page("Something went wrong", `<p class="err" id="error">${esc(err.message)}</p><p><a href="/">Start again</a></p>`, req));
});

await getOidcConfig(); // fail fast if discovery/keys are wrong
app.listen(config.port, "0.0.0.0", () => {
  console.log(`Relying party on ${config.baseUrl} -> issuer ${config.issuer} (client ${config.clientId})`);
});
