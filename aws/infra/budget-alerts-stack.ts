import { fileURLToPath } from 'node:url';
import {
  ArnFormat, CfnParameter, DefaultStackSynthesizer, Duration, Stack, type StackProps,
  aws_budgets as budgets, aws_dynamodb as dynamodb, aws_events as events,
  aws_events_targets as targets, aws_iam as iam, aws_lambda as lambda,
  aws_logs as logs, aws_s3 as s3, aws_sns as sns,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import type { BudgetAlertsConfig } from './budget-alerts-config.js';

const budgetName = 'InfraFoundationMonthlyActualSpend';

interface BudgetAlertsStackProps extends StackProps {
  config: BudgetAlertsConfig;
  renewalMonth?: string;
  deploymentAsset?: { bucket: string; key: string; version: string; permissionsBoundaryArn: string };
}

export class BudgetAlertsStack extends Stack {
  constructor(scope: Construct, id: string, props: BudgetAlertsStackProps) {
    const { deploymentAsset } = props;
    super(scope, id, deploymentAsset ? {
      ...props,
      synthesizer: new DefaultStackSynthesizer({ generateBootstrapVersionRule: false }),
    } : props);
    const { normalCents, renewalCents } = props.config;

    const email = new CfnParameter(this, 'BudgetAlertEmail', {
      type: 'String',
      noEcho: true,
      allowedPattern: '[^\\s@]+@[^\\s@]+\\.[^\\s@]+',
      description: 'Email address for actual-spend alerts. The recipient must confirm the SNS subscription.',
    });
    const renewalMonth = new CfnParameter(this, 'DomainRenewalMonth', {
      type: 'String',
      default: props.renewalMonth ?? '10',
      allowedValues: Array.from({ length: 12 }, (_, index) => String(index + 1)),
      description: 'UTC billing month of the annual domain charge (1 = January, 12 = December).',
    });

    const budget = new budgets.CfnBudget(this, 'MonthlyActualSpend', {
      budget: {
        budgetName,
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

    const topic = new sns.Topic(this, 'SpendAlerts');
    new sns.CfnSubscription(this, 'Recipient', {
      protocol: 'email',
      endpoint: email.valueAsString,
      topicArn: topic.topicArn,
    });
    const sentAlerts = new dynamodb.TableV2(this, 'SentAlerts', {
      partitionKey: { name: 'alert', type: dynamodb.AttributeType.STRING },
      timeToLiveAttribute: 'expiresAt',
    });

    const code = deploymentAsset ? lambda.Code.fromBucket(
      s3.Bucket.fromBucketName(this, 'DeploymentAssets', deploymentAsset.bucket), deploymentAsset.key, deploymentAsset.version,
    ) : lambda.Code.fromAsset(fileURLToPath(new URL('../lambda/budget-alerts', import.meta.url)));
    const evaluator = new lambda.Function(this, 'EvaluateSpend', {
      runtime: lambda.Runtime.NODEJS_24_X,
      code,
      handler: 'index.handler',
      timeout: Duration.minutes(1),
      logGroup: new logs.LogGroup(this, 'EvaluatorLogs', { retention: logs.RetentionDays.ONE_MONTH }),
      environment: {
        ACCOUNT_ID: this.account,
        BUDGET_NAME: budgetName,
        RENEWAL_MONTH: renewalMonth.valueAsString,
        NORMAL_THRESHOLDS_CENTS: normalCents.join(','),
        RENEWAL_THRESHOLDS_CENTS: renewalCents.join(','),
        TOPIC_ARN: topic.topicArn,
        ALERT_TABLE_NAME: sentAlerts.tableName,
      },
    });
    if (deploymentAsset && evaluator.role) {
      iam.PermissionsBoundary.of(evaluator.role).apply(
        iam.ManagedPolicy.fromManagedPolicyArn(this, 'EvaluatorBoundary', deploymentAsset.permissionsBoundaryArn),
      );
    }
    evaluator.node.addDependency(budget);
    evaluator.addToRolePolicy(new iam.PolicyStatement({
      actions: ['budgets:ViewBudget'],
      resources: [this.formatArn({
        service: 'budgets', region: '', resource: 'budget', resourceName: budgetName,
        arnFormat: ArnFormat.SLASH_RESOURCE_NAME,
      })],
    }));
    evaluator.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:GetItem', 'dynamodb:PutItem'],
      resources: [sentAlerts.tableArn],
    }));
    evaluator.addToRolePolicy(new iam.PolicyStatement({
      actions: ['sns:ListSubscriptionsByTopic', 'sns:Publish'],
      resources: [topic.topicArn],
    }));

    new events.Rule(this, 'CheckSpendEverySixHours', {
      schedule: events.Schedule.rate(Duration.hours(6)),
      targets: [new targets.LambdaFunction(evaluator)],
    });
  }
}
