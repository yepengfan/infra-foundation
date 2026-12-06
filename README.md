# infra-foundation

Shared AWS and GCP foundations for yepengfan.com.

| Platform foundation | Currently managed capabilities |
| --- | --- |
| [AWS Foundation](aws/README.md) | Route 53 mail records, ACM certificate, SSM parameters, monthly spend alerts, and GitHub Actions deployment roles |
| [GCP Foundation](gcp/README.md) | Account-wide Cloud Billing alerts |

## Deployment stages

1. `check-deployment-source` verifies the revision and deployment environment protections.
2. `check-deployment-trust` compares deployed trust with the reviewed configuration.
3. `plan` prepares the proposed changes for review.
4. `apply` executes the reviewed plan after approval and rechecks the deployment prerequisites.

The AWS and GCP pipelines implement these stages independently. Platform workflow files use `<action>-<platform>.yml`, for example `validate-aws.yml` and `deploy-gcp.yml`.

- **CI** lints all GitHub Actions workflows on every pull request and push to `main`.
- **Validate AWS** and **Validate GCP** run when a pull request or push to `main` changes their platform directory or its validation or deployment workflow. Changes to both platforms run both checks.
- **Deploy AWS** runs automatically after successful validation of an AWS push to `main`. **Deploy AWS** and **Deploy GCP** can also be dispatched from `main`. A manual run validates the dispatched commit before using cloud credentials and checks that it remains the head of `main`. [AWS deployment guide](aws/docs/github-actions.md) · [GCP deployment guide](gcp/docs/deployment.md)
