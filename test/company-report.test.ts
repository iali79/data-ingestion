import { describe, expect, it } from 'vitest';
import { readAuthorisedCapital, readEmployees } from '../src/company-facts.js';
import type { ClaimedTask } from '../src/contract.js';
import type { ExtractedDocument } from '../src/extraction.js';
import { processTask } from '../src/process.js';
import { parseShareholding, readAsOf } from '../src/shareholding.js';

const pages = (...texts: string[]) => texts.map((text, i) => ({ pageNumber: i + 1, text }));

const PATTERN = `
                         PATTERN OF SHAREHOLDING AS AT JUNE 30, 2026
  Categories of shareholders                          Holders        Shares held      Percentage
  Directors, Chief Executive Officer and family            4           5,000,000         50.00
  Associated companies, undertakings                       1           2,000,000         20.00
  NIT and ICP                                              1             500,000          5.00
  Banks, DFIs and NBFIs                                    2             300,000          3.00
  Insurance companies                                      1             200,000          2.00
  General public                                         850           2,000,000         20.00
  Total                                                  859          10,000,000        100.00
`;

describe('parseShareholding', () => {
  it('reads the groups, their holders and the date', () => {
    expect(parseShareholding(pages('Notice of meeting', PATTERN))).toEqual({
      asOf: '2026-06-30',
      totalShares: 10_000_000,
      page: 2,
      rows: [
        { group: 'directors', shares: 5_000_000, holders: 4 },
        { group: 'associated', shares: 2_000_000, holders: 1 },
        { group: 'nit_icp', shares: 500_000, holders: 1 },
        { group: 'banks', shares: 300_000, holders: 2 },
        { group: 'insurance', shares: 200_000, holders: 1 },
        { group: 'public', shares: 2_000_000, holders: 850 },
      ],
    });
  });

  it('gives nothing when one figure is misread', () => {
    expect(parseShareholding(pages(PATTERN.replace('300,000', '800,000')))).toBeNull();
  });

  it('adds the people named under a heading that has no figure of its own', () => {
    const named = parseShareholding(pages(`
  Categories of shareholders                          Shares held      Percentage
  Directors, Chief Executive Officer and family
     Mr. A. Sample                                      3,000,000         30.00
     Ms. B. Sample                                      1,000,000         10.00
  Mutual funds                                          1,500,000         15.00
  General public                                        4,500,000         45.00
  Total                                                10,000,000        100.00
`));
    expect(named?.rows).toEqual([
      { group: 'directors', shares: 4_000_000, holders: 2 },
      { group: 'funds', shares: 1_500_000, holders: null },
      { group: 'public', shares: 4_500_000, holders: null },
    ]);
  });

  it('does not count holders of a tenth twice when they are named again below the groups', () => {
    const again = parseShareholding(pages(PATTERN.replace('  Total  ', '  Shareholders holding 10% or more                         2           7,000,000         70.00\n  Total  ')));
    expect(again?.rows.reduce((sum, row) => sum + row.shares, 0)).toBe(10_000_000);
    expect(again?.rows.some((row) => row.group === 'ten_percent')).toBe(false);
  });

  it('proves a table without a total line by its percentages', () => {
    const table = PATTERN.replace(/\n  Total.*/, '');
    expect(parseShareholding(pages(table))?.totalShares).toBe(10_000_000);
    expect(parseShareholding(pages(table.replace('300,000', '310,000')))).toBeNull();
  });

  describe('layouts a plain reading misses', () => {
    const groups = (text: string) => Object.fromEntries(parseShareholding(pages(text))?.rows.map((row) => [row.group, row.shares]) ?? []);
    const EXPECTED = { directors: 5_000_000, associated: 2_000_000, nit_icp: 500_000, banks: 300_000, insurance: 200_000, public: 2_000_000 };

    it('takes shares printed after their percentage', () => {
      expect(groups(`
  Categories of shareholders                          Holders     Percentage     Shares held
  Directors, Chief Executive Officer and family            4         50.00        5,000,000
  Banks, DFIs and NBFIs                                    2         30.00        3,000,000
  General public                                         850         20.00        2,000,000
  Total                                                  856        100.00       10,000,000
`)).toEqual({ directors: 5_000_000, banks: 3_000_000, public: 2_000_000 });
    });

    it('mends figures broken by a space or with a footnote number stuck to them', () => {
      expect(groups(PATTERN.replace('  5,000,000  ', '  5 ,000,000  ').replace('  300,000 ', '  3 00,000 ').replace('  5.00', '  5 .00'))).toEqual(EXPECTED);
      expect(groups(`
  Categories of shareholders                          Holders        Shares held      Percentage
  Directors, Chief Executive Officer and family            4         500,000,000         50.00
  Associated companies, undertakings                       1        2300,000,000         30.00
  General public                                         850         200,000,000         20.00
  Total                                                  855       1,000,000,000        100.00
`)).toEqual({ directors: 500_000_000, associated: 300_000_000, public: 200_000_000 });
    });

    it('joins a heading broken over two lines to the figure on the second', () => {
      expect(groups(PATTERN.replace('  Banks, DFIs and NBFIs                                    2 ', '  Banks, development finance institutions, non-banking\n  finance companies                                       20 '))).toEqual(EXPECTED);
    });

    it('reads a table printed to the right of the list of holdings by size', () => {
      const [, , , ...rows] = PATTERN.split('\n');
      const sizes = rows.map((row, i) => `     ${100 + i}      ${i * 1000 + 1}   to   ${i * 1000 + 1000}      ${(50_000 + i * 1000).toLocaleString('en-US')}`.padEnd(70) + row);
      expect(groups(['  Pattern of shareholding as at June 30, 2026', ...sizes].join('\n'))).toEqual(EXPECTED);
    });

    it('keeps foreign companies and foreign individuals apart from the local ones', () => {
      expect(groups(`
  Categories of shareholders                          Holders        Shares held      Percentage
  Directors, Chief Executive Officer and family            4           5,000,000         50.00
  General public
     Local                                               850           2,000,000         20.00
     Foreign
       Individuals                                        10             500,000          5.00
       Companies                                           3           1,500,000         15.00
  Joint stock companies                                    7           1,000,000         10.00
  Total                                                  874          10,000,000        100.00
`)).toEqual({ directors: 5_000_000, public: 2_000_000, public_foreign: 500_000, foreign: 1_500_000, companies: 1_000_000 });
    });

    it('names the holders by who they are, not by the first word', () => {
      expect(groups(`
  Categories of shareholders                          Holders        Shares held      Percentage
  Government holding
     Director General, Sample Department                   1           4,000,000         40.00
  President of Pakistan                                    1           1,000,000         10.00
  Directors, Chief Executive Officer
  and minor children                                       4             500,000          5.00
  Associated companies, undertakings
  and related parties                                     12           2,500,000         25.00
  Mutual & other funds                                     8             200,000          2.00
  Shares held by the general public (local)              850           1,800,000         18.00
  Total                                                  876          10,000,000        100.00
`)).toEqual({ government: 5_000_000, directors: 500_000, associated: 2_500_000, funds: 200_000, public: 1_800_000 });
    });

    it('knows a group by its less usual names', () => {
      expect(groups(`
  Categories of shareholders                          Holders        Shares held      Percentage
  Sponsers                                                 1           3,000,000         30.00
  Associatied companies                                    2           1,000,000         10.00
  GoP's indirect holding                                   1             600,000          6.00
  Foreign funds                                            3             700,000          7.00
  Employee trusts/funds, etc.                             24             900,000          9.00
  Public and other companies                              75             800,000          8.00
  General public                                         850           3,000,000         30.00
  Total                                                  956          10,000,000        100.00
`)).toEqual({ sponsors: 3_000_000, associated: 1_000_000, government: 600_000, foreign: 700_000, others: 900_000, companies: 800_000, public: 3_000_000 });
    });

    it('gives nothing when a large holder stands under a name it does not know', () => {
      const unknown = (shares: string, rest: string) => PATTERN.replace('  Insurance companies                                      1             200,000 ', `  Holders of record elsewhere                             20 ${shares.padStart(19)} `).replace('2,000,000         20.00\n  Total', `${rest}\n  Total`);
      expect(groups(unknown('200,000', '2,000,000         20.00'))).toMatchObject({ others: 200_000 });
      expect(parseShareholding(pages(unknown('1,200,000', '1,000,000         10.00').replace('1,200,000          2.00', '1,200,000         12.00')))).toBeNull();
    });

    it('counts the kinds listed under "Others" once', () => {
      expect(groups(`
  Categories of shareholders                          Holders        Shares held      Percentage
  Directors, Chief Executive Officer and family            4           5,000,000         50.00
  General public                                         850           2,000,000         20.00
  Others                                                  12           3,000,000         30.00
     Joint stock companies                                 7           1,000,000         10.00
     Charitable trusts                                     5           2,000,000         20.00
  Total                                                  866          10,000,000        100.00
`)).toEqual({ directors: 5_000_000, public: 2_000_000, companies: 1_000_000, others: 2_000_000 });
    });
  });
});

