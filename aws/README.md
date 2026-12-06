# AWS foundation

`InfraFoundation` is a long-lived AWS CDK stack for `yepengfan.com` in
`ap-southeast-2`. It manages MX, SPF, and DMARC records in the existing Route 53
hosted zone for ImprovMX forwarding and Gmail SMTP. It also provisions a
DNS-validated ACM certificate for `yepengfan.com` and `*.yepengfan.com`.

The stack enables termination protection and retains the mail records and
certificate on deletion.

## Shared parameters

Other repositories read these strings from SSM Parameter Store in
`ap-southeast-2`.

| Parameter | Value |
| --- | --- |
| `/foundation/hosted-zone-id` | Existing Route 53 hosted zone ID |
| `/foundation/hosted-zone-name` | `yepengfan.com` |
| `/foundation/wildcard-cert-arn` | ARN of the apex and wildcard ACM certificate |

## Local checks

Use Node.js 22.18.0 as pinned in [`.nvmrc`](.nvmrc). From the repository root:

```sh
cd aws
npm ci
npm run check
npm run audit:ci
```

`npm run check` runs type checking, linting, and tests, including offline CDK
synthesis. For `npm run synth`, set `AWS_ACCOUNT_ID` and `AWS_REGION` and supply
the hosted-zone lookup in a local, gitignored `aws/cdk.context.json`. Keep account
IDs, hosted zone IDs, and IP addresses out of commits.

## Deployment

GitHub Actions prepares a CloudFormation change set from `main` and waits for
manual production approval.

[Deployment workflow](docs/github-actions.md#review-and-approve-a-deployment) · [Post-deploy checks and recovery](docs/recovery.md) · [Mail record configuration](config/foundation.json)

## Monthly AWS spend alerts

`InfraFoundationBudgetAlerts` is a separate opt-in CDK stack. It reads monthly
actual USD cost from an unfiltered AWS Budget, including taxes, support,
subscriptions, upfront and recurring charges, credits, discounts, and refunds.
Each UTC billing month has two email thresholds, inclusive of the exact amount.

| Billing month | First email by default | Second email by default |
| --- | ---: | ---: |
| Normal | $1.00 | $1.50 |
| Domain renewal | $19.00 | $21.00 |

The default thresholds live in [`config/budget-alerts.json`](config/budget-alerts.json).
`DomainRenewalMonth` defaults to `10` (October). With auto-renew enabled and the
domain expiring December 2, 2027, Route 53's 35-day lead time puts the expected
renewal on October 28, 2027. Use the UTC billing month if the invoice later shows
a different month. The setting repeats annually.
[Route 53 renewal timing](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/domain-renew.html)

[AWS Budgets notifications](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-budgets-budget-notification.html)
offer strict greater-than and equality comparisons separately, and
[planned limits](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-budgets-budget-budgetdata.html)
eventually stop rotating. This stack checks the
[AWS Budgets spend history](https://docs.aws.amazon.com/aws-cost-management/latest/APIReference/API_budgets_DescribeBudgetPerformanceHistory.html)
every six hours and compares the reported actuals inclusively. It checks the
current and immediately preceding UTC billing month, so a late charge can
still trigger its own month's thresholds. Billing updates and polling delay
delivery, and charges first reported after that window may be missed. The
first run can send an alert for any threshold already reached in that window.
Each threshold is recorded after SNS accepts a publish to avoid repeat alerts
on later polls. Overlapping invocations or an interruption between publishing
and recording can result in a duplicate email.

Deploy once per billing account from **Actions > plan and apply > Run workflow**.
The workflow uses repository defaults unless you supply overrides, shows the
resulting month and thresholds in its plan, and waits for the production reviewer.
[Browser setup, deployment, and SNS confirmation](docs/budget-deployment.md)
