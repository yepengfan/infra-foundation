# infra-foundation

Long-lived AWS CDK (TypeScript) foundation stack (`InfraFoundation`) for `yepengfan.com` in `ap-southeast-2`.

> **Deployment status:** CI deployment (least-privilege GitHub OIDC roles, change-set plan/apply scripts, and workflows) will be added next in a follow-up PR (`infra-foundation-deploy`). Do not deploy manually before that pipeline is in place.

## Managed resources

- **Existing Route 53 hosted zone** (`HostedZone.fromLookup`) - referenced read-only; the zone and its `NS`/`SOA` records are never created or modified.
- **Mail DNS records** (`RemovalPolicy.RETAIN`):
  - Apex `MX`: `10 mx1.improvmx.com`, `20 mx2.improvmx.com` (ImprovMX)
  - Apex `TXT` (SPF): `"v=spf1 include:spf.improvmx.com include:_spf.google.com ~all"` (ImprovMX + Gmail SMTP)
  - `_dmarc` `TXT`: `"v=DMARC1; p=none"`
- **ACM certificate** (`RemovalPolicy.RETAIN`): `yepengfan.com` and `*.yepengfan.com` in `ap-southeast-2`, DNS-validated via Route 53.
- **SSM Parameter Store** (no CloudFormation `Export` / `ImportValue`):
  - `/foundation/hosted-zone-id`
  - `/foundation/hosted-zone-name`
  - `/foundation/wildcard-cert-arn`
- **Stack protection**: `terminationProtection: true` and an asset-free native synthesizer (`generateBootstrapVersionRule: false`, no `cdk bootstrap` or admin execution role needed).

## Public repository safety and local checks

This repository is public: never commit an AWS account ID, hosted zone ID, IP address, or `cdk.context.json`. Deployable code has no dummy or fallback account/zone values; it requires explicit `account`, `region`, and hosted-zone lookup context (via `AWS_ACCOUNT_ID` / `AWS_REGION`, `CDK_DEFAULT_*`, or CDK context) and fails closed if any value is missing, empty, or malformed.

Requires Node `22.18.0` (see `.nvmrc`):

```sh
npm ci
npm run check
npm run audit:ci
```

`npm run check` runs TypeScript type-checking, ESLint, and Vitest, including offline CDK template and CLI synthesis tests using test-only fixtures in a temporary directory. Running `npm run synth` directly requires an explicit account, region, and hosted-zone entry in gitignored `cdk.context.json`.

The GitHub Actions `validate` workflow runs these checks and `actionlint` on non-bot pull requests and pushes to `main`, without AWS credentials.

## First-time cutover from manual Route 53 and ACM resources

Run this ordered cutover once CI deployment (`infra-foundation-deploy` + workflows) is in place. Removing the manual records immediately before approving the waiting CloudFormation `CREATE` change set keeps the mail gap to a few minutes.

> **Never delete the Route 53 hosted zone for `yepengfan.com`, and never delete its apex `NS` or `SOA` records.**

### 1. Record current manual values

Save a backup outside this repository using your local `obsidian-admin` SSO profile:

```sh
aws sso login --profile obsidian-admin

ZONE_ID=$(aws route53 list-hosted-zones-by-name \
  --dns-name yepengfan.com. \
  --profile obsidian-admin \
  --query 'HostedZones[?Name==`yepengfan.com.` && Config.PrivateZone==`false`].Id | [0]' \
  --output text | sed 's|^/hostedzone/||')

aws route53 list-resource-record-sets \
  --hosted-zone-id "$ZONE_ID" \
  --profile obsidian-admin \
  > /tmp/yepengfan-route53-backup.json

aws acm list-certificates \
  --region ap-southeast-2 \
  --profile obsidian-admin \
  > /tmp/yepengfan-acm-list-backup.json
```

### 2. Confirm the manual ACM certificate is unused

Check `InUseBy` for the manual certificate ARN from `/tmp/yepengfan-acm-list-backup.json`:

```sh
MANUAL_CERT_ARN="<paste-manual-certificate-arn>"
aws acm describe-certificate \
  --region ap-southeast-2 \
  --certificate-arn "$MANUAL_CERT_ARN" \
  --profile obsidian-admin \
  --query 'Certificate.{Status:Status,DomainName:DomainName,SANs:SubjectAlternativeNames,InUseBy:InUseBy,ValidationOptions:DomainValidationOptions}'
```

Confirm `InUseBy` is `[]` (detach/migrate any consumer first) and note each DNS validation `CNAME` in `ValidationOptions`.

### 3. Wait for the CI `CREATE` change set

Let the CI plan job on `main` create the unexecuted `CREATE` change set (this does not modify Route 53 or ACM), review the planned additions, and leave production approval waiting while completing Step 4.

### 4. Delete the manual resources

Delete **only** these resources:

