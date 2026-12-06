# Budget alerts deployment

Manually running **plan and apply** from `main` targets
`InfraFoundationBudgetAlerts`. Successful `validate` runs on pushes to `main`
still trigger the `InfraFoundation` deployment automatically.

## One-time AWS setup in the browser

1. Sign in to the billing AWS account as a human administrator who can create
   IAM roles and S3 buckets. Open **IAM > Identity providers**. Verify that
   `token.actions.githubusercontent.com` exists with audience `sts.amazonaws.com`.
   If absent, choose **Add provider > OpenID Connect**, enter
   `https://token.actions.githubusercontent.com` and audience `sts.amazonaws.com`,
   and choose **Add provider**. If it already exists without that audience, open
   the provider and add `sts.amazonaws.com` under **Audiences**.
2. From the repository's `main` branch, open [budget-deployment.json](../config/budget-deployment.json)
   and select **Download raw file**. In the AWS console switch to **Sydney
   (ap-southeast-2)**, then open **CloudFormation > Stacks > Create stack > With
   new resources (standard)**. Choose **Choose an existing template > Upload a
   template file > Choose file**, select the downloaded JSON, and choose **Next**.
3. Set the stack name to `InfraFoundationBudgetDeployment`. In **Configure stack
   options**, enable **Termination protection** and leave the CloudFormation
   service role unset to use the administrator's session. Acknowledge creation
   of IAM resources with custom names, review the resources, and submit. Expect
   three IAM roles, an evaluator permissions boundary, and a private versioned
   S3 bucket. Wait for `CREATE_COMPLETE`. Give S3 up to 15 minutes after first
   enabling versioning before starting the workflow. For a future bootstrap
   revision, use **Update** on this stack, upload the new template, review the
   changes and wait for `UPDATE_COMPLETE`.

If `InfraFoundationBudgetAlerts` was previously deployed from a terminal, review
the first `UPDATE` for the switch to the versioned package and evaluator
boundary. Keep the old Lambda package available for rollback. If CloudFormation
cannot restore that package or the old IAM role, an administrator can resume
rollback from the stack's **Stack actions > Continue update rollback** menu
with a role that can restore those resources.

The existing foundation OIDC roles cannot create or execute budget change sets.
The bootstrap adds separate budget roles with the same immutable repository and
environment subjects. The plan role creates budget change sets, can pass only
the budget execution role to CloudFormation, and can publish new content-addressed
packages to the dedicated bucket. Apply reads the reviewed change set and the
package and can execute budget change sets after production approval. The budget
execution role manages resources belonging to the budget stack. Some service
metadata reads are regional because their APIs do not support resource ARNs.
The Lambda evaluator role has a permissions boundary for the budget, state
table, log group and alert topic.

The budget change set acknowledges its evaluator IAM resources with
`CAPABILITY_NAMED_IAM`. CloudFormation accepts either capabilities or a resource
type list on that request. The budget workflow uses the narrowly scoped service
role and checks the change set against the synthesized template. [CreateChangeSet](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_CreateChangeSet.html)

## One-time GitHub setup in the browser

1. In **Settings > Environments**, verify the existing [`production-plan` and
   `production` environments](github-actions.md#github-repository-setup). Set
   each to **Selected branches and tags** with one **Branch** rule for `main`.
   On `production`, configure `yepengfan` as the sole required reviewer and
   disable administrator bypass. Leave **Prevent self-review** unchecked so
   that `yepengfan` can approve their own manually triggered deployment.
2. In **Settings > Secrets and variables > Actions > Secrets**, verify that
   repository secrets `AWS_ACCOUNT_ID` and `AWS_REGION` point to the bootstrapped
   account and `ap-southeast-2`.
3. In **Settings > Environments > production-plan > Environment secrets**, choose
   **Add environment secret**. Set the name to `BUDGET_ALERT_EMAIL` and the value
   to the recipient address. The first deployment supplies it through a
   CloudFormation `NoEcho` parameter. Updates reuse the previously deployed
   address. To change it, have an AWS administrator update the `BudgetAlertEmail`
   stack parameter using a reviewed change set in the private CloudFormation
   console, then confirm the new SNS subscription. Keep the secret current for
   future stack creation. AWS principals with access to the SNS subscription can
   see its endpoint.

## Plan, review, and deploy in the browser

1. After **Actions > validate** succeeds on the current push to `main`, open
   **Actions > plan and apply > Run workflow** and select branch `main`.
2. Accept the default renewal month `10` for the expected October renewal, or
   enter the UTC billing month as a number from `1` through `12`.
   To override the repository thresholds, paste one line of JSON in the
   **thresholds** field, for example
   `{"normalUsd":["2.25","3.75"],"renewalUsd":["24.40","29.95"]}`.
   Each pair must contain two positive USD strings in increasing order, with
   up to nine whole digits and two decimal places. Leave the field blank to use
   [`config/budget-alerts.json`](../config/budget-alerts.json). Repeat any
   overrides on later runs to keep them. Supply the recipient only through
   the environment secret.
3. Choose **Run workflow**, open that run, and read its summary. Check the
   month, both threshold pairs, the stack name and the change set name. In
   **AWS CloudFormation > Stacks > InfraFoundationBudgetAlerts > Change sets**,
   open the named change set to inspect its changes. The initial plan is a
   `CREATE` with the budget, SNS topic and subscription, evaluator, log group,
   state table, IAM resources and schedule. Later plans are `UPDATE` and require
   approval only when there are changes. The plan publishes the Lambda package
   and prepares the change set before requesting approval.
4. In the same GitHub run, choose **Review deployments**, select `production`,
   and choose **Approve and deploy**. Apply checks current `main`, the plan
   digest, the exact change set ARN and native template, and the versioned Lambda
   package before executing. Start a new run if `main` advanced or the plan
   expired. The plan artifact is available for seven days.

## Check the deployment and confirm the email

1. In **CloudFormation > InfraFoundationBudgetAlerts**, check **Stack info** for
   `CREATE_COMPLETE` or `UPDATE_COMPLETE` and termination protection enabled. If
   apply failed, inspect **Events** for the first failing resource before retrying.
   Keep stack diagnostics private because they may contain resource properties.
2. Open the **Resources** tab, follow the `AWS::SNS::Topic` link, and check
   **Subscriptions**. In the recipient inbox, open **AWS Notification -
   Subscription Confirmation** and choose **Confirm subscription**. Refresh the
   SNS page and verify the subscription is **Confirmed**. The evaluator checks
   every six hours and starts sending alerts once the subscription is confirmed.
