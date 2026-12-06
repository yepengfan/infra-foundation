import { describe, expect, it, vi } from 'vitest';
import { deliverAlerts, spendAlerts } from '../lambda/budget-alerts/index.mjs';

const thresholds = { normal: [100, 150], renewal: [1900, 2100] };

function actual(period, amount, unit = 'USD') {
  return {
    TimePeriod: { Start: new Date(`${period}-01T00:00:00Z`) },
    ActualAmount: { Amount: amount, Unit: unit },
  };
}

describe('monthly actual-spend alerts', () => {
  it.each([
    ['2027-11', '0.99999999999999999', []],
    ['2027-11', '1', ['1.00']],
    ['2027-11', '1.49999999999999999', ['1.00']],
    ['2027-11', '1.50', ['1.00', '1.50']],
    ['2027-12', '18.99999999999999999', []],
    ['2027-12', '19.00', ['19.00']],
    ['2027-12', '20.99999999999999999', ['19.00']],
    ['2027-12', '21.00', ['19.00', '21.00']],
    ['2028-01', '-0.99', []],
    ['2028-01', '1.50', ['1.00', '1.50']],
  ])('evaluates %s actual spend of USD %s', (period, amount, expected) => {
    const now = new Date(`${period}-20T00:00:00Z`);
    const alerts = spendAlerts([actual(period, amount)], now, 12, thresholds);
    expect(alerts.map(alert => alert.threshold)).toEqual(expected);
  });

  it('uses UTC calendar months at both edges of December and repeats each year', () => {
    for (const year of [2026, 2027, 2050]) {
      const december = actual(`${year}-12`, '21.00');
      const november = actual(`${year}-11`, '1.50');
      const january = actual(`${year + 1}-01`, '1.50');
      const history = [november, december, january];

      const keys = time => spendAlerts(history, new Date(time), 12, thresholds).map(alert => alert.key);
      expect(keys(`${year}-11-30T23:59:59.999Z`)).toEqual([`${year}-11/100`, `${year}-11/150`]);
      expect(keys(`${year}-12-01T00:00:00Z`)).toEqual([
        `${year}-11/100`, `${year}-11/150`, `${year}-12/1900`, `${year}-12/2100`,
      ]);
      expect(keys(`${year + 1}-01-01T00:00:00Z`)).toEqual([
        `${year}-12/1900`, `${year}-12/2100`, `${year + 1}-01/100`, `${year + 1}-01/150`,
      ]);
    }
  });

  it('uses the configured renewal month for late-posted spend', () => {
    const now = new Date('2028-02-01T00:00:00Z');
    const alerts = spendAlerts([actual('2028-01', '19')], now, 1, thresholds);
    expect(alerts.map(alert => alert.key)).toEqual(['2028-01/1900']);
  });

  it('uses the renewal thresholds in October and normal thresholds in November', () => {
    const now = new Date('2027-11-01T00:00:00Z');
    const history = [actual('2027-10', '19.00'), actual('2027-11', '1.50')];
    expect(spendAlerts(history, now, 10, thresholds).map(alert => alert.key)).toEqual([
      '2027-10/1900', '2027-11/100', '2027-11/150',
    ]);
  });

  it('uses all four configured thresholds at their exact values', () => {
    const now = new Date('2028-01-01T00:00:00Z');
    const custom = { normal: [225, 375], renewal: [2440, 2995] };
    const history = [actual('2027-12', '29.95'), actual('2028-01', '3.75')];
    expect(spendAlerts(history, now, 12, custom).map(alert => alert.threshold))
      .toEqual(['24.40', '29.95', '2.25', '3.75']);
    const below = [actual('2027-12', '24.3999'), actual('2028-01', '2.2499')];
    expect(spendAlerts(below, now, 12, custom)).toEqual([]);
  });

  it('rejects spend in an unexpected currency', () => {
    const now = new Date('2028-02-01T00:00:00Z');
    expect(() => spendAlerts([actual('2028-01', '19', 'AUD')], now, 1, thresholds)).toThrow('other than USD');
  });

  it('retries the failed tier and preserves the successful tier on a partial delivery', async () => {
    const alerts = spendAlerts([actual('2028-01', '1.50')], new Date('2028-01-01T00:00:00Z'), 12, thresholds);
    const recorded = new Set();
    const publish = vi.fn(async () => {});
    publish.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('publish failed'));
    const io = {
      alreadySent: async key => recorded.has(key),
      publish,
      recordSent: async alert => recorded.add(alert.key),
    };
    await expect(deliverAlerts(alerts, io)).rejects.toThrow('publish failed');
    await deliverAlerts(alerts, io);
    await deliverAlerts(alerts, io);
    expect(publish.mock.calls.map(([alert]) => alert.key)).toEqual(['2028-01/100', '2028-01/150', '2028-01/150']);
  });
});
