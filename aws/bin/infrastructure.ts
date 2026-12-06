import { fileURLToPath } from 'node:url';
import { App } from 'aws-cdk-lib';
import { budgetAlertsConfigSchema, loadBudgetAlertsConfig, renewalMonthSchema } from '../infra/budget-alerts-config.js';
import { resolveEnvironment } from '../infra/environment.js';
import { FOUNDATION_STACK_NAME, loadFoundationConfig } from '../infra/foundation-config.js';
import { InfraFoundationStack } from '../infra/foundation-stack.js';

const configPath = fileURLToPath(new URL('../config/foundation.json', import.meta.url));
const app = new App();
const foundation = loadFoundationConfig(configPath);
const env = resolveEnvironment(app, process.env);

const { BUDGET_THRESHOLDS: thresholds, BUDGET_RENEWAL_MONTH: renewalMonth,
  BUDGET_ASSET_KEY: key, BUDGET_ASSET_VERSION: version } = process.env;
const budgetConfigPath = process.env.BUDGET_ALERT_CONFIG_FILE
  ?? fileURLToPath(new URL('../config/budget-alerts.json', import.meta.url));
if (Boolean(key) !== Boolean(version)) {
  throw new Error('Supply both BUDGET_ASSET_KEY and BUDGET_ASSET_VERSION together.');
}

new InfraFoundationStack(app, FOUNDATION_STACK_NAME, {
  env,
  config: foundation,
  budget: {
    config: thresholds ? budgetAlertsConfigSchema.parse(JSON.parse(thresholds)) : loadBudgetAlertsConfig(budgetConfigPath),
    ...(renewalMonth ? { renewalMonth: renewalMonthSchema.parse(renewalMonth) } : {}),
    ...(key && version ? { deploymentAsset: { key, version } } : {}),
  },
});
