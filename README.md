# GOV.UK One Login experiment

A minimal, readable relying party (Node 22, Express, `openid-client` v6, `jose`) that integrates with GOV.UK One Login. It covers sign-in (`Cl.Cm`), identity proving (`Cl.Cm.P2`) with core identity JWT validation, and logout. It runs locally against the official One Login simulator and switches to the integration environment by changing one env file.

**New to this? Start here:** [How it works, in plain English](docs/HOW-IT-WORKS.md) (also as a [team page](https://claude.ai/artifact/Tw9XE8JNxpGS7iotRHZBig), visible once it is shared with you) explains what each part does (the pages people see, the part in AWS, and what GOV.UK One Login does for us), with no technical detail.

**Read the guide first:** the [team page](https://claude.ai/artifact/Bp7sX7cp2DqQZqChCaps7w) (private until shared with you; ask the owner for access) or the same content in [docs/SETUP-GUIDE.md](docs/SETUP-GUIDE.md). It has the step-by-step guide, the decisions you need to make, and who we depend on.

**Try it as a user:** the app's home page is a user-facing service (start page → sign in → prove identity → check details → confirmation, plus the error pages). [docs/USER-JOURNEY.md](docs/USER-JOURNEY.md) explains how to test it with One Login's test identities. **Journey settings** (`/settings`) changes what the app asks One Login for (scopes, auth level, identity, claims, language, PKCE, token algorithm), so you can try assent's admin-tool configuration out. The developer view with raw claims is at `/developer`.

**Staff side:** the **operational screens** (`/operational`) let staff add an application reference, invite each person on it by email (each gets a personal link that already knows the reference), find a reference and see who has confirmed their identity. Click a person to see **what GOV.UK One Login returned** for them, masked until a caseworker asks for full details. Every confirmed check keeps an **evidence record**, including the signed credential, which HMLR's systems can fetch, redact or delete through the back-office API. See [docs/USER-JOURNEY.md](docs/USER-JOURNEY.md#applications-and-invitations).

**Pay a fee (GOV.UK Pay):** signed-in people can pay an example fee with [GOV.UK Pay](https://www.payments.service.gov.uk/) at `/payments`, prefilled from One Login (verified name, email, their applications, Welsh). It is kept separate from the identity journey: its own pages, staff screen (`/operational/payments`) and API endpoint, and no changes to the identity pages. Locally it runs against a stand-in for Pay (`npm run pay-stub`); see [docs/GOVUK-PAY.md](docs/GOVUK-PAY.md) to use a real Pay test account.

**See the user's journey:** the [plain-English walkthrough](https://digipete.github.io/govuk-one-login-experiment/) of signing in and proving your identity, screen by screen. It's published from [`docs/index.html`](docs/index.html) with GitHub Pages.

## Quick start (simulator)

```bash
npm install
npm run keys          # RSA 2048 key pair in ./keys (git-ignored)
npm run simulator     # terminal 1 - :3000 (Docker if available, else builds from source)
npm run pay-stub      # terminal 2 - :3001, stand-in for GOV.UK Pay (optional: /pay needs it)
npm run dev:sim       # terminal 3 - :8080
open http://localhost:8080
```

Tests (both servers running):

```bash
npm run test:e2e        # developer view: sign in -> prove identity -> sign out, in headless Chromium
npm run test:journey    # user-facing pages and operational screens: invitations, happy path, return code,
                        # cancel, timeout, in-person return, shared identity checks, caseworker evidence
npm run test:security   # injects 13 bad-token scenarios via the simulator; all must be rejected
npm run test:handoff    # front-end contract: return_to, single-use code, internal API
npm run test:payments   # pay a fee: prefill from One Login, paid, declined, cancelled, timed out, webhooks
```

## Integration environment

```bash
bash scripts/generate-keys.sh integration
cp .env.integration.example .env.integration   # fill in from the client's admin tool page
npm run check:int   # proves client ID, redirect URL and key are accepted by real One Login
npm run dev:int     # then sign in for real at http://localhost:8080
```

## Hosting it

To put the prototype on the web behind a password, see [docs/HOSTING.md](docs/HOSTING.md). It uses Render via [`render.yaml`](render.yaml), but any Node 22 host works. GitHub Pages can't run it, because the private key has to stay on a server.

## Running on AWS

The app deploys to AWS Lambda (eu-west-2) with Terraform and GitHub Actions. `dev` runs against a hosted One Login simulator; `integration` runs against real One Login. Monitoring and alerting are included, and everything can be removed with one command.

| Doc | What it covers |
|---|---|
| [docs/AWS-DEPLOYMENT.md](docs/AWS-DEPLOYMENT.md) | Architecture, every resource created, the pipeline, first-time setup, links |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | Alarms, fault finding, rollback, key rotation |
| [docs/FRONTEND-INTEGRATION.md](docs/FRONTEND-INTEGRATION.md), [docs/openapi.yaml](docs/openapi.yaml) | Contract for the separate front-end server |
| [docs/TEARDOWN.md](docs/TEARDOWN.md) | Removing everything and checking nothing is left |

```bash
AWS_PROFILE=newacct bash scripts/aws/bootstrap.sh     # once per account
AWS_PROFILE=newacct bash scripts/aws/deploy.sh dev    # or merge to main
AWS_PROFILE=newacct bash scripts/aws/teardown.sh all  # remove everything
```

## Layout

| Path | Purpose |
|---|---|
| `src/onelogin.js` | Discovery, authorize URL (vtr/claims), token exchange, ID token + `vot` validation, userinfo, logout URL |
| `src/identity.js` | `coreIdentityJWT` validation via the DID document |
| `src/server.js` | Routes, session handling, the One Login callback, front-end `return_to`/`state`, health check |
| `src/service.js`, `src/settings.js` | User-facing pages and invitation landing pages; Journey settings (what we ask One Login for) |
| `src/operational.js`, `src/invitations.js` | Operational screens for staff; references, invitations and personal links |
| `src/applications.js`, `src/identities.js` | Applications and who is on them; identity checks as their own records, shared across applications |
| `src/evidence.js` | What One Login returned for each confirmed check, kept for retention: masking, access log, redact, delete |
| `src/users.js`, `src/internal-api.js` | `sub` to internal user ID mapping, single-use handoff codes, IAM-protected back-office API (users, applications, identity checks, evidence) |
| `src/pay.js`, `src/payments.js`, `src/payment-routes.js` | GOV.UK Pay client and webhook check; payment records; the Pay a fee form, return and outcome pages ([docs/GOVUK-PAY.md](docs/GOVUK-PAY.md)) |
| `src/store.js`, `src/log.js` | DynamoDB/in-memory store and session store; JSON logs and CloudWatch metrics |
| `infra/` | Terraform: `bootstrap/` (once per account), `service/` (per environment), `envs/*.tfvars`, simulator image |
| `.github/workflows/` | CI (tests on every PR), deploy (main to dev, manual to integration), destroy |
| `scripts/` | Key generation, simulator launcher, GOV.UK Pay stand-in (`pay-stub.mjs`), security test, Lambda packaging; `scripts/aws/` bootstrap, deploy, teardown, inventory |
| `compose.yaml` | Docker Compose alternative for the simulator |

Not production-ready by design: no back-channel logout, no JWKS endpoint for our keys, no custom domain or WAF. Locally and on Render, sessions and users are in memory on a single instance; on AWS they are in DynamoDB. See Phase 3 of the guide.