describe('readAsOf', () => {
  it.each([
    ['as at June 30, 2026', '2026-06-30'],
    ['AS ON 31st December 2025', '2025-12-31'],
    ['As on: 30-09-2026', '2026-09-30'],
    ['of the shares held', null],
  ])('%s', (text, date) => expect(readAsOf(text)).toBe(date));
});

describe('readAuthorisedCapital', () => {
  it('returns rupees whatever unit the amounts are in', () => {
    expect(readAuthorisedCapital(pages('Authorised share capital\n40,000,000 (2025: 40,000,000) ordinary shares of Rs. 10 each      400,000     400,000\nIssued, subscribed'))).toBe(400_000_000);
    expect(readAuthorisedCapital(pages("Authorized Capital\n Number of shares in '000\n  2,000,000   2,000,000   Ordinary shares of Rs 10 each   20,000,000   20,000,000\n"))).toBe(20_000_000_000);
  });

  it('takes the unit from the heading above when the shares are in thousands as well', () => {
    expect(readAuthorisedCapital(pages('                 Rupees in Thousands\nEQUITY AND LIABILITIES\nAuthorized share capital\n200,000 (2025: 200,000) ordinary shares of Rs. 10 each     2,000,000     2,000,000\nIssued'))).toBe(2_000_000_000);
    expect(readAuthorisedCapital(pages("Authorized share capital\n   2025      2024           2025      2024\n  (Number of shares in     (Rupees in '000)\n   '000)\n  10,000     10,000   Ordinary shares of Rs 10 each     100,000     100,000\nIssued"))).toBe(100_000_000);
  });

  it('refuses a capital too small for a listed company', () => {
    expect(readAuthorisedCapital(pages('Authorised share capital\n40,000 ordinary shares of Rs. 10 each      400,000     400,000\nIssued'))).toBeNull();
  });

  it('adds the classes of share', () => {
    const text = 'Authorized capital\n12,000,000 ordinary shares of Rs. 10 each     120,000    120,000\n8,000,000 preference shares of Rs. 10 each    80,000   80,000\n     200,000   200,000\nIssued, subscribed';
    expect(readAuthorisedCapital(pages(text))).toBe(200_000_000);
  });

  it('refuses an amount its shares do not make', () => {
    expect(readAuthorisedCapital(pages('Authorised capital\n40,000,000 ordinary shares of Rs. 10 each      480,000     480,000\nIssued'))).toBeNull();
  });
});

