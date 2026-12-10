# Running the One Login experiment on AWS

How the app is built, tested, deployed and run in AWS, and how to remove all of it.

| Read next | For |
|---|---|
| [RUNBOOK.md](RUNBOOK.md) | Alarms, fault finding, rollback, key rotation |
| [FRONTEND-INTEGRATION.md](FRONTEND-INTEGRATION.md) + [openapi.yaml](openapi.yaml) | How the separate front-end server signs users in and calls this service |
| [TEARDOWN.md](TEARDOWN.md) | Removing everything, and checking nothing is left |

## 1. What runs where

```
                         ┌──────────────────────── AWS account (eu-west-2) ─────────────────────────┐
 Browser ──HTTPS──▶ API Gateway (HTTP API) ──▶ Lambda "app" (Node 22 + Lambda Web Adapter)            │
   │                  │  $default: public         ├─▶ DynamoDB: sessions, users, applications, …     │
   │                  │  /internal/*: IAM (SigV4) ├─▶ Secrets Manager: RP private key, session secret │
   │                  │                            └─▶ One Login: simulator (dev) / real (integration) │
   │                  └─ access logs ─▶ CloudWatch Logs ◀── app JSON logs + custom metrics (EMF)     │
   │                                                                                                │
   └──HTTPS──▶ API Gateway ──▶ Lambda "simulator" (official One Login simulator image)   [dev only] │
                                                                                                    │
 Front-end server ──SigV4 (assumes "frontend-caller" role)──▶ /internal/v1/*                         │
                                                                                                    │
 EventBridge (every 5 min) ─▶ Lambda "healthcheck" ─▶ metric ─▶ 8 CloudWatch alarms ─▶ SNS ─▶ email │
 CloudWatch dashboard · saved Logs Insights queries · X-Ray traces                                  │
                         └──────────────────────────────────────────────────────────────────────────┘
 GitHub Actions ──OIDC (no stored keys)──▶ IAM role "govuk-ol-github-deploy" ──▶ Terraform
```

