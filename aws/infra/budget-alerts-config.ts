import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const usdThreshold = z.string()
  .regex(/^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,2})?$/u,
    'Use a USD amount as a string with up to nine whole digits and two decimal places')
  .transform((amount) => {
    const [dollars, fraction = ''] = amount.split('.');
    return Number(dollars) * 100 + Number(fraction.padEnd(2, '0'));
  })
  .pipe(z.number().int().positive('Threshold must be greater than zero'));

const tierThresholds = z.tuple([usdThreshold, usdThreshold])
  .refine(([first, second]) => first < second, 'The second threshold must exceed the first');

export const budgetAlertsConfigSchema = z.strictObject({
  normalUsd: tierThresholds,
  renewalUsd: tierThresholds,
}).transform(({ normalUsd, renewalUsd }) => ({
  normalCents: normalUsd,
  renewalCents: renewalUsd,
}));

export type BudgetAlertsConfig = z.infer<typeof budgetAlertsConfigSchema>;
export const renewalMonthSchema = z.string().regex(/^(?:[1-9]|1[0-2])$/u);

export function loadBudgetAlertsConfig(configPath: string): BudgetAlertsConfig {
  return budgetAlertsConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf8')));
}

export function resolveBudgetSettings(env: NodeJS.ProcessEnv) {
  const { BUDGET_THRESHOLDS: thresholds, BUDGET_RENEWAL_MONTH: renewalMonth } = env;
  const configPath = env.BUDGET_ALERT_CONFIG_FILE
    ?? fileURLToPath(new URL('../config/budget-alerts.json', import.meta.url));
  return {
    config: thresholds ? budgetAlertsConfigSchema.parse(JSON.parse(thresholds)) : loadBudgetAlertsConfig(configPath),
    ...(renewalMonth ? { renewalMonth: renewalMonthSchema.parse(renewalMonth) } : {}),
  };
}
