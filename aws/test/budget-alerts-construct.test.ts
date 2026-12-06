import { fileURLToPath } from 'node:url';
import { App, DefaultStackSynthesizer, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { budgetAlertsConfigSchema, loadBudgetAlertsConfig } from '../infra/budget-alerts-config.js';
import { BudgetAlerts, type BudgetAlertsProps } from '../infra/budget-alerts.js';

function synthBudgetAlerts(props: BudgetAlertsProps) {
  const stack = new Stack(new App(), 'Foundation', {
    env: { account: '111122223333', region: 'ap-southeast-2' },
    synthesizer: new DefaultStackSynthesizer({ generateBootstrapVersionRule: false }),
  });
  new BudgetAlerts(stack, 'BudgetAlerts', props);
  return Template.fromStack(stack);
}

describe('account-wide budget alerts construct', () => {
  const template = synthBudgetAlerts({
    config: loadBudgetAlertsConfig(fileURLToPath(new URL('../config/budget-alerts.json', import.meta.url))),
  });

  it('synthesizes a recurring, unfiltered actual USD cost budget with all charge types', () => {
    template.resourcePropertiesCountIs('AWS::Budgets::Budget', {
      Budget: {
        BudgetName: 'InfraFoundationMonthlyActualSpend',
        BudgetLimit: { Amount: 21, Unit: 'USD' },
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
        CostTypes: {
          IncludeCredit: true,
          IncludeDiscount: true,
          IncludeOtherSubscription: true,
          IncludeRecurring: true,
          IncludeRefund: true,
          IncludeSubscription: true,
          IncludeSupport: true,
          IncludeTax: true,
          IncludeUpfront: true,
          UseAmortized: false,
          UseBlended: false,
        },
      },
    }, 1);
    const budget = template.findResources('AWS::Budgets::Budget');
    expect(Object.values(budget)[0]?.Properties).not.toHaveProperty('NotificationsWithSubscribers');
    expect(Object.keys(Object.values(budget)[0]?.Properties.Budget)).toHaveLength(5);
  });

  it('wires the exact thresholds and private recipient without a year-specific schedule', () => {
    template.hasParameter('BudgetAlertEmail', { Type: 'String', NoEcho: true });
    template.hasParameter('DomainRenewalMonth', { Default: '10' });
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: { Ref: 'BudgetAlertEmail' },
    });
    template.hasResourceProperties('AWS::Lambda::Function', {
      ReservedConcurrentExecutions: Match.absent(),
      Environment: {
        Variables: {
          ACCOUNT_ID: '111122223333',
          RENEWAL_MONTH: { Ref: 'DomainRenewalMonth' },
          NORMAL_THRESHOLDS_CENTS: '100,150',
          RENEWAL_THRESHOLDS_CENTS: '1900,2100',
        },
      },
    });
    template.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(6 hours)' });
  });

  it('uses a versioned Lambda ZIP and the evaluator boundary for Actions without CDK bootstrap', () => {
    const github = synthBudgetAlerts({
      config: budgetAlertsConfigSchema.parse({ normalUsd: ['2.25', '3.75'], renewalUsd: ['24.40', '29.95'] }),
      renewalMonth: '10',
      deploymentAsset: {
        key: 'lambda/hash.zip',
        version: 'reviewed-version',
      },
    });
    github.hasParameter('DomainRenewalMonth', { Default: '10' });
    github.hasResourceProperties('AWS::Lambda::Function', {
      Code: { S3Bucket: 'infra-foundation-budget-111122223333-ap-southeast-2', S3Key: 'lambda/hash.zip', S3ObjectVersion: 'reviewed-version' },
      Environment: { Variables: { NORMAL_THRESHOLDS_CENTS: '225,375', RENEWAL_THRESHOLDS_CENTS: '2440,2995' } },
    });
    github.hasResourceProperties('AWS::IAM::Role', {
      PermissionsBoundary: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::111122223333:policy/infra-foundation-budget-ap-southeast-2-evaluator']] },
    });
    expect(github.toJSON()).not.toHaveProperty('Rules.CheckBootstrapVersion');
    expect(github.toJSON()).not.toHaveProperty('Parameters.BootstrapVersion');
    expect(Object.keys(github.toJSON().Resources)).toEqual(Object.keys(template.toJSON().Resources));
  });
});

describe('budget threshold configuration', () => {
  it.each([
    ['non-positive threshold', ['0.00', '1.50']],
    ['fractional cent', ['1.001', '1.50']],
    ['JSON number instead of a USD string', [1, '1.50']],
    ['duplicate thresholds', ['1.5', '1.50']],
    ['out-of-order thresholds', ['1.50', '1.00']],
    ['missing threshold', ['1.00']],
  ])('rejects a %s', (_description, normalUsd) => {
    expect(budgetAlertsConfigSchema.safeParse({ normalUsd, renewalUsd: ['19.00', '21.00'] }).success).toBe(false);
  });
});