**Why these services.** Lambda + HTTP API is the lightest way to run an Express app on AWS:
nothing runs (or costs) when nobody uses it, and there are no servers to patch. The
[Lambda Web Adapter](https://github.com/awslabs/aws-lambda-web-adapter) runs the app
unchanged (it still calls `app.listen`), so local development is identical. Lambda runs
many copies of the app at once, so everything that must survive between requests
(sessions, users, handoff codes, applications, invitations, identity checks and their
evidence) is in DynamoDB, never in memory.

**Environments**

| | `dev` | `integration` |
|---|---|---|
| Identity provider | Real [One Login integration](https://docs.sign-in.service.gov.uk/), client **assent** (set `use_simulator = true` to use the hosted simulator instead) | Real One Login integration |
| Deployed | Automatically on every merge to `main` | By hand: *Actions → Deploy → Run workflow*, with approval |
| Post-deploy tests | Health and redirect smoke test (full browser tests run only against the simulator) | Health and redirect smoke test |
| Settings | [infra/envs/dev.tfvars](../infra/envs/dev.tfvars) | [infra/envs/integration.tfvars](../infra/envs/integration.tfvars) |

Production is deliberately not here yet. See *Phase 3* in [SETUP-GUIDE.md](SETUP-GUIDE.md).

**Approximate cost** per environment with light experimental use is about **$3–6 a month**.
Most of it is Secrets Manager ($0.40 per secret), the alarms ($0.10 each), log storage and
the dashboard (the first 3 in an account are free). Lambda, API Gateway and DynamoDB cost
pennies at this scale. Every resource is tagged `Project=govuk-ol`, so
[Cost Explorer](https://console.aws.amazon.com/cost-management/home#/cost-explorer) can
filter on that tag once you activate it as a cost allocation tag.

## 2. Everything that gets created

All of it is Terraform. Nothing is created by hand or left behind by services on their own:
log groups are created by Terraform before Lambda can create them, and secrets are
deleted immediately on destroy.

**Bootstrap** — once per account, [infra/bootstrap](../infra/bootstrap), state kept locally
with a backup in the state bucket:

| Resource | Name | Purpose |
|---|---|---|
| S3 bucket (versioned, encrypted, private, TLS-only) | `govuk-ol-tfstate-<account>` | Terraform state for every environment |
| ECR repository | `govuk-ol-simulator` | Simulator container images (keeps the last 5) |
| IAM OIDC provider | `token.actions.githubusercontent.com` | Lets GitHub Actions sign in to AWS without keys. Reused, not created, if the account already has one |
| IAM role | `govuk-ol-github-deploy` | Assumed only by this repo's `dev`/`integration` GitHub Environments. PowerUser, plus IAM limited to `govuk-ol-*` roles |

**Per environment**, [infra/service](../infra/service), state at `s3://govuk-ol-tfstate-<account>/service/<env>.tfstate`.
Names start with `govuk-ol-<env>`:

| Resource | Name | Purpose |
|---|---|---|
| Lambda + alias `live` | `-app` | The relying party. API Gateway calls the alias, which enables instant rollback |
| HTTP API + stage + 2 routes | `-app` | Public URL. `/internal/*` requires AWS IAM (SigV4) |
| DynamoDB table (on-demand, TTL, point-in-time recovery) | `govuk-ol-<env>` | Sessions, users, handoff codes, applications and invitations, identity checks, evidence records |
| Secrets Manager × 3 | `/rp-private-key`, `/session-secret`, `/prototype-password` | Generated by Terraform. The private key never sits in an env var. The prototype password guards every browser route (user `prototype`); set `require_prototype_password = false` in the tfvars only to make it deliberately public |
| IAM roles | `-app`, `-healthcheck`, `-simulator`, `-frontend-caller` | Least privilege per function. `frontend-caller` is for the front end |
| Lambda + HTTP API *(dev only)* | `-simulator` | The official simulator image. `/config` is locked behind IAM |
| Lambda + EventBridge rule | `-healthcheck` | Probes the service every 5 minutes |
| SNS topic + email subscriptions | `-alerts` | Alarm emails |
| CloudWatch alarms (7, or 8 with the simulator) | `-<alarm>` | See [RUNBOOK.md](RUNBOOK.md#alarms) |
| CloudWatch dashboard | `govuk-ol-<env>` | One-page view of health |
| Logs Insights saved queries × 7 | `govuk-ol-<env>/…` | Ready-made fault-finding queries |
| Log groups (30-day retention, 14 for simulator and health check) | `/aws/lambda/…`, `/aws/apigateway/…` | All logs |

To list what currently exists at any time:

```bash
AWS_PROFILE=newacct bash scripts/aws/inventory.sh
```

## 3. The pipeline

Workflows live in [.github/workflows](../.github/workflows):

| Workflow | Trigger | What it does |
|---|---|---|
| [ci.yml](../.github/workflows/ci.yml) | Every pull request, and before every deploy | `npm audit`. Starts the simulator **inside the runner**, then runs the browser end-to-end test, the front-end handoff test and the **13-scenario security test** (every forged or invalid token must be rejected). Also runs `terraform fmt`/`validate` and `terraform test`, which plans both environment shapes against a mocked AWS. No AWS access |
| [deploy.yml](../.github/workflows/deploy.yml) | Merge to `main` (dev). *Run workflow* (dev or integration) | Runs CI, then signs in to AWS with OIDC and records the live Lambda version. Runs [deploy.sh](../scripts/aws/deploy.sh): package, build and push the simulator image, `terraform plan` + `apply`. Then a smoke test, then (dev) the full browser tests against the **deployed** service. **On failure it points the `live` alias back at the previous version** |
| [destroy.yml](../.github/workflows/destroy.yml) | *Run workflow*, type the env name twice | `terraform destroy` for one environment |
| [dependabot.yml](../.github/dependabot.yml) | Weekly/monthly | Update PRs for npm, Actions and Terraform providers |

The same scripts work from a laptop, so the pipeline is never the only way to deploy, fix or
remove things.

## 4. First-time setup

You need: an admin login to the target AWS account, [Terraform ≥ 1.10](https://developer.hashicorp.com/terraform/install),
[Docker](https://docs.docker.com/desktop/) (running), Node 22, and admin rights on the GitHub repo.

1. **Point the AWS CLI at the account.** Use `aws configure sso --profile newacct` with IAM Identity Center, or `aws configure --profile newacct` with an access key. Then check it:
   ```bash
   AWS_PROFILE=newacct aws sts get-caller-identity
   ```
2. **Bootstrap** the account (about 1 minute). Review the plan and type `yes`:
   ```bash
   AWS_PROFILE=newacct bash scripts/aws/bootstrap.sh
   ```
   It prints four values for the next step.
3. **Configure GitHub** (*Settings* of the repository):
   - *Environments* → create `dev`. Create `integration` and add yourself under **Required reviewers**. Optionally restrict both to the `main` branch.
   - *Secrets and variables → Actions → Variables* → add `AWS_DEPLOY_ROLE_ARN` from step 2 (the only one required). Optional: `AWS_REGION` (default `eu-west-2`), `TF_STATE_BUCKET`, `SIMULATOR_ECR_URL`, and `ALERT_EMAILS` (comma-separated) for alarm emails.
   - After the first deploy, the workflow run's summary page lists the redirect URL, post-logout URL, landing page URL and public key to add to **assent** in the admin tool. Replacing assent's public key with this one means a laptop using another key stops working until you switch back.
4. **Deploy dev.** Either merge to `main`, or from the laptop:
   ```bash
   AWS_PROFILE=newacct ALERT_EMAILS=you@example.com bash scripts/aws/deploy.sh dev
   ```
   Takes 2–4 minutes. The app URL and dashboard link are printed at the end and shown on the workflow run's summary page.
5. **Confirm the alert subscription.** AWS emails each address in `ALERT_EMAILS`; alerts only arrive after you click the link.
6. **Try it:** open the app URL, then *Sign in → Prove identity → Sign out*.

### Later: the integration environment

1. Deploy it once with the placeholder client ID: *Actions → Deploy → Run workflow → integration*. Its URLs and public key now exist.
2. Get them:
   ```bash
   terraform -chdir=infra/service output
   ```
   Run `scripts/aws/deploy.sh integration` with `PLAN_ONLY=1` first if needed. You need `callback_url`, `post_logout_redirect_url` and `rp_public_key_pem`. For identity proving, also set assent's *Landing page URL* to the app URL followed by `/return` (see [USER-JOURNEY.md](USER-JOURNEY.md)).
3. Register them in the [One Login admin tool](https://admin.sign-in.service.gov.uk/). See Phase 2 of [SETUP-GUIDE.md](SETUP-GUIDE.md).
4. Put the client ID in [infra/envs/integration.tfvars](../infra/envs/integration.tfvars), merge, and deploy integration again.

## 5. Day-to-day

| I want to… | Do this |
|---|---|
| Ship a change | Open a PR (CI runs), merge (dev deploys and is tested) |
| Promote to integration | *Actions → Deploy → Run workflow → integration*, then approve |
| See what a deploy would change | `PLAN_ONLY=1 AWS_PROFILE=newacct bash scripts/aws/deploy.sh dev` |
| Get the prototype password | `aws secretsmanager get-secret-value --secret-id govuk-ol-dev/prototype-password --query SecretString --output text --profile newacct` (user name `prototype`) |
| Watch logs live | `aws logs tail /aws/lambda/govuk-ol-dev-app --follow --profile newacct` |
| Check health | Dashboard link in the deploy summary, or [RUNBOOK.md](RUNBOOK.md) |
| Let the front end in | Add its URLs and IAM principal in the env tfvars. See [FRONTEND-INTEGRATION.md](FRONTEND-INTEGRATION.md#onboarding-the-front-end) |
| Remove everything | [TEARDOWN.md](TEARDOWN.md) |

## 6. Code changes made for AWS

| File | Change |
|---|---|
| [src/store.js](../src/store.js) | Key-value store with TTLs: DynamoDB on AWS, memory locally. Also an `express-session` store |
| [src/config.js](../src/config.js) | Reads the private key, session secret and prototype password from Secrets Manager on Lambda. Refuses local-only settings there |
| [src/log.js](../src/log.js) | One JSON log line per event, request IDs, CloudWatch custom metrics via [EMF](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch_Embedded_Metric_Format.html) |
| [src/users.js](../src/users.js), [src/internal-api.js](../src/internal-api.js) | Persistent user records, single-use handoff codes, IAM-protected back-office API (users, applications, identity checks, evidence) |
| [src/server.js](../src/server.js) | `trust proxy`, security headers, `/healthz`, `return_to`/`state` for the front end, metrics, error reference IDs |
| [run.sh](../run.sh), [scripts/package-lambda.sh](../scripts/package-lambda.sh) | Lambda entry point and package |
| [test/handoff.mjs](../test/handoff.mjs) | Front-end contract test (local and deployed, SigV4-signed) |

## 7. Links

**This service (replace `dev` with the environment)** — eu-west-2 console:
[Lambda](https://eu-west-2.console.aws.amazon.com/lambda/home?region=eu-west-2#/functions?fo=and&o0=%3A&v0=govuk-ol) ·
[API Gateway](https://eu-west-2.console.aws.amazon.com/apigateway/main/apis?region=eu-west-2) ·
[DynamoDB](https://eu-west-2.console.aws.amazon.com/dynamodbv2/home?region=eu-west-2#tables) ·
[Secrets Manager](https://eu-west-2.console.aws.amazon.com/secretsmanager/listsecrets?region=eu-west-2) ·
[Dashboards](https://eu-west-2.console.aws.amazon.com/cloudwatch/home?region=eu-west-2#dashboards/) ·
[Alarms](https://eu-west-2.console.aws.amazon.com/cloudwatch/home?region=eu-west-2#alarmsV2:?search=govuk-ol) ·
[Logs Insights](https://eu-west-2.console.aws.amazon.com/cloudwatch/home?region=eu-west-2#logsV2:logs-insights) ·
[X-Ray traces](https://eu-west-2.console.aws.amazon.com/cloudwatch/home?region=eu-west-2#xray:traces/query) ·
[SNS topics](https://eu-west-2.console.aws.amazon.com/sns/v3/home?region=eu-west-2#/topics) ·
[ECR](https://eu-west-2.console.aws.amazon.com/ecr/private-registry/repositories?region=eu-west-2) ·
[S3](https://s3.console.aws.amazon.com/s3/buckets?region=eu-west-2) ·
[IAM roles](https://console.aws.amazon.com/iam/home#/roles?search=govuk-ol) ·
[Tag Editor (find by tag)](https://eu-west-2.console.aws.amazon.com/resource-groups/tag-editor/find-resources?region=eu-west-2) ·
[Cost Explorer](https://console.aws.amazon.com/cost-management/home#/cost-explorer) ·
[Lambda concurrency quota](https://eu-west-2.console.aws.amazon.com/servicequotas/home/services/lambda/quotas/L-B99A9384)

**GitHub:** [Actions runs](https://github.com/digipete/govuk-one-login-experiment/actions) ·
[Environments](https://github.com/digipete/govuk-one-login-experiment/settings/environments) ·
[Variables](https://github.com/digipete/govuk-one-login-experiment/settings/variables/actions) ·
[GitHub OIDC in AWS](https://docs.github.com/en/actions/security-for-github-actions/security-hardening-your-deployments/configuring-openid-connect-in-amazon-web-services)

**Tools and references:**
[Terraform](https://developer.hashicorp.com/terraform/docs) ·
[AWS provider](https://registry.terraform.io/providers/hashicorp/aws/latest/docs) ·
[terraform test](https://developer.hashicorp.com/terraform/language/tests) ·
[Lambda Web Adapter](https://github.com/awslabs/aws-lambda-web-adapter) ·
[HTTP API IAM auth](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-access-control-iam.html) ·
[SigV4 signing](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html) ·
[Logs Insights query syntax](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/CWL_QuerySyntax.html) ·
[Playwright](https://playwright.dev/)

**GOV.UK One Login:** [technical docs](https://docs.sign-in.service.gov.uk/) ·
[admin tool](https://admin.sign-in.service.gov.uk/) ·
[simulator](https://github.com/govuk-one-login/simulator) ·
[status page](https://status.account.gov.uk/)
