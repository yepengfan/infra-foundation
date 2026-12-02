# infra-foundation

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

Use Node.js 22.18.0.

```sh
npm ci
npm run check
npm run audit:ci
```

`npm run check` runs type checking, linting, and tests, including offline CDK
synthesis. For `npm run synth`, set `AWS_ACCOUNT_ID` and `AWS_REGION` and supply
the hosted-zone lookup in a local, gitignored `cdk.context.json`. Keep account
IDs, hosted zone IDs, and IP addresses out of commits.

## Deployment

GitHub Actions prepares a CloudFormation change set from `main` and waits for
manual production approval. For the first deployment, back up DNS, approve
with the existing records in place, and check the result. Use the deletion
fallback only if CloudFormation rejects an existing record.

[First deployment cutover](docs/cutover.md) · [Mail record configuration](config/foundation.json)
