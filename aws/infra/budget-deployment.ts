import { aws_iam as iam } from 'aws-cdk-lib';

export function budgetAssetBucketName(account: string, region: string): string {
  return `infra-foundation-budget-${account}-${region}`;
}

export function budgetResources(region: string, account: string, partition: string) {
  const names = {
    budget: 'InfraFoundationMonthlyActualSpend',
    table: 'infra-foundation-budget-alerts',
    topic: 'infra-foundation-budget-alerts',
    logs: '/aws/lambda/infra-foundation-budget-evaluator',
    evaluator: 'infra-foundation-budget-evaluator',
    role: `infra-foundation-budget-${region}-runtime`,
    boundary: `infra-foundation-budget-${region}-evaluator`,
    rule: 'infra-foundation-budget-check-spend',
  };
  const arn = (service: string, resource: string) => `arn:${partition}:${service}:${region}:${account}:${resource}`;
  const arns = {
    budget: `arn:${partition}:budgets::${account}:budget/${names.budget}`,
    table: arn('dynamodb', `table/${names.table}`),
    topic: arn('sns', names.topic),
    logs: arn('logs', `log-group:${names.logs}`),
    evaluator: arn('lambda', `function:${names.evaluator}`),
    role: `arn:${partition}:iam::${account}:role/${names.role}`,
    boundary: `arn:${partition}:iam::${account}:policy/${names.boundary}`,
    rule: arn('events', `rule/${names.rule}`),
  };
  return { names, arns };
}

type BudgetArns = ReturnType<typeof budgetResources>['arns'];

export function evaluatorPermissions(arns: BudgetArns): iam.PolicyStatement[] {
  return [
    new iam.PolicyStatement({ actions: ['budgets:ViewBudget'], resources: [arns.budget] }),
    new iam.PolicyStatement({ actions: ['dynamodb:GetItem', 'dynamodb:PutItem'], resources: [arns.table] }),
    new iam.PolicyStatement({ actions: ['sns:ListSubscriptionsByTopic', 'sns:Publish'], resources: [arns.topic] }),
    new iam.PolicyStatement({
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [`${arns.logs}:log-stream:*`],
    }),
  ];
}

export function budgetExecutionPermissions(
  arns: BudgetArns, account: string, region: string, partition: string,
): iam.PolicyStatement[] {
  return [
    new iam.PolicyStatement({
      actions: ['budgets:ModifyBudget', 'budgets:ViewBudget', 'budgets:ListTagsForResource', 'budgets:TagResource', 'budgets:UntagResource'],
      resources: [arns.budget],
    }),
    new iam.PolicyStatement({
      actions: ['billing:GetBillingViewData'],
      resources: [`arn:${partition}:billing::${account}:billingview/*`],
    }),
    new iam.PolicyStatement({
      actions: [
        'dynamodb:CreateTable', 'dynamodb:DeleteTable', 'dynamodb:DescribeTable',
        'dynamodb:DescribeContinuousBackups', 'dynamodb:DescribeContributorInsights',
        'dynamodb:DescribeKinesisStreamingDestination',
        'dynamodb:DescribeTimeToLive', 'dynamodb:GetResourcePolicy', 'dynamodb:ListTagsOfResource',
        'dynamodb:TagResource', 'dynamodb:UntagResource', 'dynamodb:UpdateTable',
        'dynamodb:UpdateContinuousBackups', 'dynamodb:UpdateContributorInsights', 'dynamodb:UpdateTimeToLive',
      ],
      resources: [arns.table],
    }),
    new iam.PolicyStatement({
      actions: [
        'sns:CreateTopic', 'sns:DeleteTopic', 'sns:GetTopicAttributes', 'sns:GetDataProtectionPolicy',
        'sns:SetTopicAttributes', 'sns:ListTagsForResource', 'sns:TagResource', 'sns:UntagResource',
        'sns:GetSubscriptionAttributes', 'sns:SetSubscriptionAttributes', 'sns:Unsubscribe',
      ],
      resources: [arns.topic],
    }),
    new iam.PolicyStatement({
      actions: ['sns:Subscribe'],
      resources: [arns.topic],
      conditions: { StringEquals: { 'sns:Protocol': 'email' } },
    }),
    new iam.PolicyStatement({
      actions: ['logs:DescribeLogGroups', 'logs:DescribeIndexPolicies', 'logs:DescribeResourcePolicies'],
      resources: ['*'],
      conditions: { StringEquals: { 'aws:RequestedRegion': region } },
    }),
    new iam.PolicyStatement({
      actions: [
        'logs:CreateLogGroup', 'logs:DeleteLogGroup', 'logs:PutRetentionPolicy',
        'logs:DeleteRetentionPolicy', 'logs:GetDataProtectionPolicy',
        'logs:ListTagsForResource', 'logs:TagResource', 'logs:UntagResource',
      ],
      resources: [arns.logs],
    }),
    new iam.PolicyStatement({
      actions: [
        'lambda:CreateFunction', 'lambda:DeleteFunction', 'lambda:GetFunction',
        'lambda:UpdateFunctionCode', 'lambda:UpdateFunctionConfiguration',
        'lambda:GetFunctionCodeSigningConfig', 'lambda:GetFunctionRecursionConfig',
        'lambda:GetFunctionScalingConfig', 'lambda:GetRuntimeManagementConfig',
        'lambda:ListTags', 'lambda:TagResource', 'lambda:UntagResource', 'lambda:GetPolicy', 'lambda:RemovePermission',
      ],
      resources: [arns.evaluator],
    }),
    new iam.PolicyStatement({
      actions: ['lambda:AddPermission'],
      resources: [arns.evaluator],
      conditions: { StringEquals: { 'lambda:Principal': 'events.amazonaws.com' } },
    }),
    new iam.PolicyStatement({
      actions: [
        'events:PutRule', 'events:DescribeRule', 'events:ListTargetsByRule',
        'events:ListTagsForResource', 'events:TagResource', 'events:UntagResource',
        'events:RemoveTargets', 'events:DeleteRule',
      ],
      resources: [arns.rule],
    }),
    new iam.PolicyStatement({
      actions: ['events:PutTargets'],
      resources: [arns.rule],
      conditions: {
        'ForAllValues:ArnEquals': { 'events:TargetArn': arns.evaluator },
        Null: { 'events:TargetArn': 'false' },
      },
    }),
    new iam.PolicyStatement({
      actions: ['iam:CreateRole', 'iam:PutRolePermissionsBoundary'],
      resources: [arns.role],
      conditions: { ArnEquals: { 'iam:PermissionsBoundary': arns.boundary } },
    }),
    new iam.PolicyStatement({
      actions: [
        'iam:GetRole', 'iam:DeleteRole', 'iam:GetRolePolicy', 'iam:ListRolePolicies',
        'iam:ListAttachedRolePolicies', 'iam:PutRolePolicy', 'iam:DeleteRolePolicy',
        'iam:TagRole', 'iam:UntagRole', 'iam:UpdateAssumeRolePolicy', 'iam:UpdateRole',
        'iam:UpdateRoleDescription',
      ],
      resources: [arns.role],
    }),
    new iam.PolicyStatement({
      actions: ['iam:PassRole'],
      resources: [arns.role],
      conditions: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
    }),
  ];
}
