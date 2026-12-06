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

Repeat the console review for any future trust template change. For rollout of independent approvals, let any apply already executing under the prior workflow finish before updating the trust stack. The new trust template adds conditional operations only on the AWS deployment lock object. CloudFormation uses the existing GitHub OIDC provider.

## GitHub repository setup

In **Settings > Environments**, create the following environments. Use **Selected branches and tags** to allow deployments only from the `main` branch.

| Environment | Required reviewers |
| --- | --- |
| `aws-production-plan` | None |
| `aws-production` | `yepengfan` |

Set `yepengfan` as the sole reviewer and disable administrator bypass on `aws-production`. Leave **Prevent self-review** unchecked if `yepengfan` can trigger deployments.

In **Settings > Secrets and variables > Actions > Secrets**, set the repository secrets `AWS_ACCOUNT_ID` to the account ID retrieved via SSO and `AWS_REGION` to `ap-southeast-2`.

Add `BUDGET_ALERT_EMAIL` as an environment secret in **aws-production-plan**. The first plan that includes alerts passes it to a CloudFormation `NoEcho` parameter. Later plans reuse the stored value. Treat CloudFormation diagnostics and SNS subscription details as private.

Use the immutable OIDC subject format with the prefix in [`config/github.json`](../config/github.json). The prefixed suffixes are `:environment:aws-production-plan` and `:environment:aws-production`. During migration each role also trusts its corresponding legacy suffix. See the [GitHub OIDC subject reference](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims).

## Migrate the AWS deployment environments

1. Leave the repository variable `AWS_PREFIXED_ENVIRONMENTS` unset. Pushes and ordinary manual runs continue using `production-plan` and `production`. Keep both legacy environments, their settings, and their secrets in place.
2. Create the prefixed pair using the setup above. Compare each new environment with its legacy counterpart, including the branch rule, reviewer, bypass and self-review settings, environment variables, and secret names. Use the original approved sources for any environment-level values, including `BUDGET_ALERT_EMAIL`. Repository secrets already apply to both pairs unless an environment overrides them. If a value cannot be recovered from its approved source, stop and have its owner restore it before proceeding. Never recover secret values from workflow logs or artifacts.
3. After the migration workflow is on `main`, review the validated trust template and update the trust stack using the console procedure above. The two OIDC role trust policies should each gain exactly one same-role subject while retaining the legacy subject. Expect in-place updates with the same audience, provider, role names, permissions, and stack outputs. Let any apply already executing finish first. Legacy jobs accept the exact pre-migration or dual-environment template while the prefixed jobs require the dual-environment template.
4. On the current `main` revision, run **Deploy AWS** manually with **Verify the prefixed AWS environments without applying the plan** selected. This dispatch supersedes any earlier AWS run or approval. Confirm **check-deployment-source**, **check-deployment-trust**, and **plan** succeed in the new environments. Inspect the plan summary, validate the change set and manifest if present, or confirm the no-change result. The verification run checks that the new plan environment supplies a valid recipient even if CloudFormation already has a stored value. Approve the **verify-apply-oidc** job in `aws-production` and verify its successful login summary. This job obtains a restricted session for the login check and never executes the plan. Record the run, revision, plan result, and both role logins in the migration record without secret values. If any of these checks fail, keep ordinary runs on the legacy pair.
5. After the verification run passes, let executing applies finish and cancel pending legacy approvals. Set the **repository** Actions variable `AWS_PREFIXED_ENVIRONMENTS` to `true`. Start a fresh ordinary **Deploy AWS** run on `main` to verify that it selects the new pair. Review any changes through the normal approval process. Keep the legacy environments and subjects during this cutover. If recovery is needed, let executing applies finish, cancel pending prefixed applies, unset the variable, and start a fresh run from `main`. After the cutover is accepted and rollback via the legacy pair is no longer needed, remove the legacy routing and subjects in a reviewed follow-up, update the trust stack, and remove the legacy environments.

## Review and approve a deployment

1. Open **Actions > Deploy AWS** after an AWS change reaches `main`, or select **Run workflow** on `main` for recovery. Both entry points validate the exact revision. Before AWS sign-in, **check-deployment-source** verifies the revision, deployment environments, and latest AWS deployment run. If **check-deployment-trust** confirms a template mismatch, the run reports **Deployment skipped** and links to the validated template. Plan and apply stop before package upload, change set creation, or production approval. Invalid inputs, AWS access errors, and templates that cannot be compared fail the run.
2. Review the plan in the run summary. It lists the change set name, resource actions, and manifest digest. Use the name to inspect the change set in the CloudFormation console. If the plan has no changes, the run ends without requesting approval.
3. In GitHub Actions, select **Review deployments**, choose the AWS apply environment for the run (`aws-production` after cutover), and approve. Apply rechecks the AWS inputs on `main` and verifies trust, the S3 package checksum and version, the manifest, and the native CloudFormation template before executing the reviewed change set. [Post-deploy checks and recovery](recovery.md)

The manifest is retained for seven days. If the revision is stale or the manifest has expired, start a fresh run on validated `main`. After the first successful budget deployment, confirm the SNS subscription from the recipient inbox. [SNS confirmation](../README.md#check-the-deployment-and-confirm-the-email)

An obsolete review can stay visible in GitHub. New AWS runs can plan and obtain separate approval while it waits. Clicking an old approval fails the source checks before AWS mutation. The AWS plan and approved apply take the same conditional S3 lock only while working with CloudFormation. If an apply is already executing, the next plan waits, then checks freshness and plans against the resulting stack. GCP-only and documentation-only commits leave an otherwise current AWS plan eligible.

CloudFormation names each change set for its run and attempt. Multiple pending change sets can coexist, and execution removes the other change sets for that stack. If an abandoned change set remains without a later execution, an AWS administrator can inspect and remove that specific obsolete set. If the deployment lock remains after a runner failure, an administrator must verify that its owning GitHub run and all CloudFormation operations are finished before conditionally deleting `locks/infra-foundation` by its current ETag. Start a fresh run to plan and approve the resulting state. [CloudFormation change set lifecycle](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-changesets.html)