describe('readEmployees', () => {
  it('reads a table and leaves out part of the staff', () => {
    const text = '41.  NUMBER OF EMPLOYEES                 2026     2025\n  Total number of employees as at June 30        770      723\n  Total number of factory employees as at June 30    591    628\n  Average number of employees during the year    737      811';
    expect(readEmployees(pages(text))).toEqual({ atYearEnd: 770, average: 737, previous: 723 });
  });

  it('reads a sentence', () => {
    const text = '45. NUMBER OF EMPLOYEES\nTotal number of employees as at December 31, 2025 was 957 (2024: 837) and average\nnumber of employees during the year was 901 (2024: 771).';
    expect(readEmployees(pages(text))).toEqual({ atYearEnd: 957, average: 901, previous: 837 });
  });

  it("takes the company's own staff, not its group's", () => {
    const note = (total: string, average: string) => `NUMBER OF EMPLOYEES\n Number of employees at year end     ${total}\n Average number of employees     ${average}`;
    expect(readEmployees(pages(note('3,316', '3,837'), note('2,974', '3,517')))?.atYearEnd).toBe(2_974);
  });

  it('accepts a bank whose permanent and contract staff make the total, and nothing without a proof', () => {
    const staff = (contract: string) => `STAFF STRENGTH\n  Permanent        2,219     2,069\n  On Bank contract       ${contract}        45\n  Total staff strength     2,259     2,114`;
    expect(readEmployees(pages(staff('40')))).toEqual({ atYearEnd: 2_259, average: null, previous: 2_114 });
    expect(readEmployees(pages(staff('400')))).toBeNull();
  });
});

describe('a company_report task', () => {
  it('returns what the report proves and null for what it does not print', async () => {
    const task: ClaimedTask = { id: '7', kind: 'company_report', sourceUrl: 'https://financials.psx.com.pk/lib/DownloadPDF.php?id=1', context: { symbol: 'SAMPLE', periodEnded: '2026' }, leaseToken: 'a'.repeat(64), leaseExpiresAt: '2026-12-25T10:00:00.000Z' };
    const document: ExtractedDocument = { kind: 'pdf', method: 'pdftotext', contentType: 'application/pdf', text: PATTERN, confidence: 0.85, pages: [{ pageNumber: 1, method: 'pdftotext', text: PATTERN, confidence: 0.85 }] };
    const result = await processTask(task, { obtain: async () => document });
    expect(result).toMatchObject({ outcome: 'extracted', taskId: '7', companyReport: { shareholding: { totalShares: 10_000_000 }, authorisedCapital: null, employees: null } });
  });
});
