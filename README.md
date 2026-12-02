# infra-foundation

Long-lived AWS CDK (TypeScript) foundation stack for `yepengfan.com` in `ap-southeast-2`.

## What this repository manages

The single stack (`InfraFoundation`) manages:

- **Existing Route 53 hosted zone lookup** (`HostedZone.fromLookup`) - references the existing hosted zone for `yepengfan.com` without creating, modifying, or deleting the zone or its `NS` and `SOA` records.
- **Mail DNS records** (all set to `RemovalPolicy.RETAIN`):
  - Apex `MX`: `10 mx1.improvmx.com`, `20 mx2.improvmx.com` (ImprovMX forwarding)
  - Apex `TXT` (SPF): `"v=spf1 include:spf.improvmx.com include:_spf.google.com ~all"` (ImprovMX + Gmail SMTP)
  - `_dmarc` `TXT` (DMARC): `"v=DMARC1; p=none"`
- **ACM certificate** (`RemovalPolicy.RETAIN`) for `yepengfan.com` and `*.yepengfan.com` in `ap-southeast-2` using native DNS validation against the existing Route 53 hosted zone.
- **SSM Parameter Store values** (no CloudFormation `Export` / `ImportValue`):
  - `/foundation/hosted-zone-id`
  - `/foundation/hosted-zone-name`
  - `/foundation/wildcard-cert-arn`
- **Stack termination protection**: enabled on `InfraFoundation`.

The synthesized template is asset-free (`DefaultStackSynthesizer({ generateBootstrapVersionRule: false })`) so CloudFormation can deploy it directly without `cdk bootstrap` or an administrator execution role.

**Deployment status:** CI deployment - including least-privilege GitHub OIDC roles, change-set plan/apply scripts, and GitHub Actions workflows - will be added next in a follow-up PR (`infra-foundation-deploy`). Do not deploy this stack manually before that deployment pipeline is in place.

## Public repository safety

This repository is public:

- Never commit an AWS account ID, Route 53 hosted zone ID, IP address, or `cdk.context.json`.
- Account and region come from environment variables (`AWS_ACCOUNT_ID`, `AWS_REGION`), GitHub secrets, or CDK context (`-c account=... -c region=...`).
- Local development and offline checks synthesize with synthetic placeholders (`000000000000` and `Z00000000000000000000`) and make zero AWS calls.
- When a real target account ID is provided, synthetic hosted zone fallback is disabled so synthesis fails closed unless real lookup context is supplied in gitignored `cdk.context.json` or via `-c`.

## Repository layout

- `config/foundation.json` - domain name and mail DNS record values.
- `infra/foundation-config.ts` - configuration schema and offline/target environment resolution.
- `infra/foundation-stack.ts` - `InfraFoundation` CDK stack.
- `bin/infrastructure.ts` - CDK app entrypoint.
- `test/` - unit, CloudFormation template, and offline synthesis tests.

## Local checks (offline, no AWS credentials)

Requires Node `22.18.0` (see `.nvmrc`).

```sh
npm ci
npm run check
npm run synth
npm run audit:ci
```

## First-time cutover from manual Route 53 and ACM resources

Once the follow-up CI deployment PR (`infra-foundation-deploy`) and its GitHub Actions workflows are merged and configured, follow this ordered cutover before the first deploy of `InfraFoundation`.

The manually created mail records, manual ACM certificate, and manual ACM DNS validation `CNAME` records must be removed before the first apply so CloudFormation does not hit duplicate-record conflicts. Because mail volume is tiny, deleting them immediately before approving the waiting CloudFormation `CREATE` change set keeps the mail gap to a few minutes.

> **Never delete the Route 53 hosted zone for `yepengfan.com`, and never delete its apex `NS` or `SOA` records.**

### Step 1: Record current manual values before deleting anything

Sign in with your local `obsidian-admin` SSO profile and save a backup outside this repository (for example, in `/tmp`):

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

