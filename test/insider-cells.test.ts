import { describe, expect, it } from 'vitest';
import { DocumentExtractionError } from '../src/errors.js';
import { parseInsiderDisclosure } from '../src/insider.js';
import { processTask } from '../src/process.js';
import { CELL } from '../src/ruled.js';

const row = (...cells: string[]) => `${CELL}${cells.join(CELL)}${CELL}`;
const TITLES = row('Sr.', 'Name of Relevant Person{s} with Description', 'Form of Share Certificate{s)', 'Market', 'Date', 'Nature', 'No. of Share{s)', 'Rate', 'Cumulative No. of Share{s)', 'Cumulative Percentage');
const read = (lines: string[], publishedAt = '2025-10-20') => parseInsiderDisclosure(lines.join('\n'), { publishedAt: new Date(publishedAt), ocr: true });

describe('a ruled disclosure, read by its cells', () => {
  it('takes every field from its own column', () => {
    expect(read([TITLES, row('1', 'Sample Person {Executive Director)', 'CDC', 'Ready', '2025-10-17', 'SELL', '1000', '12,01', '0', '0,00')])).toEqual([
      expect.objectContaining({ date: '2025-10-17', person: 'Sample Person', designation: 'Executive Director', nature: 'sell', quantity: 1000, rate: 12.01, market: 'Ready', cumulativeShares: 0, cumulativePercent: 0 }),
    ]);
  });

  it('reads a whole-rupee rate as the rate, not as the holding', () => {
    const [trade] = read([TITLES, row('1', 'Sample Person (Executive)', 'CDC', 'Ready', '2025-10-17', 'BUY', '500', '117', '1,500', '0.02')]);
    expect(trade).toMatchObject({ quantity: 500, rate: 117, cumulativeShares: 1500 });
  });

  it('keeps "CDC" in a holder\'s name and skips a row that names nobody', () => {
    const trades = read([
      TITLES,
      row('1', 'CDC - TRUSTEE SAMPLE TRUST (Substantial Shareholder}', 'CDC', 'Ready', '2025-10-17', 'SELL', '3500', '1607.14', '5047919', '10.74'),
      row('2', 'null', 'CDC', 'Ready', '2025-10-17', 'BUY', '1000', '111.50', '1000', '0.00'),
    ]);
    expect(trades.map((t) => t.person)).toEqual(['CDC - TRUSTEE SAMPLE TRUST']);
  });

  it('reads price before shares when the titles say so, about the person the letter names', () => {
    const trades = read(
      ['This is to inform you that Mr. Sample Holder, Director of Example Limited has bought the', 'shares as per following details:-', row('S. No.', 'Trade Date', 'Price', 'No of shares', 'To/From', 'Nature'), row('1.', 'March 12, 2019', '200.0000', '300', 'CDC', 'Buy')],
      '2019-03-14',
    );
    expect(trades).toEqual([expect.objectContaining({ date: '2019-03-12', person: 'Mr. Sample Holder', designation: 'Director', quantity: 300, rate: 200, nature: 'buy' })]);
  });

  it('takes the kind of trade from the titles of a table that has no column for it', () => {
    const trades = read([row('Buyer', 'Date', 'No. of Shares', 'Rate', 'Form of Share Certificates', 'Market'), row('Sample Person', 'July 3, 2025', '55,000', '8.06', 'CDC', 'Ready')], '2025-07-07');
    expect(trades).toEqual([expect.objectContaining({ nature: 'buy', quantity: 55_000, rate: 8.06, person: 'Sample Person' })]);
  });

  it('does not turn shares that were read badly into a number', () => {
    expect(read([TITLES, row('1', 'Sample Person (Executive)', 'CDC', 'Ready', '2025-10-17', 'BUY', '8,440 bse See', '66.16', '', '')])).toEqual([]);
    expect(read([TITLES, row('1', 'Sample Person (Executive)', 'CDC', 'Ready', '2025-10-17', 'BUY', '12,34', '66.16', '', '')])).toEqual([]);
  });

  it('records an inheritance as neither a buy nor a sale', () => {
    expect(read([TITLES, row('1', 'Mrs, Sample Person (Spouse of Example Person: Executive Director)', 'CDC', 'N/A', '2025-10-16', 'Inheritance-In', '8134', '0.00', '36982', '0.07')])).toEqual([
      expect.objectContaining({ person: 'Mrs. Sample Person', nature: 'other', quantity: 8134, rate: null }),
    ]);
  });
});

it('counts a table printed twice once, and fits a row with a margin cell to the titles', () => {
  const trade = ['1', 'Sample Person (Executive)', 'CDC', 'Ready', '2025-10-17', 'BUY', '356,050', '7.10', '2,056,050', '1.38'];
  expect(read([TITLES, row(...trade), TITLES, row('', ...trade)])).toEqual([expect.objectContaining({ quantity: 356_050, rate: 7.1, cumulativeShares: 2_056_050 })]);
});