- **Route 53 (`yepengfan.com`)**:
  - Manual apex `MX` record
  - Manual apex `TXT` (SPF) record
  - Manual `_dmarc.yepengfan.com` `TXT` record
  - Manual ACM DNS validation `CNAME` record(s) (`_<hash>.yepengfan.com`), otherwise the CDK certificate's validation records will conflict with them
  - Leave the hosted zone and apex `NS`/`SOA` records untouched
- **ACM (`ap-southeast-2`)**:
  - The unused manual certificate (`$MANUAL_CERT_ARN`)

### 5. Approve apply immediately

Approve the waiting production deployment immediately so CloudFormation enables termination protection, recreates the mail records, issues the DNS-validated certificate (typically 1-3 minutes), and writes the three SSM parameters.

## Post-deploy verification

```sh
# 1. Public DNS records
dig +short MX yepengfan.com
dig +short TXT yepengfan.com
dig +short TXT _dmarc.yepengfan.com

# 2. Stack status and termination protection
aws cloudformation describe-stacks \
  --region ap-southeast-2 \
  --stack-name InfraFoundation \
  --profile obsidian-admin \
  --query 'Stacks[0].{Status:StackStatus,TerminationProtection:EnableTerminationProtection}'

# 3. SSM parameters
aws ssm get-parameters \
  --region ap-southeast-2 \
  --names /foundation/hosted-zone-id /foundation/hosted-zone-name /foundation/wildcard-cert-arn \
  --profile obsidian-admin \
  --query 'Parameters[*].{Name:Name,Type:Type,Value:Value}'

# 4. ACM certificate issuance
CERT_ARN=$(aws ssm get-parameter \
  --region ap-southeast-2 \
  --name /foundation/wildcard-cert-arn \
  --profile obsidian-admin \
  --query 'Parameter.Value' \
  --output text)

aws acm describe-certificate \
  --region ap-southeast-2 \
  --certificate-arn "$CERT_ARN" \
  --profile obsidian-admin \
  --query 'Certificate.{Status:Status,DomainName:DomainName,SANs:SubjectAlternativeNames,Validation:DomainValidationOptions[*].{Domain:DomainName,Status:ValidationStatus}}'
```

Send a test email to an address on `yepengfan.com` to confirm ImprovMX forwarding.

## Recovery after a failed first deploy with RETAINed resources

Because the DNS records and ACM certificate use `RemovalPolicy.RETAIN` and the stack uses termination protection, a failed initial `CREATE` (for example, from a missed manual record or validation `CNAME`) leaves `InfraFoundation` in `ROLLBACK_COMPLETE` with any already-created records or certificate retained. Those retained resources will block a retry until cleared:

1. **Inspect failed events and retained resources**:

   ```sh
   aws cloudformation describe-stack-events \
     --region ap-southeast-2 \
     --stack-name InfraFoundation \
     --profile obsidian-admin \
     --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].[LogicalResourceId,ResourceType,ResourceStatusReason]' \
     --output table

   aws cloudformation describe-stack-resources \
     --region ap-southeast-2 \
     --stack-name InfraFoundation \
     --profile obsidian-admin \
     --query 'StackResources[*].[LogicalResourceId,ResourceType,PhysicalResourceId,ResourceStatus]' \
     --output table
   ```

2. **Disable termination protection and delete the failed `ROLLBACK_COMPLETE` stack**:

   ```sh
   aws cloudformation update-termination-protection \
     --region ap-southeast-2 \
     --no-enable-termination-protection \
     --stack-name InfraFoundation \
     --profile obsidian-admin

   aws cloudformation delete-stack \
     --region ap-southeast-2 \
     --stack-name InfraFoundation \
     --profile obsidian-admin

   aws cloudformation wait stack-delete-complete \
     --region ap-southeast-2 \
     --stack-name InfraFoundation \
     --profile obsidian-admin
   ```

3. **Delete the orphaned RETAINed resources** (stack deletion does not remove them):
   - **Route 53 (`yepengfan.com`)**: remove any orphaned `MX`, apex `TXT` (SPF), `_dmarc` `TXT`, or ACM validation `CNAME` records. **Never delete the hosted zone or its `NS`/`SOA` records.**
   - **ACM (`ap-southeast-2`)**: verify `InUseBy` is `[]` and delete any orphaned certificate from the failed attempt.
   - **SSM (`ap-southeast-2`)**: confirm the three `/foundation/*` parameters are absent.

4. **Retry**: re-run the plan/apply workflow on `main`, review the fresh `CREATE` change set, and approve apply.

## Consuming SSM parameters from other repositories

```ts
import * as ssm from 'aws-cdk-lib/aws-ssm';

const hostedZoneId = ssm.StringParameter.valueForStringParameter(this, '/foundation/hosted-zone-id');
const hostedZoneName = ssm.StringParameter.valueForStringParameter(this, '/foundation/hosted-zone-name');
const wildcardCertArn = ssm.StringParameter.valueForStringParameter(this, '/foundation/wildcard-cert-arn');
```
