import { fileURLToPath } from 'node:url';
import {
  CfnParameter, Duration, Stack,
  aws_budgets as budgets, aws_dynamodb as dynamodb, aws_events as events,
  aws_events_targets as targets, aws_iam as iam, aws_lambda as lambda,
  aws_logs as logs, aws_s3 as s3, aws_sns as sns,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import type { BudgetAlertsConfig } from './budget-alerts-config.js';
import { budgetAssetBucketName, budgetResources, evaluatorPermissions } from './budget-deployment.js';

export interface BudgetAlertsProps {
  config: BudgetAlertsConfig;
  renewalMonth?: string;
  deploymentAsset?: { key: string; version: string };
}

export class BudgetAlerts extends Construct {
  constructor(scope: Construct, id: string, props: BudgetAlertsProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const { deploymentAsset, config: { normalCents, renewalCents } } = props;
    const { names, arns } = budgetResources(stack.region, stack.account, stack.partition);

    const email = new CfnParameter(stack, 'BudgetAlertEmail', {
      type: 'String',
      noEcho: true,
      allowedPattern: '[^\\s@]+@[^\\s@]+\\.[^\\s@]+',
      description: 'Email address for actual-spend alerts. The recipient must confirm the SNS subscription.',
    });
    const renewalMonth = new CfnParameter(stack, 'DomainRenewalMonth', {
      type: 'String',
      default: props.renewalMonth ?? '10',
      allowedValues: Array.from({ length: 12 }, (_, index) => String(index + 1)),
      description: 'UTC billing month of the annual domain charge (1 = January, 12 = December).',
    });

    const budget = new budgets.CfnBudget(this, 'MonthlyActualSpend', {
      budget: {
        budgetName: names.budget,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: Math.max(normalCents[1], renewalCents[1]) / 100, unit: 'USD' },
        costTypes: {
          includeCredit: true,
          includeDiscount: true,
          includeOtherSubscription: true,
          includeRecurring: true,
          includeRefund: true,
          includeSubscription: true,
          includeSupport: true,
          includeTax: true,
          includeUpfront: true,
          useAmortized: false,
          useBlended: false,
        },
      },
    });

    const topic = new sns.Topic(this, 'SpendAlerts', { topicName: names.topic });
    new sns.CfnSubscription(this, 'Recipient', {
      protocol: 'email',
      endpoint: email.valueAsString,
      topicArn: topic.topicArn,
    });
    const sentAlerts = new dynamodb.Table(this, 'SentAlerts', {
      tableName: names.table,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      partitionKey: { name: 'alert', type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: 'expiresAt',
    });

    const code = deploymentAsset ? lambda.Code.fromBucket(
      s3.Bucket.fromBucketName(this, 'DeploymentAssets', budgetAssetBucketName(stack.account, stack.region)),
      deploymentAsset.key, deploymentAsset.version,
    ) : lambda.Code.fromAsset(fileURLToPath(new URL('../lambda/budget-alerts', import.meta.url)));
    const role = new iam.Role(this, 'EvaluatorRole', {
      roleName: names.role,
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      permissionsBoundary: iam.ManagedPolicy.fromManagedPolicyArn(this, 'EvaluatorBoundary', arns.boundary),
      inlinePolicies: { EvaluateSpend: new iam.PolicyDocument({ statements: evaluatorPermissions(arns) }) },
    });
    const evaluator = new lambda.Function(this, 'EvaluateSpend', {
      functionName: names.evaluator,
      role,
      runtime: lambda.Runtime.NODEJS_24_X,
      code,
      handler: 'index.handler',
      timeout: Duration.minutes(1),
      logGroup: new logs.LogGroup(this, 'EvaluatorLogs', { logGroupName: names.logs, retention: logs.RetentionDays.ONE_MONTH }),
      environment: {
        ACCOUNT_ID: stack.account,
        BUDGET_NAME: names.budget,
        RENEWAL_MONTH: renewalMonth.valueAsString,
        NORMAL_THRESHOLDS_CENTS: normalCents.join(','),
        RENEWAL_THRESHOLDS_CENTS: renewalCents.join(','),
        TOPIC_ARN: topic.topicArn,
        ALERT_TABLE_NAME: sentAlerts.tableName,
      },
    });
    evaluator.node.addDependency(budget);
    // The role's ARN already orders the function after its inline policy.
    evaluator.node.defaultChild?.node.removeDependency(role);

    new events.Rule(this, 'CheckSpendEverySixHours', {
      ruleName: names.rule,
      schedule: events.Schedule.rate(Duration.hours(6)),
      targets: [new targets.LambdaFunction(evaluator)],
    });
  }
}
