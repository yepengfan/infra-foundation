# GitHub Actions deployment permissions

`InfraFoundationGitHubTrust` grants GitHub Actions access to the existing AWS OIDC provider. The **plan** role creates unexecuted change sets for `InfraFoundation` using the dedicated CloudFormation execution role. The **apply** role inspects and executes those change sets and sets termination protection.

Both roles require the immutable subject for `yepengfan/infra-foundation` and their exact GitHub environment. The jobs obtain the hosted zone ID from the trust stack's `HostedZoneId` output. The **check-deployment-trust** job uses the existing plan role with a session policy limited to reading that stack and its template. Plan and apply independently recheck the deployed template against the reviewed source before using deployment assets.

CloudFormation can manage the apex MX and SPF, the DMARC TXT, and the apex ACM validation CNAME in the existing hosted zone. It can request public DNS-validated certificates for `yepengfan.com` and `*.yepengfan.com` in the target region. ACM assigns the certificate ARN during creation and exposes no domain filter for certificate reads or tagging. The role can read metadata and tags and apply the foundation and CloudFormation tags to certificates in the account and region that have no conflicting foundation owner tag. Certificate option updates and tag removal require the foundation owner tag. An operator handles any deletion of a retained certificate. [ACM IAM actions](https://docs.aws.amazon.com/service-authorization/latest/reference/list_acm.html)

Parameter Store permissions target only `/foundation/hosted-zone-id`, `/foundation/hosted-zone-name`, and `/foundation/wildcard-cert-arn`.

The trust stack also owns the private, versioned S3 bucket for deployment packages and the Lambda runtime permissions boundary. Plan can upload a new checksum-addressed ZIP with a conditional write. Apply can verify the upload. The CloudFormation role can read the pinned object version and manage the named budget resources in InfraFoundation. Its IAM writes target only the evaluator role, role creation requires the boundary, and passing that role is limited to Lambda. The evaluator can only read budget data, deduplicate alerts, publish to its topic, and write to its log streams.

The workflow acknowledges named IAM because the evaluator role is part of InfraFoundation. CloudFormation accepts IAM capabilities or a ResourceTypes list on a change set. Both jobs instead validate the native resource type allowlist from the synthesized template, while IAM restricts the stack, change set names, execution role, and service permissions. [CloudFormation API](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_CreateChangeSet.html)

## Update the trust stack in the AWS Console

For the first consolidated budget deployment, confirm the earlier opt-in `InfraFoundationBudgetDeployment` and `InfraFoundationBudgetAlerts` stacks are absent in the CloudFormation console. If either exists, pause for a migration plan before applying the update. The named monthly budget can belong to only one stack.

1. Use the artifact link in the **Deploy AWS** summary. It points to the **Validate AWS** run for an automatic deployment or to the manual **Deploy AWS** run that validated the reviewed commit on **main**. Download the **InfraFoundationGitHubTrust-template** artifact and unzip it. It contains the CDK-synthesized JSON for ap-southeast-2 and uses the AWS account of the selected stack. The same artifact is available on the PR's Validate AWS run for review.
2. Sign in to the AWS Console as a human administrator and select **Asia Pacific (Sydney)**. Open **CloudFormation > Stacks > InfraFoundationGitHubTrust > Outputs** and copy the current **HostedZoneId** privately.
3. Create an **update change set** on that existing stack. Select **Replace current template**, upload `InfraFoundationGitHubTrust.template.json`, and use the copied **HostedZoneId** as **ExistingHostedZoneId**. Acknowledge the named IAM resources. Use the existing administrative deployment authority for this update.
4. Inspect the change set against the reviewed template. For the consolidated budget rollout, expect in-place policy changes to the three named roles and additions for the deployment bucket, its TLS policy, and the evaluator boundary. Stop if any existing role shows removal or replacement. Execute the change set and wait for **UPDATE_COMPLETE**. Verify the four existing outputs, including **HostedZoneId**, and confirm termination protection is enabled.
5. Set the recipient secret described below before the first budget deployment. In GitHub, use **Re-run all jobs** on the **Deploy AWS** run for the current main revision, or start a new **Deploy AWS** run on **main**.

Repeat the console review for any future trust template change. CloudFormation uses the existing GitHub OIDC provider.

## GitHub repository setup

In **Settings > Environments**, create the following environments. Use **Selected branches and tags** to allow deployments only from the `main` branch.

| Environment | Required reviewers |
| --- | --- |
| `production-plan` | None |
| `production` | `yepengfan` |

Set `yepengfan` as the sole reviewer and disable administrator bypass on `production`. Leave **Prevent self-review** unchecked if `yepengfan` can trigger deployments.

In **Settings > Secrets and variables > Actions > Secrets**, set the repository secrets `AWS_ACCOUNT_ID` to the account ID retrieved via SSO and `AWS_REGION` to `ap-southeast-2`.

Add `BUDGET_ALERT_EMAIL` as an environment secret in **production-plan** before the first foundation plan that includes alerts. The first plan passes it to a CloudFormation `NoEcho` parameter. Later plans reuse the stored value. Treat CloudFormation diagnostics and SNS subscription details as private.

Use GitHub's default immutable OIDC subject format with the prefix in [`config/github.json`](../config/github.json). The two expected suffixes are `:environment:production-plan` and `:environment:production`. See the [GitHub OIDC subject reference](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims).

## Review and approve a deployment

1. Open **Actions > Deploy AWS** after **Validate AWS** succeeds on a push to `main`. Automatic runs start AWS deployment jobs only when the full push changes `aws/`, `validate-aws.yml`, or `deploy-aws.yml`. For a manual deployment, select **Run workflow** on `main`. The run first validates the dispatched revision. Before AWS sign-in, **check-deployment-source** checks both environments and the current revision. If **check-deployment-trust** confirms a trust template mismatch, the run summary reports **Deployment skipped** and links to the run that produced the validation template and the instructions above. Plan and apply are skipped before a package upload, change set creation, or production approval. Invalid inputs, AWS access errors, and templates that cannot be compared fail the run.
2. Review the plan in the run summary. It lists the change set name, resource actions, and manifest digest. Use the name to inspect the change set in the CloudFormation console. If the plan has no changes, the run ends without requesting approval.
3. In GitHub Actions, select **Review deployments**, choose `production`, and approve. Apply rechecks `main` and verifies trust, the S3 package checksum and version, the manifest, and the native CloudFormation template before executing the reviewed change set. [Post-deploy checks and recovery](recovery.md)

The manifest is retained for seven days. If the revision is stale or the manifest has expired, start a fresh run on validated `main`. After the first successful budget deployment, confirm the SNS subscription from the recipient inbox. [SNS confirmation](../README.md#check-the-deployment-and-confirm-the-email)

If a push without AWS changes advances `main` while an earlier AWS deployment is pending, that deployment can become stale. Dispatch **Deploy AWS** from the new head to validate it and deploy the pending AWS changes.
