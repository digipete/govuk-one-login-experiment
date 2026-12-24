# Tearing it all down

To build it again afterwards, and for what can expire, see [REBUILD.md](REBUILD.md).

Everything in AWS was created by Terraform and is tagged `Project=govuk-ol`, so it can all be
removed with a single command, and you can check afterwards that nothing is left.

## One environment

From GitHub: *Actions → Destroy environment → Run workflow*, pick the environment, and type its name again.

Or from a laptop:

```bash
AWS_PROFILE=newacct bash scripts/aws/teardown.sh dev
```

This takes 1–3 minutes. It deletes, **permanently**:

- the DynamoDB table: every user record and session
- both secrets: the RP private key and the session secret. They are deleted immediately, with no 7–30 day recovery window
- all logs, alarms, the dashboard, the APIs and the functions

The bootstrap stays, so you can redeploy at any time with `scripts/aws/deploy.sh dev`.
A redeploy generates a **new** address and key pair, which you'd need to register again in the One Login admin tool
for every environment that uses real One Login (now both `dev` and `integration`). See [REBUILD.md](REBUILD.md).

## Everything (including the bootstrap)

This must be run from a laptop with admin credentials. The pipeline's own role is part of what gets deleted.

```bash
AWS_PROFILE=newacct bash scripts/aws/teardown.sh all
```

The script works in this order:

1. Destroys every environment that has state (`dev`, `integration`).
2. Destroys the bootstrap: the ECR repo and its images, the GitHub deploy role, the OIDC provider (only if bootstrap created it and no other project in the account uses it), and the state bucket with all its versions.
3. Runs [inventory.sh](../scripts/aws/inventory.sh), which should list nothing under either heading. Deleted resources can still show in the tagging API for a few minutes, so re-run it later if anything appears.

It asks you to type the account ID first. Add `--yes` to skip that prompt.

## Not in AWS, remove by hand if you want to

| What | Where |
|---|---|
| GitHub Environments `dev`, `integration` and the five repository variables | Repository *Settings* |
| One Login client registration (integration) | [admin tool](https://admin.sign-in.service.gov.uk/) |
| Local AWS CLI profile | `~/.aws/config`, `~/.aws/credentials` |

## Things AWS keeps on its own (no cost, no action needed)

| What | Why it stays |
|---|---|
| CloudWatch metrics in the `GovukOneLoginRp` namespace | Metrics can't be deleted. They stop appearing after 15 months without data, and cost nothing without new data |
| X-Ray traces | Expire after 30 days |
| Service-linked roles such as `AWSServiceRoleForAPIGateway`, if AWS created one | Shared by the whole account and harmless. Delete in IAM only if nothing else uses API Gateway |
| Unconfirmed SNS email subscriptions | Removed with the topic |

## If Terraform state is lost

Nothing is orphaned without a trace. Every resource is findable by tag:

```bash
AWS_PROFILE=newacct bash scripts/aws/inventory.sh
```

The state bucket is versioned, so earlier state files can be restored from the S3 console (*Show versions*).
The bootstrap state also has a backup copy at `s3://govuk-ol-tfstate-<account>/bootstrap/terraform.tfstate`.
If all of that is gone, delete the listed resources in the console. Use [Tag Editor](https://eu-west-2.console.aws.amazon.com/resource-groups/tag-editor/find-resources?region=eu-west-2) with `Project = govuk-ol`, or re-import them with [`terraform import`](https://developer.hashicorp.com/terraform/cli/import).
