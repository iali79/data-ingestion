import { describe, expect, it } from 'vitest';
import { parseFundReports, reportMonth } from '../../src/market/fund-reports.js';

// Invented funds and figures, laid out as `pdftotext -layout` prints these reports.
const page = (title: string, allocation: string[], more: string[] = []) =>
  [`${title}`, 'Monthly report as of March 31, 2031', '', ...allocation, '', ...more].join('\n');

const CASH_FUND = page('Example Cash Fund', [
  'Asset Allocation (% of Total Assets)          Feb-31        Mar-31',
  'Cash                                          10.00%        62.50%',
  'T-Bills                                       85.00%        30.00%',
  'Others including receivables                   5.00%         7.50%',
]);

const rowsOf = (text: string, kind = 'allocation') =>
  parseFundReports(text).rows.filter((row) => row.kind === kind).map(({ fund, label, percent }) => [fund, label, percent]);

describe('parseFundReports', () => {
  it('reads the column of the report\u2019s own month, not the one before', () => {
    expect(parseFundReports(CASH_FUND).asOf).toBe('2031-03-31');
    expect(rowsOf(CASH_FUND)).toEqual([
      ['Example Cash Fund', 'Cash', 62.5],
      ['Example Cash Fund', 'T-Bills', 30],
      ['Example Cash Fund', 'Others including receivables', 7.5],
    ]);
  });

  it('reads that column when it is printed first', () => {
    const text = page('Example Cash Fund', [
      'Asset Allocation (% of Total Assets)          Mar-31        Feb-31',
      'Cash                                          40.00%        10.00%',
      'T-Bills                                       60.00%        90.00%',
    ]);
    expect(rowsOf(text)).toEqual([['Example Cash Fund', 'Cash', 40], ['Example Cash Fund', 'T-Bills', 60]]);
  });

  it('leaves out a fund whose allocation does not make 100%, and still delivers the next one', () => {
    const wrong = page('Example Income Fund', [
      'Asset Allocation (% of Total Assets)          Feb-31        Mar-31',
      'Cash                                          10.00%        62.50%',
      'T-Bills                                       90.00%        20.00%',
    ], [
      'Top Ten Holdings (% of Total Assets)',
      'Example Cement Limited                         4.00%',
    ]);
    const out = parseFundReports(`${wrong}\f${CASH_FUND}`);
    expect(new Set(out.rows.map((row) => row.fund))).toEqual(new Set(['Example Cash Fund']));
    expect(out.checks.filter((check) => !check.ok)).toMatchObject([{ id: 'page-1', advisory: true, detail: 'Example Income Fund: the allocation makes 82.50%' }]);
  });

  it('delivers no rows and a hard failure when no fund adds up', () => {
    const out = parseFundReports(page('Example Income Fund', [
      'Asset Allocation (% of Total Assets)          Feb-31        Mar-31',
      'Cash                                          10.00%        62.50%',
      'T-Bills                                       90.00%        20.00%',
    ]));
    expect(out.rows).toEqual([]);
    expect(out.checks.some((check) => !check.ok && !check.advisory)).toBe(true);
  });

  it('reads what a stock fund holds and its sectors', () => {
    const text = page('Example Stock Fund', [
      'Asset Allocation (% of Total Assets)          Feb-31        Mar-31',
      'Stocks / Equities                             90.00%        95.00%',
      'Cash                                          10.00%         5.00%',
    ], [
      'Top Ten Holdings (% of Total Assets)',
      'Example Cement Limited                         9.10%',
      'Example Oil Company Limited                    8.25%',
      '',
      'Sector Allocation (% of Total Assets)',
      'Cement                                        21.00%',
    ]);
    expect(rowsOf(text, 'holding')).toEqual([['Example Stock Fund', 'Example Cement Limited', 9.1], ['Example Stock Fund', 'Example Oil Company Limited', 8.25]]);
    expect(rowsOf(text, 'sector')).toEqual([['Example Stock Fund', 'Cement', 21]]);
  });
});

describe('reportMonth', () => {
  it('takes the month most pages are headed with', () => {
    expect(reportMonth('Launched June 2015\fMarch 2031\fMarch 2031')).toEqual({ year: 2031, month: 2 });
  });
  it('is null when no month is printed', () => expect(reportMonth('Example Fund')).toBeNull());
});
