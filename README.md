# infra-foundation

Shared infrastructure for yepengfan.com, organized by platform.

| Platform | Scope |
| --- | --- |
| [AWS](aws/README.md) | Route 53 mail records, ACM certificate, SSM parameters, monthly spend alerts, and GitHub Actions deployment roles |
| [GCP](gcp/README.md) | Monthly Cloud Billing account-wide spend alert |

## AWS deployment workflow

1. `check-deployment-source` verifies the revision and deployment environment protections.
2. `check-deployment-trust` uses read-only credentials to compare the deployed trust configuration with the reviewed configuration. Confirmed drift skips deployment. A check that cannot establish trust fails the run.
3. `plan` prepares the proposed changes for review.
4. `apply` executes the reviewed plan after approval and rechecks the deployment prerequisites.

See the [AWS deployment guide](aws/docs/github-actions.md) for the trust comparison, permissions, and administrator update instructions.

Use [Deploy GCP platform](gcp/docs/deployment.md) to review and apply the separate Google Cloud Terraform configuration from GitHub Actions.
