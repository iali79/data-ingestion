import { describe, expect, it } from 'vitest';
import { parseHolders, readHolders } from '../src/holders.js';

const page = (text: string, pageNumber = 1) => ({ pageNumber, text });

describe('named shareholders', () => {
  it('reads two lists printed side by side, and the total of several share columns', () => {
    const text = `
Categories of Shareholders     Numbers  Shares Held  Pending   Total      %age     Categories of Shareholders    Numbers  Shares Held  Pending  Total    %age
Associated Companies                                                               Mutual Funds
Example Foundation               1       390,000     10,000    400,000   40.00     Trustee Alpha Stock Fund        1       24,000       500     24,500   2.45
Sample Oil Company Limited       1       200,000      -        200,000   20.00     Trustee Beta Islamic Fund       1       11,000       -       11,000   1.10
Ali Khan                         1        20,000      -         20,000    2.00     Trustee Gamma Fund              1       30,000       -       30,000   4.00`;
    expect(parseHolders([page(text)], 1_000_000)).toEqual([
      { name: 'Example Foundation', shares: 400_000 },
      { name: 'Sample Oil Company Limited', shares: 200_000 },
      { name: 'Trustee Alpha Stock Fund', shares: 24_500 },
      { name: 'Trustee Beta Islamic Fund', shares: 11_000 },
    ]);
  });

  it('proves a list without percentages by the sum below it, across pages, and drops folio numbers', () => {
    const first = `Category wise list of shareholders
  1    01875-39    DELTA BANK LIMITED                 50,000
  2    02246-42    EPSILON BANK LIMITED-TREASURY      30,000`;
    const second = `
  3    02295-39    ZETA INSURANCE COMPANY LIMITED     15,000
  4    02295-40    ETA MODARABA                        5,000
  5    02295-41    THETA PENSION FUND                  4,000
                                                     104,000
  1    02295-42    IOTA LIMITED                       90,000
                                                      91,000`;
    expect(parseHolders([page(first), page(second, 2)], 1_000_000).map(({ name }) => name)).toEqual([
      'DELTA BANK LIMITED', 'EPSILON BANK LIMITED-TREASURY', 'ZETA INSURANCE COMPANY LIMITED', 'ETA MODARABA', 'THETA PENSION FUND',
    ]);
  });

  it('names a private person only as a major shareholder', () => {
    const text = `Pattern of shareholding
Mrs. Sana Example      60,000    6.00%
Mr. Omar Sample        40,000    4.00%`;
    expect(parseHolders([page(text)], 1_000_000)).toEqual([{ name: 'Mrs. Sana Example', shares: 60_000 }]);
  });

  it('keeps the companies of a group rather than counting both', () => {
    const text = `Pattern of shareholding
Example Group (EG)                640,000    64.00%
Example Holdings Limited          500,000    50.00%
Example Cement Limited            140,000    14.00%`;
    expect(parseHolders([page(text)], 1_000_000).map(({ name }) => name)).toEqual(['Example Holdings Limited', 'Example Cement Limited']);
  });

  it("does not take a subsidiary's table, whose percentages are of other shares", () => {
    const own = `Pattern of shareholding
Example Foundation     437,000    43.70`;
    const subsidiary = `Pattern of Shareholding - Subsidiaries
Example Parent Limited        1,000,000    50.00
Sample Bank Limited             200,000    10.00
                              1,200,000`;
    expect(readHolders([page(own), page(subsidiary, 2)], 2_000_000, 1_000_000)).toEqual({ totalShares: 1_000_000, holders: [{ name: 'Example Foundation', shares: 437_000 }] });
  });
});
