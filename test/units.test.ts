import { describe, expect, it } from 'vitest';
import { proveFiling } from '../src/pipeline/proof.js';
import { buildStatements } from '../src/pipeline/filing.js';
import { linesAboveFigures, plainRupees, printedUnit, unitFromShareCapital } from '../src/pipeline/units.js';
import type { PageTables, TableCell } from '../src/pipeline/tables.js';

const over = (line: string) => printedUnit([], '', [line], []);
const rows = (...items: Array<[string, Array<number | null>]>) => items.map(([label, values]) => ({ label, headings: [], values }));

describe('the unit printed over the figures (U1)', () => {
  it.each([
    'EQUITY AND LIABILITIES Rupees "000" Rupees "000"',
    "Rupees 'OOO' Rupees 000'",
    '(Rs. ‘0005) (Rs. ‘OOOs)',
    "(Rupees in '600)",
    '(Rupees in "000")',
    "Amounts in PKR'000",
    "----------(PKR in '000)----------",
    'ASSETS ------------ Rupees ----------\n(000)      (000)',
  ])('reads thousands in %j', (line) => expect(over(line)).toBe(1_000));

  it.each(['-------- (Rupees) --------', 'Note ……………Rupees……………', 'Un-audited June 30, 2025 Rupees', 'ASSETS Note - - - Rupees - - -', '(all amounts in PKR)', 'FOR THE YEAR ENDED JUNE 30, 2026 (Expressed in Rupees)'])(
    'reads plain rupees in %j above the figures',
    (line) => expect(printedUnit([], '', [], [line])).toBe(1),
  );

  it('does not take a bare "(Rupees)" from below the figures: it is the earnings per share line\'s', () => {
    expect(over('(Rupees)')).toBeNull();
    const page = 'STATEMENT OF PROFIT OR LOSS\n   2025   2024\nRevenue   1,200,000   1,100,000\n   (Rupees)\nEarnings per share  1.20  1.10';
    expect(printedUnit([], '', [], linesAboveFigures(page))).toBeNull();
  });

  it('never reads a scale it cannot make out as plain rupees', () => {
    expect(printedUnit([], '', [], ['(Rupees in G0)'])).toBeNull();
    expect(plainRupees('Loan of Rupees 500,000 repaid')).toBe(false);
    expect(plainRupees('presented in Pakistan Rupees which is the functional currency')).toBe(false);
  });
});

describe('the unit the share capital line proves (U5)', () => {
  it('divides shares times par by the printed amount', () => {
    expect(unitFromShareCapital(rows(['75,000,000 (2025: 75,000,000) ordinary shares of Rs. 10/- each', [750_000, 750_000]]))).toBe(1_000);
    expect(unitFromShareCapital(rows(['200,000,000 (2023: 200,000,000) ordinary shares of Rs, 5/ each', [1_000, 1_000]]))).toBe(1_000_000);
    expect(unitFromShareCapital(rows(['40,000,000 Modaraba certificates of Rupees 10 each', [400_000_000, null]]))).toBe(1);
  });

  it('reads a caption printed over two rows', () => {
    expect(unitFromShareCapital(rows(['15,000,000 (December 31, 2022: 15,000,000)', [150_000, 150_000]], ['ordinary shares of Rs. 10 each', [null, null]]))).toBe(1_000);
  });

  it('proves nothing when the amount is another line\'s, or two lines disagree', () => {
    expect(unitFromShareCapital(rows(['75,000,000 ordinary shares of Rs. 10 each', [812_345, 790_000]]))).toBeNull();
    expect(unitFromShareCapital(rows(['75,000,000 ordinary shares of Rs. 10 each', [750_000, null]], ['50,000,000 ordinary shares of Rs. 10 each', [500_000_000, null]]))).toBeNull();
  });
});

