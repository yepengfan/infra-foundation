import { App } from 'aws-cdk-lib';
import { BudgetAlertsStack } from '../infra/budget-alerts-stack.js';
import { resolveEnvironment } from '../infra/environment.js';

const app = new App();
new BudgetAlertsStack(app, 'InfraFoundationBudgetAlerts', {
  env: resolveEnvironment(app, process.env),
});
