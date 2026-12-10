# Runbook: fault finding and alerts

Examples use `dev` and the `newacct` profile. Swap in your environment and profile.

## How you find out something is wrong

| Signal | Where it shows |
|---|---|
| **Alarm emails** (SNS topic `govuk-ol-<env>-alerts`) | Sent when an alarm fires **and** when it recovers. The subject names the alarm, and the body links to it |
| **Health check** every 5 minutes | Metric `HealthCheckSucceeded`, alarm `health-check-failing` |
| **Dashboard** `govuk-ol-<env>` | Alarm states, traffic, errors, latency, sign-ins, security signals, latest errors |
| **Failed deploy** | GitHub Actions marks the run red, rolls back the app and emails whoever triggered it (GitHub notification settings) |
| **A user reports an error** | The error page shows a *Reference*. That is the request ID; search for it (see below) |

## Triage in five steps

1. **Open the dashboard.** Get it from the deploy summary or:
   ```bash
   terraform -chdir=infra/service output -raw dashboard_url
   ```
   Which alarms are red? Did errors start at a deploy time?
2. **Check recent deploys:** [Actions runs](https://github.com/digipete/govuk-one-login-experiment/actions/workflows/deploy.yml). If the problem started with one, [roll back](#rollback) first and investigate after.
3. **Read the errors.** In CloudWatch, go to *Logs Insights → Saved queries → `govuk-ol-dev/1-errors`*. From a terminal:
   ```bash
   aws logs tail /aws/lambda/govuk-ol-dev-app --since 30m --filter-pattern '"level":"error"' --profile newacct
   ```
4. **Follow one request end to end.** Use saved query `2-trace-one-request` and paste the request ID. It covers both the app log and the API Gateway access log (status, latency, IAM caller). For slow calls to One Login, open X-Ray *Traces* and filter on the function.
5. **Check the dependency.** Is One Login itself having trouble? See the [status page](https://status.account.gov.uk/). For dev, see [simulator-errors](#simulator-errors).

## Saved queries (Logs Insights → Saved queries)

| Query | Use it for |
|---|---|
| `1-errors` | Every error with its request ID, path and message |
| `2-trace-one-request` | Everything about one request ID (app + API Gateway) |
| `3-security-rejections` | Tokens we refused, bad handoff codes, errors One Login returned |
| `4-slow-requests` | Requests over 2 s |
| `5-sign-ins-per-hour` | Usage by journey (`auth` / `identity`) |
| `6-internal-api-callers` | Which IAM principals call `/internal/*`, and with what status |
| `7-health-check-failures` | Which probe failed and why |

## Alarms

Each alarm's description links to its section here.

### health-check-failing
**Meaning:** the 5-minute probe failed twice running. It hits `/healthz`, then `/sign-in`, which must redirect to One Login's `/authorize` (this proves discovery, secrets and DynamoDB all work), then the issuer's discovery document. If the probe produces no data at all, that counts as failing too.
**Do:** run saved query `7-health-check-failures` to see which probe failed.
- `healthz` failing means the app is not starting. Go to [app-lambda-errors](#app-lambda-errors).
- `sign-in` failing on its own: the error text says why. Usual causes are DynamoDB permissions, a missing secret, or a discovery failure.
- `issuer-discovery` failing points at One Login or the simulator.

### app-5xx
**Meaning:** API Gateway returned 3 or more 5xx responses in 5 minutes. These are either the app's own error page (500) or API Gateway failing to reach Lambda (502/503/504).
**Do:** saved query `1-errors`. In the API access log, `integrationError` shows Lambda-level failures. A sudden start right after a deploy means [roll back](#rollback).

### app-lambda-errors
**Meaning:** the function itself failed. It crashed at start-up, timed out (29 s), or the Web Adapter's readiness check (`/healthz`) never passed.
**Do:**
```bash
aws logs tail /aws/lambda/govuk-ol-dev-app --since 1h --profile newacct
```
Look for `INIT_REPORT`, `Task timed out` or stack traces. Start-up failures usually come from config: a missing environment variable, a secret the app can't read, or an `INTERNAL_AUTH`/`ALLOW_INSECURE_HTTP` value refused on Lambda.

### app-throttled
**Meaning:** Lambda refused requests because the concurrency limit was reached.
**Do:** check `ConcurrentExecutions` on the dashboard. New accounts have a limit of 10. Request 1000 from [Service Quotas](https://eu-west-2.console.aws.amazon.com/servicequotas/home/services/lambda/quotas/L-B99A9384); it's free. If traffic looks abusive, lower the API stage throttling in [app.tf](../infra/service/app.tf).

### app-slow
**Meaning:** p95 Lambda duration over 5 s for 15 minutes.
**Do:** run saved query `4-slow-requests` and open X-Ray traces. Common causes: slow One Login responses, and cold starts after a quiet period (the first request runs discovery and loads secrets).

### tokens-rejected
**Security signal.** Three or more One Login responses failed validation in 15 minutes: signature, `iss`/`aud`, nonce, expiry, `vot`, or the core identity JWT. That's normal during a [key rotation](https://docs.sign-in.service.gov.uk/) by One Login, or if our client config is wrong. It's suspicious if it comes with unusual traffic.
**Do:** saved query `3-security-rejections`. The `reason` field shows which check failed.
- Errors all about the signature or `kid` usually mean One Login rotated keys. The app re-fetches keys automatically, so this should clear by itself.
- `aud` or `iss` errors point at config: check the client ID and issuer in the env tfvars.
- Otherwise, treat it as a possible attack. Keep the logs and follow your security incident process.

### handoff-rejected
**Security signal.** The front end presented 10 or more invalid, used or expired handoff codes in 15 minutes.
**Do:** saved query `3-security-rejections`; the `caller` field is the IAM principal. A front-end bug looks like the same caller retrying, or redeeming after 60 s, or redeeming twice. Probing looks like many distinct codes. To shut a caller out, remove it from `frontend_trusted_principals` and redeploy.

### simulator-errors
**dev only.** The simulator Lambda is failing.
**Do:**
```bash
aws logs tail /aws/lambda/govuk-ol-dev-simulator --since 1h --profile newacct
```
The simulator keeps auth codes **in memory**. If its single copy is replaced between `/authorize` and `/token` (rare), that one sign-in fails with `invalid_grant`. The user just retries. If `deploy.sh` warned that the account limit stops it pinning the simulator to one copy, this happens more often: raise the Lambda concurrency quota.

## Rollback

| Situation | Action |
|---|---|
| The deploy's own tests failed | Already done automatically: the `live` alias points at the previous version |
| A problem found later | Point the alias back by hand (seconds, no rebuild). See below |
| The infrastructure change was the problem | `git revert` the commit and merge. The pipeline re-applies the previous Terraform |

To point the alias back by hand:

```bash
aws lambda list-versions-by-function --function-name govuk-ol-dev-app --query 'Versions[-3:].[Version,LastModified]' --profile newacct
aws lambda update-alias --function-name govuk-ol-dev-app --name live --function-version <N> --profile newacct
```

The next normal deploy moves the alias forward again.

## Routine operations

| Task | How | Impact |
|---|---|---|
| Rotate the RP signing key | `terraform -chdir=infra/service apply -replace=tls_private_key.rp …`, run via `deploy.sh` with `PLAN_ONLY` unset | dev: none, the simulator gets the new public key in the same apply. integration: sign-in fails until the new `rp_public_key_pem` is registered in the admin tool, so register it first if One Login allows two keys, or plan a short outage. A JWKS endpoint (SETUP-GUIDE Phase 3) removes this |
| Rotate the session secret | `-replace=random_password.session` | Everyone is signed out |
| Find what One Login returned for someone | Operational screens → the reference → the person's name. Or `GET /internal/v1/identity-checks/{checkId}/evidence` (SigV4). Both are recorded on the evidence record | — |
| Remove someone's identity evidence (retention, or a request from the person) | `POST /internal/v1/identity-checks/{checkId}/evidence/redact` with `{"fields":["documents","addresses","credential"]}`, or `DELETE …/evidence` | The caseworker page shows what was removed, when and by whom (or that the record was deleted). The identity check itself (outcome, name, date of birth) stays, so applications still show as confirmed |
| Clear all sessions | Delete `sess#…` items in DynamoDB, or rotate the session secret | Everyone is signed out |
| Change who gets alerts | Update the `ALERT_EMAILS` GitHub variable and redeploy | New addresses must confirm |
| Reproduce locally | `npm run simulator` + `npm run dev:sim`. Add `--env-file=.env.dynamo-local` to use DynamoDB Local | — |
