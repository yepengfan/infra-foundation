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

The AWS and GCP pipelines implement these stages independently. Platform workflow files use `<action>-<platform>.yml`, for example `validate-aws.yml` and `deploy-gcp.yml`.

- **Validate AWS** runs on every pull request and push to `main` and lints all repository workflows. **Deploy AWS** starts deployment jobs after a successful push validation when the full push includes AWS changes. It also supports manual dispatch. [AWS deployment guide](aws/docs/github-actions.md)
- **Validate GCP** runs on pull requests that change GCP files or workflows and on every push to `main`. **Deploy GCP** runs on manual dispatch from a successfully validated `main` revision. [GCP deployment guide](gcp/docs/deployment.md)
