import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { budgetAlertsConfigSchema, loadBudgetAlertsConfig, renewalMonthSchema } from '../infra/budget-alerts-config.js';
import { BudgetAlertsStack } from '../infra/budget-alerts-stack.js';
import { resolveEnvironment } from '../infra/environment.js';

const app = new App();
const env = resolveEnvironment(app, process.env);
const { BUDGET_THRESHOLDS: thresholds, BUDGET_RENEWAL_MONTH: renewalMonth,
  BUDGET_ASSET_KEY: key, BUDGET_ASSET_VERSION: version } = process.env;
const configPath = process.env.BUDGET_ALERT_CONFIG_FILE
  ?? fileURLToPath(new URL('../config/budget-alerts.json', import.meta.url));
new BudgetAlertsStack(app, 'InfraFoundationBudgetAlerts', {
  env,
  config: thresholds ? budgetAlertsConfigSchema.parse(JSON.parse(thresholds)) : loadBudgetAlertsConfig(configPath),
  ...(renewalMonth ? { renewalMonth: renewalMonthSchema.parse(renewalMonth) } : {}),
  ...(key && version ? { deploymentAsset: {
    bucket: `infra-foundation-budget-${env.account}-${env.region}`,
    key,
    version,
    permissionsBoundaryArn: `arn:aws:iam::${env.account}:policy/infra-foundation-budget-${env.region}-evaluator`,
  } } : {}),
});
