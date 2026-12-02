# First deployment cutover

Back up DNS before approving the first `CREATE`. Leave the existing mail records and ACM validation CNAME in place for this attempt. The mail record values and 300-second TTL now match the template. CloudFormation may accept matching records, but that behavior has yet to be verified for this stack. The manual ACM certificate has already been deleted.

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

### 2. Review and approve the CI `CREATE` change set

If an earlier attempt left `InfraFoundation` in `ROLLBACK_COMPLETE`, [clear the failed stack](#recover-from-a-failed-create) before requesting a new plan.

Update the deployed `InfraFoundationGitHubTrust` stack before the plan runs. If you need a fresh plan, re-run `validate` for the current push to `main` after the trust stack is current. Review the planned additions, then approve the waiting `production` deployment with the records in place once the backup is saved. [Trust stack instructions](github-actions.md#one-time-aws-setup)

### 3. Check the result

Check the apply job and CloudFormation stack events. If CloudFormation rejects an existing DNS record, verify that it is still present after rollback and follow the deletion fallback below. On success, verify the DNS records, termination protection, SSM parameters, and certificate.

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

## Recover from a failed CREATE

Inspect the failed stack events and any resources left in Route 53, ACM, and SSM. CloudFormation can retain DNS records and certificates after rollback. Verify that an orphaned certificate is unused before deleting it. [CloudFormation deletion policies](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-attribute-deletionpolicy.html)

After `InfraFoundation` reaches `ROLLBACK_COMPLETE`, disable its termination protection if enabled, delete the failed stack, and wait for deletion. Return to step 2 to check the trust stack and request a fresh plan.

### Deletion fallback for an existing DNS record conflict

Use this fallback only if the stack events show that CloudFormation rejected an existing DNS record. Wait for the new `CREATE` plan and review it. In the `yepengfan.com` hosted zone, remove these records if still present immediately before approving apply.

- The apex `MX` record and apex SPF `TXT` record
- The `_dmarc.yepengfan.com` `TXT` record
- The leftover ACM validation `CNAME` with an underscore-prefixed name and an `acm-validations.aws.` target, identified in the DNS backup

Approve the waiting deployment immediately to minimize the mail interruption. Repeat the checks in step 3.