it('keeps two equal trades of one table', () => {
  const trade = ['Sample Person (Executive)', 'CDC', 'Ready', '2025-10-17', 'BUY', '5', '8020.00', '125', '0.00'];
  expect(read([TITLES, row('1', ...trade), row('2', ...trade)])).toHaveLength(2);
});

it('fits a row with a blank serial number and an untitled last column', () => {
  const titles = row('S.#', 'Name of Person', 'Date', 'Nature', 'No. of shares', 'Rate', 'Form of share certificates');
  const trades = read([titles, row('', 'Mr. Sample Nawaz — Alternate Director)', 'Oct 14, 2025', 'Purchased', '5,000', '355.2237', 'Electronic', 'Shares purchased from Market')]);
  expect(trades).toEqual([expect.objectContaining({ person: 'Mr. Sample Nawaz', designation: 'Alternate Director', quantity: 5000, rate: 355.2237 })]);
});

describe('what a scan does to a cell', () => {
  const cells = (name: string, date: string, shares: string) => row('1', name, 'CDC', 'Ready', date, 'BUY', shares, '13.05', '300005', '0.09');

  it('drops the stray first stroke of a capital', () => {
    const names = ['Sample vWarraich (Independent Director)', 'jJane Sample (Executive)', 'Sample zZeshan (Executive)', 'Mr. Sample Nawaz — Alternate Director)'];
    expect(read([TITLES, ...names.map((name) => cells(name, '2025-10-17', '15000'))]).map((t) => t.person)).toEqual(['Sample Warraich', 'Jane Sample', 'Sample Zeshan', 'Mr. Sample Nawaz']);
  });

  it('joins a year broken by a narrow column', () => {
    expect(read([TITLES, cells('Sample Person (Executive)', '16.10.202 5', '15000')])[0]?.date).toBe('2025-10-16');
  });

  it('does not look for a badly read count elsewhere on the page', () => {
    const letter = 'Nature    No. of Shares   Rate\nSample Person   CDC   Ready   17-10-2025   Buy   4 584   13.05';
    expect(read([letter])).toHaveLength(1);
    expect(read([letter, TITLES, cells('Sample Person (Executive)', '2025-10-17', '4L,584')])).toEqual([]);
  });

  it('takes the second column of share counts as the holding', () => {
    const titles = row('Name of person', 'Date', 'Nature', 'No. of Shares', 'Rate', 'Number of Shares', 'Percentage');
    const [trade] = read([titles, row('Sample Person', '16-10-25', 'Sale', '300,000', '7.74', '1,756,050', '1.182')]);
    expect(trade).toMatchObject({ quantity: 300_000, cumulativeShares: 1_756_050 });
  });
});

describe('a disclosure without a table', () => {
  it('reads one trade written as a list', () => {
    const trades = read(
      ['This is to inform you that Dr. Sample Doctor, Chief Medical Officer, Example Hospital', 'Limited, has notified us regarding purchase of 1,020 shares of the Company.', 'Date   23-11-2022', 'Number  of Shares   1020', 'Price   Rs. 130.00 per share', 'Form of Share Certificate   Physical', 'Nature  of transaction   Shares Bought'],
      '2022-11-25',
    );
    expect(trades).toEqual([expect.objectContaining({ date: '2022-11-23', person: 'Dr. Sample Doctor', designation: 'Chief Medical Officer', nature: 'buy', quantity: 1020, rate: 130 })]);
  });

  it('refuses a list that gives two different counts', () => {
    expect(read(['We inform you that Dr. Sample Doctor, Director, has sold shares.', 'Date   23-11-2022', 'Number of Shares   1020', 'Number of Shares   2010', 'Nature of transaction   Shares Sold'], '2022-11-25')).toEqual([]);
  });

  it('reads one trade told in a sentence', () => {
    const trades = read(['Please be informed that Example Investments (Private) Limited has purchased 55,000 Shares of Sample Foods Limited on', 'October 03, 2019 at the rate of Rs. 5,000 per share.'], '2019-10-15');
    expect(trades).toEqual([expect.objectContaining({ date: '2019-10-03', person: 'Example Investments (Private) Limited', nature: 'buy', quantity: 55_000, rate: 5000 })]);
  });
});

it('fails a disclosure whose document could not be downloaded, so it is tried again', async () => {
  const task = {
    kind: 'corporate_action_notice', id: '1', leaseToken: 'x'.repeat(64), sourceUrl: 'https://dps.psx.com.pk/download/document/1.pdf',
    context: { symbol: 'ABC', instrumentId: '1', publishedAt: '2025-10-20T00:00:00Z', title: 'Disclosure of Interest by a Director' },
  } as never;
  const result = await processTask(task, { obtain: async () => { throw new DocumentExtractionError('download_failed', 'timed out'); } });
  expect(result).toMatchObject({ outcome: 'failed', error: { code: 'download_failed' } });
});