Inspect `/tmp/yepengfan-route53-backup.json` and confirm you have recorded the existing `MX`, apex `TXT` (SPF), `_dmarc` `TXT` (DMARC), and ACM validation `CNAME` records.

### Step 2: Confirm the manual ACM certificate is unused

Find the ARN of the manually requested certificate for `yepengfan.com` / `*.yepengfan.com` in `/tmp/yepengfan-acm-list-backup.json` and inspect `InUseBy`:

```sh
MANUAL_CERT_ARN="<paste-manual-certificate-arn>"
aws acm describe-certificate \
  --region ap-southeast-2 \
  --certificate-arn "$MANUAL_CERT_ARN" \
  --profile obsidian-admin \
  --query 'Certificate.{Status:Status,DomainName:DomainName,SANs:SubjectAlternativeNames,InUseBy:InUseBy,ValidationOptions:DomainValidationOptions}'
```

Confirm `InUseBy` is `[]` (empty). If any AWS resource still references the manual certificate, detach or migrate it first. Note the exact `ResourceRecord.Name` and `ResourceRecord.Value` of each DNS validation `CNAME` listed under `ValidationOptions`.

### Step 3: Let CI create the `CREATE` change set before deleting manual records

To keep the mail gap to a few minutes:

1. Wait for the CI plan job on `main` to create the unexecuted CloudFormation `CREATE` change set (creating a change set does not touch Route 53 or ACM).
2. Review the plan summary and CloudFormation change set in `ap-southeast-2` to confirm it adds only the 3 `AWS::Route53::RecordSet` resources, 1 `AWS::CertificateManager::Certificate`, and 3 `AWS::SSM::Parameter` resources.
3. Leave the production approval waiting while you perform Step 4.

### Step 4: Delete the manual records and manual certificate

In the AWS Console (or with `--profile obsidian-admin`), delete **only** these manual resources:

1. **Route 53 -> Hosted zones -> `yepengfan.com`**:
   - Delete the manual apex `MX` record (`yepengfan.com`, type `MX`).
   - Delete the manual apex `TXT` record (`yepengfan.com`, type `TXT`, SPF).
   - Delete the manual `_dmarc.yepengfan.com` `TXT` record (DMARC).
   - Delete the manual ACM DNS validation `CNAME` record(s) (`_<hash>.yepengfan.com`, type `CNAME`) created for the manual certificate. Leaving them in place will conflict with the validation `CNAME` record(s) CloudFormation creates for the new CDK certificate.
   - **Double-check**: never delete the hosted zone itself, and never delete its apex `NS` or `SOA` records.
2. **AWS Certificate Manager (`ap-southeast-2`)**:
   - Delete the unused manual certificate (`$MANUAL_CERT_ARN`) after verifying `InUseBy` is empty.

### Step 5: Approve the apply immediately

Immediately approve the waiting production deployment in GitHub Actions so CloudFormation:

1. Enables termination protection on `InfraFoundation`.
2. Recreates the `MX`, SPF `TXT`, and DMARC `TXT` records.
3. Requests the new `yepengfan.com` + `*.yepengfan.com` ACM certificate, writes its DNS validation `CNAME` record(s) in Route 53, and waits for issuance (typically 1-3 minutes).
4. Writes `/foundation/hosted-zone-id`, `/foundation/hosted-zone-name`, and `/foundation/wildcard-cert-arn` to SSM Parameter Store.

## Post-deploy verification

Run these commands after the apply completes:

