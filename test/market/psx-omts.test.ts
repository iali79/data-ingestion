import { describe, expect, it } from 'vitest';
import { parseOffMarket, parseReportDate } from '../../src/market/psx-omts.js';

/**
 * A made-up report in the layout PSX prints (members, companies and figures are invented: the real
 * document is PSX's and is not redistributed). Group totals and section turnovers add up.
 */
const REPORT = `
                 Pakistan Stock Exchange Limited
                                                   Off Market Transactions
PSX/N-000                                                                             Report For: November 16, 2026

BROKERS HAVE SUBSEQUENTLY REPORTED THE FOLLOWING TRANSACTIONS

BROKER TO BROKER
    Member Code                             Company                      Turnover of Shares               Rate
       Nos.
    (+) 011 (-) 022      Alpha Mills                                           200,000                   15.500
    (+) 011 (-) 022      Beta Cement Limited                                   135,881                   47.000
         Total                                                                 335,881                      -

    (+) 033 (-) 044      Alpha Mills                                           300,000                   12.500
         Total                                                                 300,000                      -

              Total Turnover                                               635,881


CROSS TRANSACTIONS BETWEEN CLIENT TO CLIENT & FINANCIAL INSTITUTIONS
  Member Code Nos.                          Company                       Turnover of Shares               Rate


         006            Gamma Textile Mills                                    900,000                    26.500

         006            Delta Oil                                               10,000                    77.500
         Total                                                                  910,000                     -

         022            Epsilon Bank                                            3,000                    29.110
         Total                                                                    3,000                     -

              Pakistan Stock Exchange Limited
                                                   Off Market Transactions
PSX/N-000                                                                          Report For: November 16, 2026

  Member Code Nos.                        Company                      Turnover of Shares               Rate

         984            Zeta Exchange                                         727,055                    51.820
         Total                                                                727,055                      -

              Total Turnover                                               1,640,055
`;

describe('parseReportDate', () => {
  it('reads the report date', () => expect(parseReportDate('Report For: November 16, 2026')).toBe('2026-11-16'));
  it('does not guess', () => expect(parseReportDate('Report For: Smarch 4, 2026')).toBeNull());
});

describe('a well-formed report', () => {
  const out = parseOffMarket(REPORT);

  it('passes every group and section total', () => {
    expect(out.checks.filter((c) => !c.ok)).toEqual([]);
    expect(out.tradeDate).toBe('2026-11-16');
  });

  it('reads broker-to-broker rows with both member codes', () => {
    const m2m = out.rows.filter((r) => r.section === 'm2m');
    expect(m2m).toHaveLength(3);
    expect(m2m[0]).toMatchObject({ rowNo: 1, buyerCode: '011', sellerCode: '022', company: 'Alpha Mills', shares: 200000, rate: 15.5, value: 3100000 });
    expect(m2m[1]!.company).toBe('Beta Cement Limited');
  });

  it('reads client rows with their member, across a repeated page header', () => {
    const c2c = out.rows.filter((r) => r.section === 'c2c');
    expect(c2c).toHaveLength(4);
    expect(c2c[0]).toMatchObject({ rowNo: 1, memberCode: '006', buyerCode: null, company: 'Gamma Textile Mills', shares: 900000 });
    expect(c2c.at(-1)).toMatchObject({ memberCode: '984', company: 'Zeta Exchange', value: 37675990.1 });
  });

  it('numbers rows within their section and never takes a total or a header for a row', () => {
    expect(out.rows.map((r) => `${r.section}${r.rowNo}`)).toEqual(['m2m1', 'm2m2', 'm2m3', 'c2c1', 'c2c2', 'c2c3', 'c2c4']);
  });
});

