# First deployment cutover

Start this cutover once GitHub Actions can prepare and apply the stack. Remove the manual records immediately before approving the waiting CloudFormation `CREATE` change set to minimize the mail interruption. [CloudFormation change sets](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html)

> **Never delete the Route 53 hosted zone for `yepengfan.com`, and never delete its apex `NS` or `SOA` records.**

### 1. Record current manual values

Use your local `obsidian-admin` SSO profile to save a backup outside the repository.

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

Use the manual certificate ARN from `/tmp/yepengfan-acm-list-backup.json` to check `InUseBy`.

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

Let the CI plan job on `main` prepare an unexecuted `CREATE` change set. Review the planned additions and keep the apply job waiting for approval while you complete step 4.

### 4. Delete the manual resources

In the AWS console, open the `yepengfan.com` hosted zone in Route 53. Delete only these records.

- Manual apex `MX` record
- Manual apex `TXT` (SPF) record
- Manual `_dmarc.yepengfan.com` `TXT` record
- Each ACM DNS validation `CNAME` from step 2 (`_<hash>.yepengfan.com`)

Keep the hosted zone and its apex `NS` and `SOA` records. Then open ACM in
`ap-southeast-2` and delete the unused manual certificate (`$MANUAL_CERT_ARN`).

### 5. Approve apply immediately

Approve the waiting production deployment immediately. CloudFormation recreates the mail records, issues the DNS-validated certificate, and writes the three SSM parameters.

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

Check the DNS results against the configured MX, SPF, and DMARC values. Confirm the stack is `CREATE_COMPLETE` with termination protection enabled, all three SSM parameters are present, and ACM reports `ISSUED` for the apex and wildcard certificate. Then send a test email to an address on `yepengfan.com` to confirm ImprovMX forwarding. [Expected mail records](../config/foundation.json)

## Recover from a failed first deployment

Use these steps if the first deployment rolls back to `ROLLBACK_COMPLETE`. CloudFormation can retain mail records and the certificate created during the failed attempt. Leftover records can block a retry. [CloudFormation deletion policies](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-deletionpolicy.html)

1. **Inspect failed events and retained resources.**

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

2. **Disable termination protection if enabled, then delete the failed `ROLLBACK_COMPLETE` stack.**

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

3. **Delete orphaned resources from the failed attempt.**
   - **In Route 53**, remove any orphaned `MX`, apex `TXT` (SPF), `_dmarc` `TXT`, or ACM validation `CNAME` records. **Never delete the hosted zone or its `NS`/`SOA` records.**
   - **In ACM (`ap-southeast-2`)**, verify `InUseBy` is `[]` and delete any orphaned certificate from the failed attempt.
   - **In SSM (`ap-southeast-2`)**, confirm the three `/foundation/*` parameters are absent.

4. **Retry.** Re-run the plan/apply workflow on `main`, review the fresh `CREATE` change set, and approve apply.
