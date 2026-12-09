// Service-to-service API for the separate front-end server. Contract: docs/openapi.yaml
//
// On AWS, API Gateway only routes /internal/* after verifying an AWS SigV4 signature
// (IAM auth). We check again here that the request really came through that route.
import express from "express";
import { config } from "./config.js";
import { log, metric, requestContext } from "./log.js";
import { getProfile, redeemHandoffCode } from "./users.js";
import { forCaseworker, getApplication, normaliseReference } from "./applications.js";
import { forCaseworker as checkForCaseworker, getIdentityCheck } from "./identities.js";
import { invitationRows } from "./invitations.js";

function requireIamCaller(req, res, next) {
  if (config.internalAuth === "none") {
    req.caller = "local-dev";
    return next();
  }
  const iam = requestContext(req)?.authorizer?.iam;
  if (!iam?.userArn) {
    log("warn", "internal API call without IAM context", { requestId: req.requestId, path: req.path });
    return res.status(403).json({ error: "forbidden" });
  }
  req.caller = iam.userArn;
  next();
}

export const internalApi = express.Router();
internalApi.use(requireIamCaller, express.json({ limit: "4kb" }));

internalApi.post("/v1/handoff/redeem", async (req, res, next) => {
  try {
    const user = await redeemHandoffCode(req.body?.code);
    if (!user) {
      metric("HandoffRejected", 1, { caller: req.caller, requestId: req.requestId });
      return res.status(400).json({ error: "invalid_grant", error_description: "Unknown, used or expired code" });
    }
    metric("HandoffRedeemed", 1, { caller: req.caller, requestId: req.requestId, userId: user.userId });
    res.set("cache-control", "no-store").json({ user });
  } catch (err) {
    next(err);
  }
});

internalApi.get("/v1/users/:userId", async (req, res, next) => {
  try {
    const user = await getProfile(req.params.userId);
    log("info", "user lookup", { caller: req.caller, requestId: req.requestId, found: Boolean(user) });
    if (!user) return res.status(404).json({ error: "not_found" });
    res.set("cache-control", "no-store").json({ user });
  } catch (err) {
    next(err);
  }
});

// Everyone's identity checks for one application (for a back office or caseworker).
internalApi.get("/v1/applications/:reference", async (req, res, next) => {
  try {
    const ref = normaliseReference(req.params.reference);
    const app = ref ? await getApplication(ref) : undefined;
    log("info", "application lookup", { caller: req.caller, requestId: req.requestId, found: Boolean(app) });
    if (!app) return res.status(404).json({ error: "not_found" });
    res.set("cache-control", "no-store").json({
      application: { ...forCaseworker(app), description: app.description ?? null, invitations: invitationRows(app) },
    });
  } catch (err) {
    next(err);
  }
});

// One identity check and every application that relies on it (possibly none).
internalApi.get("/v1/identity-checks/:checkId", async (req, res, next) => {
  try {
    const id = String(req.params.checkId);
    const check = /^[0-9a-f-]{36}$/.test(id) ? await getIdentityCheck(id) : undefined;
    log("info", "identity check lookup", { caller: req.caller, requestId: req.requestId, found: Boolean(check) });
    if (!check) return res.status(404).json({ error: "not_found" });
    res.set("cache-control", "no-store").json({ identityCheck: checkForCaseworker(check) });
  } catch (err) {
    next(err);
  }
});

// JSON errors for the API (never HTML).
// eslint-disable-next-line no-unused-vars
internalApi.use((err, req, res, _next) => {
  log("error", "internal API error", { requestId: req.requestId, error: err.message, stack: err.stack });
  res.status(err.status === 400 ? 400 : 500).json({ error: err.status === 400 ? "invalid_request" : "server_error" });
});
