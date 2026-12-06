import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { BudgetAlertsStack } from '../infra/budget-alerts-stack.js';

describe('account-wide budget alerts stack', () => {
  const template = Template.fromStack(new BudgetAlertsStack(new App(), 'BudgetAlerts', {
    env: { account: '111122223333', region: 'ap-southeast-2' },
  }));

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
    template.hasParameter('DomainRenewalMonth', { Default: '12' });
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
});
