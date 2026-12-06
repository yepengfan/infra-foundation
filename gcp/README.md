# GCP Foundation

The GCP and [AWS](../aws/README.md) foundations manage shared infrastructure for their respective platforms. The GCP foundation currently provides account-wide Cloud Billing alerts.

The [deployment guide](docs/deployment.md) covers the workflow and the administrator-managed [Terraform bootstrap](bootstrap/) that supports it.

## Cloud Billing alerts

**Account-wide monthly spend** covers all projects and services billed to the selected Cloud Billing account, including Google Maps Platform. It emails the account's existing Billing Account Administrators and Billing Account Users when actual spend after credits crosses 100% of AUD 1.00 in a calendar month. The separate Maps budget is managed independently.

### Check month-to-date spend

1. In the Google Cloud console, open **Billing** and select the billing account with billing-account-level access.
2. Open **Reports** and choose **Services - this month**. Use the **Current month** charge period and include all projects, services, SKUs, and savings. Include charges without a project if the **Projects** filter is open.
3. Read the actual cost-to-date in the report header. Once the budget exists, clicking its **Spend and budget amount** bar in **Budgets & alerts** opens a report with the budget's filters applied.

See [Cloud Billing Reports](https://docs.cloud.google.com/billing/docs/how-to/reports) for report settings and data availability.

## Validate locally

Run from the repository root. Initialization downloads the locked provider. The tests use a mock provider and fixture account ID. The simulated apply runs locally without Google Cloud credentials.

```sh
terraform -chdir=gcp init -backend=false -lockfile=readonly
terraform -chdir=gcp fmt -check -recursive
terraform -chdir=gcp validate
terraform -chdir=gcp test
```

For an authorized live plan, supply the account ID through `TF_VAR_billing_account_id` and use Application Default Credentials with billing account read access. If you use user credentials, see the [provider's quota project requirements](https://registry.terraform.io/providers/hashicorp/google/8.12.0/docs/resources/billing_budget). Terraform checks that the account uses AUD. The expected initial plan adds one budget. The Maps budget is managed outside this Terraform state.
