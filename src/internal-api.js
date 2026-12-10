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
import { REDACTABLE, checkCredential, deleteEvidence, getEvidence, logAccess, redact } from "./evidence.js";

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

// Evidence for one check: everything One Login returned, unmasked, for HMLR's systems.
// Every read is recorded on the record (by the calling AWS identity). Retention is HMLR's:
// redact parts of it, or delete it (a note that it was deleted is kept, with no personal data).
const checkIdOk = (id) => /^[0-9a-f-]{36}$/.test(String(id));
internalApi.get("/v1/identity-checks/:checkId/evidence", async (req, res, next) => {
  try {
    const record = checkIdOk(req.params.checkId) ? await getEvidence(req.params.checkId) : undefined;
    log("info", "evidence lookup", { caller: req.caller, requestId: req.requestId, found: Boolean(record) });
    if (!record) return res.status(404).json({ error: "not_found" });
    if (record.deletedAt) return res.status(410).json({ error: "deleted", deletedAt: record.deletedAt });
    await logAccess(record.checkId, "Fetched through the back-office API", req.caller);
    const credential = await checkCredential(record);
    res.set("cache-control", "no-store").json({ evidence: { ...record, credentialSignatureValid: credential.ok } });
  } catch (err) {
    next(err);
  }
});
internalApi.post("/v1/identity-checks/:checkId/evidence/redact", async (req, res, next) => {
  try {
    const fields = Array.isArray(req.body?.fields) ? req.body.fields.map(String) : [];
    if (!fields.length || fields.some((f) => !REDACTABLE[f])) {
      return res.status(400).json({ error: "invalid_request", error_description: `fields must be some of: ${Object.keys(REDACTABLE).join(", ")}` });
    }
    const record = checkIdOk(req.params.checkId) ? await redact(req.params.checkId, fields, req.caller) : undefined;
    log("info", "evidence redacted", { caller: req.caller, requestId: req.requestId, found: Boolean(record), fields });
    if (!record) return res.status(404).json({ error: "not_found" });
    res.json({ redactions: record.redactions });
  } catch (err) {
    next(err);
  }
});
internalApi.delete("/v1/identity-checks/:checkId/evidence", async (req, res, next) => {
  try {
    const deleted = checkIdOk(req.params.checkId) ? await deleteEvidence(req.params.checkId, req.caller) : false;
    log("info", "evidence deleted", { caller: req.caller, requestId: req.requestId, found: deleted });
    if (!deleted) return res.status(404).json({ error: "not_found" });
    res.status(204).end();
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