describe('a statement whose unit nothing gives (U5)', () => {
  const cell = (row: number, col: number, text: string): TableCell => ({ row, col, rowSpan: 1, colSpan: 1, text, columnHeader: row === 0, rowHeader: false }) as TableCell;
  const balance = (unit: string, capital = 'Share capital'): PageTables => ({
    pageNumber: 1, method: 'docling-pdf', width: 600, height: 800,
    texts: [{ label: 'section_header', text: `STATEMENT OF FINANCIAL POSITION AS AT JUNE 30, 2025`, bbox: [50, 50, 500, 70] }, { label: 'text', text: unit, bbox: [400, 80, 500, 90] }],
    tables: [{ bbox: [50, 100, 550, 700], rows: 5, cols: 3, cells: [['', '2025', '2024'], ['Cash and bank balances', '900,000', '800,000'], ['Total assets', '900,000', '800,000'], [capital, '750,000', '750,000'], ['Total equity and liabilities', '900,000', '800,000']].flatMap((line, r) => line.map((text, c) => cell(r, c, text))) }],
  });
  const read = (page: PageTables) => buildStatements([{ statementType: 'balance_sheet', basis: 'unknown', pages: [1] }], [page], { periodEnded: '2025-06-30', annual: true }, null);

  it('is withheld, not published as rupees', () => {
    const tables = read(balance(''));
    const value = { statement: 'balance' as const, key: 'total_assets', periodEnd: '2025-06-30', months: 0, basis: 'unknown' as const, value: 900_000, page: 1, text: '' };
    const proved = proveFiling(tables, [value]);
    expect(proved.values).toEqual([]);
    expect(proved.unproven[0]!.reason).toMatch(/^U5/u);
  });

  it('is scaled by the capital line, even against the heading', () => {
    const [table] = read(balance('(Rupees)', '75,000,000 ordinary shares of Rs. 10 each'));
    expect(table).toMatchObject({ unitScale: 1_000, unitPrinted: true });
    expect(table!.problems.join()).toContain('share capital line proves x1000');
  });
});

