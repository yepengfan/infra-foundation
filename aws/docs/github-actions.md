# GitHub Actions deployment permissions

`InfraFoundationGitHubTrust` grants GitHub Actions access to the existing AWS OIDC provider. The **plan** role creates unexecuted change sets for `InfraFoundation` using the dedicated CloudFormation execution role. The **apply** role inspects and executes those change sets and sets termination protection.

Both roles require the immutable subject for `yepengfan/infra-foundation` and their exact GitHub environment. The jobs obtain the hosted zone ID from the trust stack's `HostedZoneId` output. The **check-deployment-trust** job uses the existing plan role with a session policy limited to reading that stack and its template. Plan and apply independently recheck the deployed template against the reviewed source before using deployment assets.

CloudFormation can manage the apex MX and SPF, the DMARC TXT, and the apex ACM validation CNAME in the existing hosted zone. It can request public DNS-validated certificates for `yepengfan.com` and `*.yepengfan.com` in the target region. ACM assigns the certificate ARN during creation and exposes no domain filter for certificate reads or tagging. The role can read metadata and tags and apply the foundation and CloudFormation tags to certificates in the account and region that have no conflicting foundation owner tag. Certificate option updates and tag removal require the foundation owner tag. An operator handles any deletion of a retained certificate. [ACM IAM actions](https://docs.aws.amazon.com/service-authorization/latest/reference/list_acm.html)

Parameter Store permissions target only `/foundation/hosted-zone-id`, `/foundation/hosted-zone-name`, and `/foundation/wildcard-cert-arn`.

The trust stack also owns the private, versioned S3 bucket for deployment packages and the Lambda runtime permissions boundary. Plan can upload a new checksum-addressed ZIP with a conditional write. Apply can verify the upload. The CloudFormation role can read the pinned object version and manage the named budget resources in InfraFoundation. Its IAM writes target only the evaluator role, role creation requires the boundary, and passing that role is limited to Lambda. The evaluator can only read budget data, deduplicate alerts, publish to its topic, and write to its log streams.

The workflow acknowledges named IAM because the evaluator role is part of InfraFoundation. CloudFormation accepts IAM capabilities or a ResourceTypes list on a change set. Both jobs instead validate the native resource type allowlist from the synthesized template, while IAM restricts the stack, change set names, execution role, and service permissions. [CloudFormation API](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_CreateChangeSet.html)

## Update the trust stack in the AWS Console

For the first consolidated budget deployment, confirm the earlier opt-in `InfraFoundationBudgetDeployment` and `InfraFoundationBudgetAlerts` stacks are absent in the CloudFormation console. If either exists, pause for a migration plan before applying the update. The named monthly budget can belong to only one stack.

1. Use the artifact link in the **Deploy AWS** summary. The **Deploy AWS** run validates the reviewed commit on **main** and attaches **InfraFoundationGitHubTrust-template**. Download and unzip it. It contains the CDK-synthesized JSON for ap-southeast-2 and uses the AWS account of the selected stack. The same artifact is available on the PR's Validate AWS run for review.
2. Sign in to the AWS Console as a human administrator and select **Asia Pacific (Sydney)**. Open **CloudFormation > Stacks > InfraFoundationGitHubTrust > Outputs** and copy the current **HostedZoneId** privately.
3. Create an **update change set** on that existing stack. Select **Replace current template**, upload `InfraFoundationGitHubTrust.template.json`, and use the copied **HostedZoneId** as **ExistingHostedZoneId**. Acknowledge the named IAM resources. Use the existing administrative deployment authority for this update.
4. Inspect the change set against the reviewed template. For the consolidated budget rollout, expect in-place policy changes to the three named roles and additions for the deployment bucket, its TLS policy, and the evaluator boundary. Stop if any existing role shows removal or replacement. Execute the change set and wait for **UPDATE_COMPLETE**. Verify the four existing outputs, including **HostedZoneId**, and confirm termination protection is enabled.
5. Set the recipient secret described below before the first budget deployment. In GitHub, use **Re-run all jobs** on the **Deploy AWS** run for the current main revision, or start a new **Deploy AWS** run on **main**.

Repeat the console review for future trust template changes. Let any executing AWS apply finish before updating the trust stack. CloudFormation uses the existing GitHub OIDC provider.

## GitHub repository setup

In **Settings > Environments**, create the following environments. Use **Selected branches and tags** to allow deployments only from the `main` branch.

| Environment | Required reviewers |
| --- | --- |
| `aws-production-plan` | None |
| `aws-production` | `yepengfan` |

Set `yepengfan` as the sole reviewer and disable administrator bypass on `aws-production`. Leave **Prevent self-review** unchecked if `yepengfan` can trigger deployments.

In **Settings > Secrets and variables > Actions > Secrets**, set the repository secrets `AWS_ACCOUNT_ID` to the account ID retrieved via SSO and `AWS_REGION` to `ap-southeast-2`.

Add `BUDGET_ALERT_EMAIL` as an environment secret in **aws-production-plan**. The first plan that includes alerts passes it to a CloudFormation `NoEcho` parameter. Later plans reuse the stored value. Treat CloudFormation diagnostics and SNS subscription details as private.

Use the immutable OIDC subject format with the prefix in [`config/github.json`](../config/github.json). The plan role trusts the exact suffix `:environment:aws-production-plan` and the apply role trusts `:environment:aws-production`. See the [GitHub OIDC subject reference](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims).

## Retire the legacy AWS deployment environments

1. Before merging the retirement, let any executing AWS apply finish. Cancel pending approvals and other in-flight **Deploy AWS** runs for earlier revisions. Keep the legacy environments and repository variable in place until the trust update and fresh plan succeed.
2. After the retirement reaches `main`, **Deploy AWS** reports **Deployment skipped** until the deployed trust template matches that revision. Use the validated trust template to prepare an update change set for `InfraFoundationGitHubTrust` using the console procedure above. Review that it modifies only the plan and apply role trust policies in place and removes only the subjects for `production-plan` and `production`. Confirm the prefixed subjects, audience, provider, role names, permissions, and stack outputs are preserved before executing the approved change set.
3. After the trust update completes, start a fresh **Deploy AWS** run on `main`. Check that the run signs in and plans through `aws-production-plan`. If there are changes, confirm apply waits for the owner in `aws-production` and review the plan before approving it through the normal deployment procedure. Once the prefixed path is confirmed, remove the unused `AWS_PREFIXED_ENVIRONMENTS` repository variable and the legacy `production-plan` and `production` environments.

## Review and approve a deployment

1. Open **Actions > Deploy AWS** after an AWS change reaches `main`, or select **Run workflow** on `main` for recovery. Both entry points validate the exact revision. Before AWS sign-in, **check-deployment-source** verifies the revision, deployment environments, and latest AWS deployment run. If **check-deployment-trust** confirms a template mismatch, the run reports **Deployment skipped** and links to the validated template. Plan and apply stop before package upload, change set creation, or production approval. Invalid inputs, AWS access errors, and templates that cannot be compared fail the run.
2. Review the plan in the run summary. It lists the change set name, resource actions, and manifest digest. Use the name to inspect the change set in the CloudFormation console. If the plan has no changes, the run ends without requesting approval.
3. In GitHub Actions, select **Review deployments**, choose `aws-production`, and approve. Apply rechecks the AWS inputs on `main` and verifies trust, the S3 package checksum and version, the manifest, and the native CloudFormation template before executing the reviewed change set. [Post-deploy checks and recovery](recovery.md)

The manifest is retained for seven days. If the revision is stale or the manifest has expired, start a fresh run on validated `main`. After the first successful budget deployment, confirm the SNS subscription from the recipient inbox. [SNS confirmation](../README.md#check-the-deployment-and-confirm-the-email)

An obsolete review can stay visible in GitHub. New AWS runs can plan and obtain separate approval while it waits. Clicking an old approval fails the source checks before AWS mutation. The AWS plan and approved apply take the same conditional S3 lock only while working with CloudFormation. If an apply is already executing, the next plan waits, then checks freshness and plans against the resulting stack. GCP-only and documentation-only commits leave an otherwise current AWS plan eligible.

CloudFormation names each change set for its run and attempt. Multiple pending change sets can coexist, and execution removes the other change sets for that stack. If an abandoned change set remains without a later execution, an AWS administrator can inspect and remove that specific obsolete set. If the deployment lock remains after a runner failure, an administrator must verify that its owning GitHub run and all CloudFormation operations are finished before conditionally deleting `locks/infra-foundation` by its current ETag. Start a fresh run to plan and approve the resulting state. [CloudFormation change set lifecycle](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html)
