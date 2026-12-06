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
To override them without editing the repository, save a copy outside the
checkout and set `BUDGET_ALERT_CONFIG_FILE` to its absolute path before running
the synth or deploy command below. Use the same configuration on later updates.
Set `normalUsd` and `renewalUsd` to two positive USD strings each, ordered from
lower to higher. Amounts accept up to nine whole digits and two decimal places.
Invalid values stop synthesis before deployment. For example, an override file
can contain:

```json
{
  "normalUsd": ["2.25", "3.75"],
  "renewalUsd": ["24.40", "29.95"]
}
```

`DomainRenewalMonth` defaults to `12` for the expected early-December annual
$16 domain renewal. The prior invoice month was unavailable for verification.
Set the parameter to the actual UTC billing month (1 to 12) if it differs.
The month selection repeats every calendar year with no annual update.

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

From `aws/`, synthesize offline with the account and region set as above.

```sh
npm run synth -- --app 'npx --no-install tsx bin/budget.ts' InfraFoundationBudgetAlerts
```

Deploy this stack separately from the foundation workflow, once per billing
account. From a private, AWS-authenticated terminal in `aws/`, put the
recipient address in `BUDGET_ALERT_EMAIL` using private input, then run:

```sh
npx --no-install cdk deploy --app 'npx --no-install tsx bin/budget.ts' \
  InfraFoundationBudgetAlerts --parameters "BudgetAlertEmail=$BUDGET_ALERT_EMAIL"
unset BUDGET_ALERT_EMAIL
```

Add `--parameters DomainRenewalMonth=...` to override December. CloudFormation
masks `BudgetAlertEmail` in stack parameter output using `NoEcho`. Keep the
address out of source, CDK context, and build logs. Confirm the SNS
subscription from the recipient inbox. The evaluator waits for a confirmed
subscription before sending or recording alerts. The endpoint is visible to
AWS principals with read access to the SNS subscription.