describe('plain "Rupees" printed over figures in thousands (U6-U11)', () => {
  const cell = (row: number, col: number, text: string): TableCell => ({ row, col, rowSpan: 1, colSpan: 1, text, columnHeader: row === 0, rowHeader: false }) as TableCell;
  const page = (pageNumber: number, title: string, unit: string, lines: string[][]): PageTables => ({
    pageNumber, method: 'docling-pdf', width: 600, height: 800,
    texts: [{ label: 'section_header', text: title, bbox: [50, 50, 500, 70] }, { label: 'text', text: unit, bbox: [400, 80, 500, 90] }],
    tables: [{ bbox: [50, 100, 550, 700], rows: lines.length + 1, cols: 3, cells: [['', '2025', '2024'], ...lines].flatMap((line, r) => line.map((text, c) => cell(r, c, text))) }],
  });
  const read = (units: [string, string, string], capital: string, eps: string[], { listedShares, loss = ['(7,987)', '(8,447)'], closingCash = ['2,629', '2,410'], start = loss }: { listedShares?: number; loss?: string[]; closingCash?: string[]; start?: string[] } = {}) => buildStatements(
    [{ statementType: 'balance_sheet', basis: 'unknown', pages: [1] }, { statementType: 'income_statement', basis: 'unknown', pages: [2] }, { statementType: 'cash_flow', basis: 'unknown', pages: [3] }],
    [
      page(1, 'STATEMENT OF FINANCIAL POSITION AS AT JUNE 30, 2025', units[0], [['Cash and bank balances', '2,629', '2,410'], ['Issued share capital', capital, capital]]),
      page(2, 'STATEMENT OF PROFIT OR LOSS FOR THE YEAR ENDED JUNE 30, 2025', units[1], [['Loss before taxation', ...loss], ['Loss after taxation', ...loss], ['Loss per share - basic and diluted', ...eps]]),
      page(3, 'STATEMENT OF CASH FLOWS FOR THE YEAR ENDED JUNE 30, 2025', units[2], [['Loss before taxation', ...start], ['Cash and cash equivalents at the end of the year', ...closingCash]]),
    ],
    { periodEnded: '2025-06-30', annual: true, listedShares }, null,
  ).map((table) => [table.statementType, table.unitAssumed ? 'unknown' : table.unitScale]);

  it('is read as thousands when the loss per share leaves fewer shares than any listed company has', () => {
    expect(read(['Rupees', 'Rupees', 'Rupees'], '87,750', ['(0.91)', '(0.96)'])).toEqual([['balance_sheet', 1_000], ['income_statement', 1_000], ['cash_flow', 1_000]]);
  });

  it('is left alone when the paid-up capital does not agree: the decimal point of the loss per share can be lost', () => {
    expect(read(['Rupees', 'Rupees', 'Rupees'], '87,750,000', ['(0.91)', '(0.96)'])).toEqual([['balance_sheet', 1], ['income_statement', 1], ['cash_flow', 1]]);
  });

  const thousands: [string, string, string] = ["Rupees in '000", "Rupees in '000", "Rupees in '000"];
  const inRupees = { loss: ['(7,987,000)', '(8,447,000)'] };

  it('and the reverse: thousands printed over rupees, shown by the listed share count (U8)', () => {
    // 87,750,000 at Rs 10 a share is 8,775,000 shares.
    expect(read(thousands, '87,750,000', ['(0.91)', '(0.96)'], { ...inRupees, listedShares: 8_775_000 })).toEqual([['balance_sheet', 1], ['income_statement', 1], ['cash_flow', 1]]);
    expect(read(thousands, '87,750,000', ['(0.91)', '(0.96)'], inRupees)).toEqual([['balance_sheet', 1_000], ['income_statement', 1_000], ['cash_flow', 1_000]]);
    // Three shares apart from the count listed.
    expect(read(thousands, '87,750,030', ['0', '0'], { ...inRupees, listedShares: 8_775_000 })[0]).toEqual(['balance_sheet', 1]);
  });

  it('or by a share count far above the listed one, when shares were issued since (U9)', () => {
    expect(read(thousands, '87,750,000', ['(0.91)', '(0.96)'], { ...inRupees, listedShares: 12_000_000 })).toEqual([['balance_sheet', 1], ['income_statement', 1], ['cash_flow', 1]]);
    // A company that issued 400 times its shares since: a count far below the listed one says nothing.
    expect(read(['Rupees', 'Rupees', 'Rupees'], '87,750,000', ['(0.91)', '(0.96)'], { ...inRupees, listedShares: 3_510_000_000 })).toEqual([['balance_sheet', 1], ['income_statement', 1], ['cash_flow', 1]]);
  });

  it('gives its unit to a statement that prints none', () => {
    expect(read(['Rupees', "Rupees in '000", ''], '87,750,000', ['(0.91)', '(0.96)'], { ...inRupees, listedShares: 8_775_000, closingCash: ['1,111,000', '1,222,000'], start: ['(5,000,000)', '(6,000,000)'] })).toEqual([['balance_sheet', 1], ['income_statement', 1], ['cash_flow', 1]]);
  });

  it('settles a balance sheet alone, whose capital gives the share count of the income statement in thousands (U10)', () => {
    expect(read(['Rupees', "Rupees in '000", "Rupees in '000"], '87,750', ['(0.91)', '(0.96)'], { closingCash: ['1,111', '1,222'] })).toEqual([['balance_sheet', 1_000], ['income_statement', 1_000], ['cash_flow', 1_000]]);
  });

  it('reads a statement that prints no unit in the one near the listed share count, and its income statement with it (U11)', () => {
    // 5,250,400,000 at Rs 10 is 525 million shares, and so is 8,400,640,000 over 16.00; 640 million are listed today.
    const filing = { loss: ['8,400,640', '8,000,000'], closingCash: ['1,111,000', '1,222,000'] };
    expect(read(['', 'Rupees', ''], '5,250,400', ['16.00', '15.24'], { ...filing, listedShares: 640_000_000 })).toEqual([['balance_sheet', 1_000], ['income_statement', 1_000], ['cash_flow', 1_000]]);
    // Fifty times the shares since is as likely growth as a missing unit: nothing is settled.
    expect(read(['', 'Rupees', ''], '5,250,400', ['16.00', '15.24'], { ...filing, listedShares: 30_000_000 })).toEqual([['balance_sheet', 1], ['income_statement', 1], ['cash_flow', 1]]);
  });

  it('follows the statement that prints the same figures in thousands', () => {
    expect(read(["Rupees in '000", "Rupees in '000", 'Rupees'], '3,000,000', ['(0.03)', '(0.03)'])).toEqual([['balance_sheet', 1_000], ['income_statement', 1_000], ['cash_flow', 1_000]]);
  });
});
