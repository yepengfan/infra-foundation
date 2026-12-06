# infra-foundation

Shared infrastructure for yepengfan.com, organized by platform.

| Platform | Scope |
| --- | --- |
| [AWS](aws/README.md) | Route 53 mail records, ACM certificate, SSM parameters, monthly spend alerts, and GitHub Actions deployment roles |
| [GCP](gcp/README.md) | Monthly Cloud Billing account-wide spend alert |

## Deployment stages

1. `check-deployment-source` verifies the revision and deployment environment protections.
2. `check-deployment-trust` compares deployed trust with the reviewed configuration.
3. `plan` prepares the proposed changes for review.
4. `apply` executes the reviewed plan after approval and rechecks the deployment prerequisites.

The AWS and GCP pipelines implement these stages independently.

- The AWS workflow follows successful `validate` pushes to `main` and also supports manual dispatch. Its repository-wide push trigger includes GCP-only changes. See the [AWS deployment guide](aws/docs/github-actions.md).
- The GCP workflow deploys on manual dispatch from a `main` revision that passed `validate GCP platform`. Its separate validation workflow runs on GCP pull requests and each push to `main`. See the [GCP deployment guide](gcp/docs/deployment.md).