describe('a rate of a thousand rupees or more', () => {
  // PSX prints such a rate with a separator. Before this was read, the row was skipped and its
  // group failed its total (21 of 43 real reports from Aug-Sep 2026).
  const withRate = REPORT
    .replace(/(\s+006\s+Delta Oil\s+10,000\s+)77\.500/u, '$11,164.000')
    .replace(/(\(\+\) 033 \(-\) 044\s+Alpha Mills\s+300,000\s+)12\.500/u, '$12,012.250');
  const out = parseOffMarket(withRate);

  it('reads the row in both sections, and every total still adds up', () => {
    expect(out.checks.filter((c) => !c.ok)).toEqual([]);
    expect(out.rows.find((r) => r.company === 'Delta Oil')).toMatchObject({ shares: 10000, rate: 1164, value: 11640000 });
    expect(out.rows.find((r) => r.section === 'm2m' && r.buyerCode === '033')).toMatchObject({ rate: 2012.25, value: 603675000 });
  });
});

describe('a report that does not add up', () => {
  it('delivers nothing when a share count is altered', () => {
    const out = parseOffMarket(REPORT.replace('135,881', '136,881'));
    expect(out.rows).toEqual([]);
    expect(out.checks.find((c) => c.id.startsWith('group:m2m'))).toMatchObject({ ok: false });
  });

  it('delivers nothing when a row is missing from its group', () => {
    const out = parseOffMarket(REPORT.replace(/\n\s+006\s+Delta Oil[^\n]*\n/u, '\n'));
    expect(out.rows).toEqual([]);
    expect(out.checks.some((c) => !c.ok)).toBe(true);
  });

  it('delivers nothing from a different document', () => {
    const out = parseOffMarket('PETROL (MS) Price Effective November 17,2026, 00:00 hours');
    expect(out.rows).toEqual([]);
    expect(out.checks.some((c) => c.id === 'document' && !c.ok)).toBe(true);
  });

  it('accepts a quiet day: both sections empty and no totals printed', () => {
    const out = parseOffMarket('Off Market Transactions\nReport For: November 17, 2026\nBROKER TO BROKER\nCROSS TRANSACTIONS BETWEEN CLIENT TO CLIENT & FINANCIAL INSTITUTIONS\n');
    expect(out.checks.filter((c) => !c.ok)).toEqual([]);
    expect(out.rows).toEqual([]);
  });
});

// Invented figures. The first group prints its only rate, 1,204.125. The second trades 4,000
// shares for 72,000, giving 18.000. The client group trades 6,000 shares for 20,000, giving 3.333
// when printed to three decimals.
const OLD_REPORT = `
                 Pakistan Stock Exchange Limited
                                                   Off Market Transactions
PSX/N-000                                                                             Report For: May 9, 2024

BROKERS HAVE SUBSEQUENTLY REPORTED THE FOLLOWING TRANSACTIONS

BROKER TO BROKER
    Member Code                             Company                      Turnover of Shares               Rate
       Nos.
    (+) 901 (-) 902      Paper Comet Works                                      2,000                   1,204.125
         T o t a l / Weighted Avg. Rate                                        2,000                   1,204.125

    (+) 903 (-) 904      Velvet Compass Foundry                                 1,000                      12.000
    (+) 903 (-) 904      Velvet Compass Foundry                                 3,000                      20.000
         T  o t  a l / Weighted Avg. Rate                                       4,000                      18.000

              Total Turnover                                                    6,000

CROSS TRANSACTIONS BETWEEN CLIENT TO CLIENT & FINANCIAL INSTITUTIONS
  Member Code Nos.                          Company                      Turnover of Shares               Rate

         905            Glass Sparrow Textiles                                 1,000                       1.250
         905            Glass Sparrow Textiles                                 1,000                       2.750

                 Pakistan Stock Exchange Limited
                                                   Off Market Transactions
PSX/N-000                                                                             Report For: May 9, 2024

  Member Code Nos.                          Company                      Turnover of Shares               Rate

         905            Copper Lantern Cement                                  4,000                       4.000
         T o t a l / Weighted Avg. Rate                                        6,000                       3.333

              Total Turnover                                                    6,000
`;