```sh
# 1. Verify public DNS records
dig +short MX yepengfan.com
# Expected:
# 10 mx1.improvmx.com.
# 20 mx2.improvmx.com.

dig +short TXT yepengfan.com
# Expected:
# "v=spf1 include:spf.improvmx.com include:_spf.google.com ~all"

dig +short TXT _dmarc.yepengfan.com
# Expected:
# "v=DMARC1; p=none"

# 2. Verify CloudFormation stack status and termination protection
aws cloudformation describe-stacks \
  --region ap-southeast-2 \
  --stack-name InfraFoundation \
  --profile obsidian-admin \
  --query 'Stacks[0].{Status:StackStatus,TerminationProtection:EnableTerminationProtection}'

# 3. Verify all three SSM parameters exist
aws ssm get-parameters \
  --region ap-southeast-2 \
  --names /foundation/hosted-zone-id /foundation/hosted-zone-name /foundation/wildcard-cert-arn \
  --profile obsidian-admin \
  --query 'Parameters[*].{Name:Name,Type:Type,Value:Value}'

# 4. Verify the ACM certificate is ISSUED for both apex and wildcard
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

Send a test email to an address on `yepengfan.com` to confirm ImprovMX forwarding works end-to-end.

## Recovery if a failed first deploy leaves RETAINed resources behind

Because the three DNS records and the ACM certificate have `RemovalPolicy.RETAIN` (`DeletionPolicy: Retain`) and `InfraFoundation` uses termination protection, a failed initial `CREATE` (for example, if a manual record or ACM validation `CNAME` was missed) can leave `InfraFoundation` in `ROLLBACK_COMPLETE` while retaining resources that already reached `CREATE_COMPLETE` before the failure.

Those retained records or validation `CNAME`s will block a retry until you clear the failed stack and the orphaned resources. To recover using your local `obsidian-admin` SSO profile:

1. **Inspect the failure cause**:

   ```sh
   aws cloudformation describe-stack-events \
     --region ap-southeast-2 \
     --stack-name InfraFoundation \
     --profile obsidian-admin \
     --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].[LogicalResourceId,ResourceType,ResourceStatusReason]' \
     --output table
   ```

2. **List resources that completed and were retained during rollback**:

   ```sh
   aws cloudformation describe-stack-resources \
     --region ap-southeast-2 \
     --stack-name InfraFoundation \
     --profile obsidian-admin \
     --query 'StackResources[*].[LogicalResourceId,ResourceType,PhysicalResourceId,ResourceStatus]' \
     --output table
   ```

3. **Disable termination protection and delete the failed `ROLLBACK_COMPLETE` stack**:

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

   Because of `DeletionPolicy: Retain`, deleting the stack removes only the failed CloudFormation stack shell, not the retained DNS records or certificate.

4. **Clean up the orphaned RETAINed resources before retrying**:
   - In **Route 53 (`yepengfan.com`)**: delete any orphaned `MX`, apex `TXT` (SPF), `_dmarc` `TXT`, or ACM validation `CNAME` records left behind by either the manual setup or the partial `CREATE` attempt. **Never delete the hosted zone or its `NS` and `SOA` records.**
   - In **ACM (`ap-southeast-2`)**: if the partial deploy left an orphaned certificate behind, confirm `InUseBy` is `[]` and delete it (`aws acm delete-certificate --region ap-southeast-2 --certificate-arn <arn> --profile obsidian-admin`).
   - In **SSM Parameter Store (`ap-southeast-2`)**: confirm `/foundation/hosted-zone-id`, `/foundation/hosted-zone-name`, and `/foundation/wildcard-cert-arn` are absent (SSM parameters do not use `RETAIN`, so rollback normally removes them).

5. **Retry the deployment**:
   - Re-run the plan/apply pipeline on `main` to generate a fresh `CREATE` change set, review it, and approve apply.

## Reading foundation parameters from other repositories

Downstream CDK stacks (such as `system-design-lab`) consume the foundation values from SSM Parameter Store instead of CloudFormation exports:

```ts
import * as ssm from 'aws-cdk-lib/aws-ssm';

const hostedZoneId = ssm.StringParameter.valueForStringParameter(this, '/foundation/hosted-zone-id');
const hostedZoneName = ssm.StringParameter.valueForStringParameter(this, '/foundation/hosted-zone-name');
const wildcardCertArn = ssm.StringParameter.valueForStringParameter(this, '/foundation/wildcard-cert-arn');
```
