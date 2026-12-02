# GitHub Actions deployment permissions

`InfraFoundationGitHubTrust` grants GitHub Actions access to the existing AWS OIDC provider. The **plan** role creates unexecuted change sets for `InfraFoundation` using the dedicated CloudFormation execution role. The **apply** role inspects and executes those change sets and sets termination protection. The deployment workflow will be added separately.

Both roles require the immutable subject for `yepengfan/infra-foundation` and their exact GitHub environment. They obtain the hosted zone ID from the trust stack's `HostedZoneId` output. Plan can also read the trust stack template so CI can verify the deployed permissions match the source.

CloudFormation can manage the apex MX and SPF, the DMARC TXT, and the apex ACM validation CNAME in the existing hosted zone. It can request public DNS-validated certificates for `yepengfan.com` and `*.yepengfan.com` in the target region and manage certificates tagged `infra-foundation:stack=InfraFoundation`. The deployment follow-up must add that tag to the foundation certificate before the first plan. Parameter Store permissions target only `/foundation/hosted-zone-id`, `/foundation/hosted-zone-name`, and `/foundation/wildcard-cert-arn`.

## One-time AWS setup

Run these commands from a reviewed checkout with Node 22 and the AWS CLI. Use the `obsidian-admin` SSO profile to create and review the trust stack change set.

```sh
aws sso login --profile obsidian-admin
export AWS_PROFILE=obsidian-admin
export AWS_REGION=ap-southeast-2
AWS_ACCOUNT_ID=$(aws sts get-caller-identity --profile obsidian-admin --query Account --output text)
export AWS_ACCOUNT_ID
npm ci

aws iam get-open-id-connect-provider \
  --open-id-connect-provider-arn "arn:aws:iam::${AWS_ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com" \
  --query "contains(ClientIDList, 'sts.amazonaws.com')" \
  --profile obsidian-admin
```

Confirm the provider check returns `true`. The next command looks up the existing public hosted zone and caches its ID in gitignored `cdk.context.json`. Keep that file and the synthesized template local.

```sh
trust_output=$(mktemp -d)
npx --no-install cdk synth InfraFoundationGitHubTrust \
  --app 'npx --no-install tsx bin/github.ts' \
  --output "$trust_output" \
  --profile obsidian-admin \
  --quiet

trust_template="$trust_output/InfraFoundationGitHubTrust.template.json"
trust_change_set="infra-foundation-trust-$(git rev-parse --short=12 HEAD)"

aws cloudformation create-change-set \
  --stack-name InfraFoundationGitHubTrust \
  --change-set-name "$trust_change_set" \
  --change-set-type CREATE \
  --capabilities CAPABILITY_NAMED_IAM \
  --template-body "file://$trust_template" \
  --region "$AWS_REGION" \
  --profile obsidian-admin

aws cloudformation wait change-set-create-complete \
  --stack-name InfraFoundationGitHubTrust \
  --change-set-name "$trust_change_set" \
  --region "$AWS_REGION" \
  --profile obsidian-admin

aws cloudformation describe-change-set \
  --stack-name InfraFoundationGitHubTrust \
  --change-set-name "$trust_change_set" \
  --region "$AWS_REGION" \
  --profile obsidian-admin
```

Review the synthesized template and change set before executing. Expect three IAM roles with inline policies and a reference to the existing OIDC provider.

```sh
aws cloudformation execute-change-set \
  --stack-name InfraFoundationGitHubTrust \
  --change-set-name "$trust_change_set" \
  --region "$AWS_REGION" \
  --profile obsidian-admin

aws cloudformation wait stack-create-complete \
  --stack-name InfraFoundationGitHubTrust \
  --region "$AWS_REGION" \
  --profile obsidian-admin

aws cloudformation update-termination-protection \
  --stack-name InfraFoundationGitHubTrust \
  --enable-termination-protection \
  --region "$AWS_REGION" \
  --profile obsidian-admin
```

For future permission changes, repeat with `--change-set-type UPDATE` and the `stack-update-complete` waiter. Apply those changes through the same owner SSO procedure.

## GitHub repository setup

In **Settings > Environments**, create the following environments. Use **Selected branches and tags** to allow deployments only from the `main` branch.

| Environment | Required reviewers |
| --- | --- |
| `production-plan` | None |
| `production` | `yepengfan` |

Disable administrator bypass on `production`. Leave **Prevent self-review** unchecked if `yepengfan` is the sole reviewer and can trigger deployments.

In **Settings > Secrets and variables > Actions > Secrets**, set the repository secrets `AWS_ACCOUNT_ID` to the account ID retrieved via SSO and `AWS_REGION` to `ap-southeast-2`.

Use GitHub's default immutable OIDC subject format with the prefix in `config/github.json`. The two expected suffixes are `:environment:production-plan` and `:environment:production`. See the [GitHub OIDC subject reference](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims).
