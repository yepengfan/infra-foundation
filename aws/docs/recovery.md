# Deployment recovery

Use the `ap-southeast-2` region for `InfraFoundation`, ACM, and SSM.

> **Never delete the `yepengfan.com` hosted zone, its apex `NS` or `SOA`
> records, the MX, SPF, or DMARC records, or the ACM validation CNAME.**
> Keep the validation CNAME in public DNS for [ACM renewal](https://docs.aws.amazon.com/acm/latest/userguide/dns-renewal-validation.html).

## After a deployment

- Check that the GitHub Actions apply job succeeded and CloudFormation shows
  `CREATE_COMPLETE` or `UPDATE_COMPLETE` with termination protection enabled.
- Compare public DNS with the [mail record configuration](../config/foundation.json).
  Check the apex MX and SPF records and the `_dmarc.yepengfan.com` TXT record.
  Send a test email to confirm ImprovMX forwarding.
- Verify the [three SSM parameters](../README.md#shared-parameters). In ACM,
  confirm that the certificate referenced by `/foundation/wildcard-cert-arn`
  is `ISSUED` and covers `yepengfan.com` and `*.yepengfan.com`.

## Failed update

Inspect the apply log and CloudFormation stack events to find the cause. Keep
the stack and its termination protection in place. If the stack is in
`UPDATE_ROLLBACK_FAILED`, fix the rollback error and use CloudFormation's
**Continue update rollback** action. Once the stack reaches
`UPDATE_ROLLBACK_COMPLETE`, verify DNS, the SSM parameters, and the certificate
before reviewing a fresh plan for the corrected `main` revision.
[CloudFormation rollback guide](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-continueupdaterollback.html)

## Failed `CREATE` in `ROLLBACK_COMPLETE`

Inspect the stack events and verify which resources remain in Route 53, ACM,
and SSM. Confirm that `InfraFoundation` is in `ROLLBACK_COMPLETE`, disable
termination protection on that failed stack if enabled, and delete the stack.
Wait for deletion to finish and verify that the protected DNS records remain.
After addressing the cause, dispatch **Deploy AWS** on `main` once **Validate
AWS** has succeeded for the current revision to generate a fresh plan.
[Deployment workflow](github-actions.md#review-and-approve-a-deployment)
