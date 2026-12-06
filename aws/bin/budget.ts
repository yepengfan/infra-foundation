import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { loadBudgetAlertsConfig } from '../infra/budget-alerts-config.js';
import { BudgetAlertsStack } from '../infra/budget-alerts-stack.js';
import { resolveEnvironment } from '../infra/environment.js';

const app = new App();
const configPath = process.env.BUDGET_ALERT_CONFIG_FILE
  ?? fileURLToPath(new URL('../config/budget-alerts.json', import.meta.url));
new BudgetAlertsStack(app, 'InfraFoundationBudgetAlerts', {
  env: resolveEnvironment(app, process.env),
  config: loadBudgetAlertsConfig(configPath),
});
