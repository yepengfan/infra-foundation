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
- Pull requests run **Validate AWS** or **Validate GCP** for the affected platform. Changes to both platforms run both checks.
- Affected pushes to `main` start **Deploy AWS**, **Deploy GCP**, or both. Documentation-only changes skip deployment. Both workflows can also be dispatched on `main` for recovery. Each entry point validates its exact revision before using cloud credentials.
- AWS and GCP have independent approval waits and execution locks. Only a plan with changes requests production approval. A newer plan can proceed while an obsolete review is still visible. An approved run rechecks freshness before mutation, and an already executing apply holds its platform lock until the outcome is known. [AWS deployment guide](aws/docs/github-actions.md) · [GCP deployment guide](gcp/docs/deployment.md)

GitHub evaluates path filters against the first 300 changed files. For a large push whose platform workflow did not start, use that platform's manual recovery workflow on `main`. [GitHub path filter limits](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#git-diff-comparisons)
