import process from 'node:process';

function monthStart(date, offset = 0) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
}

function nonnegativeCents(amount) {
  if (!/^-?\d+(\.\d+)?$/u.test(amount)) {
    throw new Error('AWS Budgets returned an invalid spend amount');
  }
  if (amount.startsWith('-')) return 0n;
  const [dollars, fraction = ''] = amount.split('.');
  // Dropping sub-cent precision preserves comparisons against whole-cent thresholds.
  return BigInt(dollars) * 100n + BigInt(fraction.padEnd(2, '0').slice(0, 2));
}

export function spendAlerts(history, now, renewalMonth, thresholds) {
  const months = [monthStart(now, -1).getTime(), monthStart(now).getTime()];
  const alerts = [];
  for (const { TimePeriod, ActualAmount } of history) {
    const start = TimePeriod?.Start;
    if (!start || !months.includes(start.getTime()) || !ActualAmount) continue;
    if (ActualAmount.Unit !== 'USD') throw new Error('AWS Budgets returned spend in a currency other than USD');

    const period = start.toISOString().slice(0, 7);
    const cents = nonnegativeCents(ActualAmount.Amount);
    const limits = start.getUTCMonth() + 1 === renewalMonth ? thresholds.renewal : thresholds.normal;
    for (const threshold of limits) {
      if (cents < threshold) continue;
      alerts.push({
        key: `${period}/${threshold}`,
        period,
        threshold: (threshold / 100).toFixed(2),
        amount: ActualAmount.Amount,
        expiresAt: monthStart(start, 3).getTime() / 1000,
      });
    }
  }
  return alerts;
}

export async function deliverAlerts(alerts, { alreadySent, publish, recordSent }) {
  for (const alert of alerts) {
    if (await alreadySent(alert.key)) continue;
    // Retry after a failed publish. A failure after SNS accepts the message can duplicate it.
    await publish(alert);
    await recordSent(alert);
  }
}

export async function handler() {
  const [budgets, dynamodb, sns] = await Promise.all([
    import('@aws-sdk/client-budgets'),
    import('@aws-sdk/client-dynamodb'),
    import('@aws-sdk/client-sns'),
  ]);
  const topic = new sns.SNSClient({});
  const topicArn = process.env.TOPIC_ARN;
  const { Subscriptions } = await topic.send(new sns.ListSubscriptionsByTopicCommand({ TopicArn: topicArn }));
  if (!Subscriptions?.some(({ SubscriptionArn }) => SubscriptionArn?.startsWith('arn:'))) return;

  const now = new Date();
  const billing = new budgets.BudgetsClient({ region: 'us-east-1' });
  const history = await billing.send(new budgets.DescribeBudgetPerformanceHistoryCommand({
    AccountId: process.env.ACCOUNT_ID,
    BudgetName: process.env.BUDGET_NAME,
    MaxResults: 100, // AWS retains at most 13 monthly periods.
  }));
  const alerts = spendAlerts(
    history.BudgetPerformanceHistory?.BudgetedAndActualAmountsList ?? [], now,
    Number(process.env.RENEWAL_MONTH), {
      normal: process.env.NORMAL_THRESHOLDS_CENTS.split(',').map(Number),
      renewal: process.env.RENEWAL_THRESHOLDS_CENTS.split(',').map(Number),
    },
  );

  const table = new dynamodb.DynamoDBClient({});
  const tableName = process.env.ALERT_TABLE_NAME;
  await deliverAlerts(alerts, {
    alreadySent: async key => Boolean((await table.send(new dynamodb.GetItemCommand({
      TableName: tableName,
      Key: { alert: { S: key } },
      ConsistentRead: true,
    }))).Item),
    publish: ({ period, threshold, amount }) => topic.send(new sns.PublishCommand({
      TopicArn: topicArn,
      Subject: `AWS actual spend reached USD ${threshold} (${period})`,
      Message: `AWS account ${process.env.ACCOUNT_ID} actual spend for ${period} UTC is USD ${amount}. The alert threshold is USD ${threshold}.`,
    })),
    recordSent: ({ key, expiresAt }) => table.send(new dynamodb.PutItemCommand({
      TableName: tableName,
      Item: { alert: { S: key }, expiresAt: { N: String(expiresAt) } },
    })),
  });
}