describe('an older PSX report', () => {
  it('passes the share and weighted rate checks and delivers every row', () => {
    const out = parseOffMarket(OLD_REPORT);
    expect(out.checks.filter((c) => !c.ok)).toEqual([]);
    expect(out.checks.filter((c) => c.id.startsWith('group-rate:'))).toEqual([
      { id: 'group-rate:m2m:1', ok: true },
      { id: 'group-rate:m2m:3', ok: true },
      { id: 'group-rate:c2c:6', ok: true },
    ]);
    expect(out.tradeDate).toBe('2024-05-09');
    expect(out.rows).toEqual([
      { section: 'm2m', rowNo: 1, buyerCode: '901', sellerCode: '902', memberCode: null, company: 'Paper Comet Works', shares: 2000, rate: 1204.125, value: 2408250 },
      { section: 'm2m', rowNo: 2, buyerCode: '903', sellerCode: '904', memberCode: null, company: 'Velvet Compass Foundry', shares: 1000, rate: 12, value: 12000 },
      { section: 'm2m', rowNo: 3, buyerCode: '903', sellerCode: '904', memberCode: null, company: 'Velvet Compass Foundry', shares: 3000, rate: 20, value: 60000 },
      { section: 'c2c', rowNo: 1, buyerCode: null, sellerCode: null, memberCode: '905', company: 'Glass Sparrow Textiles', shares: 1000, rate: 1.25, value: 1250 },
      { section: 'c2c', rowNo: 2, buyerCode: null, sellerCode: null, memberCode: '905', company: 'Glass Sparrow Textiles', shares: 1000, rate: 2.75, value: 2750 },
      { section: 'c2c', rowNo: 3, buyerCode: null, sellerCode: null, memberCode: '905', company: 'Copper Lantern Cement', shares: 4000, rate: 4, value: 16000 },
    ]);
  });

  it('fails both share checks when one row gains a share', () => {
    const out = parseOffMarket(OLD_REPORT.replace('Paper Comet Works                                      2,000', 'Paper Comet Works                                      2,001'));
    expect(out.rows).toEqual([]);
    expect(out.checks.filter((c) => !c.ok)).toEqual([
      { id: 'group:m2m:1', ok: false, detail: 'Paper Comet Works: rows add to 2001, total prints 2000' },
      { id: 'turnover:m2m', ok: false, detail: 'rows add to 6001, Total Turnover prints 6000' },
    ]);
  });

  it('fails only the weighted rate check when the printed rate is off by 0.01', () => {
    const out = parseOffMarket(OLD_REPORT.replace('3.333', '3.343'));
    expect(out.rows).toEqual([]);
    expect(out.checks.filter((c) => !c.ok)).toEqual([
      { id: 'group-rate:c2c:6', ok: false, detail: 'Glass Sparrow Textiles: weighted rate from rows is 3.333333, total prints 3.343' },
    ]);
  });

  it.each([
    ['missing', ''],
    ['an unrelated line', '         T o t a l / Weighted Avg. Rate Estimate                               6,000                       3.333\n'],
  ])('fails unclosed-group when the final subtotal is %s', (_description, replacement) => {
    const out = parseOffMarket(OLD_REPORT.replace(/^ *T o t a l \/ Weighted Avg\. Rate +6,000 +3\.333\n/mu, replacement));
    expect(out.rows).toEqual([]);
    expect(out.checks.filter((c) => !c.ok)).toEqual([
      { id: 'unclosed-group', ok: false, detail: '3 row(s) after the last printed Total' },
    ]);
    expect(out.checks).toContainEqual({ id: 'group-rate:m2m:3', ok: true });
  });

  it('fails both group checks when the subtotal carries another group’s figures', () => {
    const out = parseOffMarket(OLD_REPORT.replace('6,000                       3.333', '4,000                      18.000'));
    expect(out.rows).toEqual([]);
    expect(out.checks.filter((c) => !c.ok)).toEqual([
      { id: 'group:c2c:6', ok: false, detail: 'Glass Sparrow Textiles: rows add to 6000, total prints 4000' },
      { id: 'group-rate:c2c:6', ok: false, detail: 'Glass Sparrow Textiles: weighted rate from rows is 3.333333, total prints 18' },
    ]);
  });
});
