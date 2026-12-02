# First deployment cutover

Recover the failed stack using the steps below before requesting a fresh plan. Do not approve the `production` deployment until you have completed the DNS cutover in step 3. Remove the manual records immediately before approval to minimize the mail interruption.

> **Never delete the Route 53 hosted zone for `yepengfan.com`, and never delete its apex `NS` or `SOA` records.**

### 1. Back up the current DNS records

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
```

The manual ACM certificate is already gone. Identify the remaining ACM validation `CNAME` in the backup by its underscore-prefixed name and `acm-validations.aws.` target.

### 2. Wait for the CI `CREATE` change set

Let the CI plan job on `main` prepare an unexecuted `CREATE` change set. Review the planned additions and leave the apply job waiting while you complete step 3. [CloudFormation change sets](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html)

### 3. Delete the manual DNS records

In the AWS console, open the `yepengfan.com` hosted zone in Route 53. Delete only these records.

- Manual apex `MX` record
- Manual apex `TXT` (SPF) record
- Manual `_dmarc.yepengfan.com` `TXT` record
- The leftover ACM DNS validation `CNAME` identified in step 1

The mail records now use the same 300-second TTL as the manual records. CloudFormation may accept existing mail records whose properties match exactly. That behavior has yet to be verified for this stack. Use the deletion steps above for this cutover.

### 4. Approve apply immediately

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

The first `CREATE` rolled back to `ROLLBACK_COMPLETE`. ACM denied the certificate request, and CloudFormation rejected the existing mail records because their 300-second TTL differed from the template's 1800 seconds. Route 53 still has the manual mail records and the old validation CNAME. ACM has no certificate to delete.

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

3. **Update the deployed IAM trust stack.** Use the owner SSO procedure for an `UPDATE` to `InfraFoundationGitHubTrust`. The plan checks the deployed IAM template against the current source. [Trust stack instructions](github-actions.md#one-time-aws-setup)

4. **Run a fresh plan.** Re-run `validate` for the current push to `main` to trigger a new plan, or use a run already started by that push. Review the fresh `CREATE` change set and follow steps 1 through 4 above. Keep the manual DNS records in place until the apply job is waiting for approval.

If a later attempt creates resources before rolling back, check Route 53, ACM, and the three foundation SSM parameter names before retrying. CloudFormation can retain created DNS records and certificates. Remove only conflicting records during the next cutover and verify that any orphaned certificate is unused before deleting it. [CloudFormation deletion policies](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-deletionpolicy.html)
