# Building it from nothing, and removing it

Everything in AWS comes from this repository, so it can be removed and built again at any time.
This page lists what that needs, what has to be done by hand afterwards, and what expires.

## What you need

| Needed for | What |
| --- | --- |
| Building or removing one environment | GitHub Actions only: *Deploy* and *Destroy environment*. GitHub signs in to AWS with a short-lived identity, so there is no stored key to expire |
| The first set-up of an AWS account, and removing everything | An admin sign-in to the AWS account, and a copy of this repository. The easiest place is [AWS CloudShell](https://eu-west-2.console.aws.amazon.com/cloudshell/home?region=eu-west-2) |

**No GitHub token is needed to run any of it.** This repository is public: `git clone https://github.com/digipete/govuk-one-login-experiment.git`.

## Build from nothing

1. In CloudShell, from the folder with the code (Terraform is installed for you if it's missing):

   ```bash
   bash scripts/aws/bootstrap.sh
   ```

2. In GitHub, check the repository variables match what it printed (*Settings > Secrets and
   variables > Actions > Variables*). In the same AWS account they come out the same as before.
3. *Actions > Deploy > Run workflow > dev*.
4. Do the steps by hand below.

### By hand, after every rebuild

The address and the signing key are new each time, so real One Login refuses sign-ins until the
**assent** client in the [admin tool](https://admin.sign-in.service.gov.uk/) has the new ones. The
*Deploy* run's summary lists them: redirect URL, post-logout redirect URL, landing page URL and
public key. Then confirm the alarm emails AWS sends, and share the new address and password.

## Remove it

- **One environment:** *Actions > Destroy environment*. The bootstrap stays, so *Deploy* brings it back.
- **Everything:** in CloudShell, `bash scripts/aws/teardown.sh all`.

Data, logs and secrets are deleted for good. If it stops part-way, fix what it reports and run the
same command again: it carries on. It refuses to delete the Terraform state while an environment is
still deployed.

GitHub's sign-in provider in AWS is shared by every project in the account. If another project's
role still uses it, it is left in place (it's free), and a later bootstrap reuses it.

## What expires or can be lost

| What | When | What to do |
| --- | --- | --- |
| Node.js 22 on Lambda (`nodejs22.x`) | AWS stops **creating** functions on it on 29 July 2027 and updating them on 31 August 2027 ([dates](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html)) | Move `runtime` in `infra/service` to a newer version first. The rebuild drill starts failing 90 days before |
| CloudShell's home folder | Deleted after 120 days without use | Nothing: get the code again. The bootstrap state is backed up in the state bucket |
| The AWS account, if it is on AWS's Free plan | Closes after 6 months, or when its credits run out ([details](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html)) | Check in *Billing and Cost Management*, and upgrade to the Paid plan |
| Admin access to AWS or GitHub | If the only person with it loses it | Keep recovery codes safe, and give a second person admin access |
| Access to the One Login admin tool | If the only person with it leaves | Add a second person to the team there. Without it, a rebuilt service can't be connected to One Login |

**State locked?** A cancelled run can leave a lock. Make sure nothing is running, then delete
`service/<env>.tfstate.tflock` from the bucket `govuk-ol-tfstate-<account>`.

**State lost?** The bucket keeps old versions (*Show versions* in the S3 console). Failing that,
`bash scripts/aws/inventory.sh` lists everything by tag, to delete by hand.

## The rebuild drill

[`scripts/aws/drill.sh`](../scripts/aws/drill.sh) builds everything, removes it and builds it again
from fresh copies of the code, against a **simulated** AWS. It runs every month and on every pull
request that changes infrastructure ([rebuild-drill.yml](../.github/workflows/rebuild-drill.yml)).
It can't check real AWS permissions or account limits, or the steps by hand above. To prove those,
destroy and deploy `dev` for real now and then: it deletes dev's data.
