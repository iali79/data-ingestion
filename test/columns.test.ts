import { describe, expect, it } from 'vitest';
import { buildStatementTable, describeColumns, expandShortDates } from '../src/pipeline/normalize.js';
import type { PageTable, PageTables, PageText, TableCell } from '../src/pipeline/tables.js';

const cell = (row: number, col: number, text: string, extra: Partial<TableCell> = {}): TableCell => ({ row, col, rowSpan: 1, colSpan: 1, text, columnHeader: false, rowHeader: false, rowSection: false, ...extra });
const text = (value: string, bbox: [number, number, number, number], label = 'text'): PageText => ({ label, text: value, bbox });
const periods = (columns: ReturnType<typeof describeColumns>) => columns.map((column) => `${column.periodEnd}/${column.months}/${column.kept}`);

/** Body rows of an invented two-column statement: label, then one figure per column. */
function body(from: number, lines: Array<[string, string, string]>): TableCell[] {
  return lines.flatMap(([label, current, prior], index) => [cell(from + index, 0, label), cell(from + index, 1, current), cell(from + index, 2, prior)]);
}

const BALANCE_ROWS: Array<[string, string, string]> = [
  ['Property, plant and equipment', '4,210', '4,385'],
  ['Stock in trade', '1,120', '980'],
  ['Total assets', '5,330', '5,365'],
];

function onePage(texts: PageText[], tables: PageTable[]): PageTables[] {
  return [{ pageNumber: 4, method: 'docling-pdf', width: 600, height: 840, texts, tables }];
}

describe('column dates printed without a day', () => {
  it('ends a month-and-year header on that month, not on the title date (a comparative "June 2026" is June)', () => {
    const columns = describeColumns(['September 2026 Rupees', 'June 2026 Rupees'], 'WIDGETCO LIMITED BALANCE SHEET AS AT SEPTEMBER 30, 2026', 'balance', { periodEnded: '2026-09-30' });
    expect(periods(columns)).toEqual(['2026-09-30/0/true', '2026-06-30/0/true']);
    expect(describeColumns(['Feb, 2028', 'Aug, 2027'], 'BALANCE SHEET', 'balance', { periodEnded: '2028-02-29' }).map((column) => column.periodEnd)).toEqual(['2028-02-29', '2027-08-31']);
  });

  it('reads a day joined to its month by a hyphen, or a year glued to the day, only with a four-digit year', () => {
    expect(expandShortDates('Unaudited Sep-30, 2026')).toBe('Unaudited Sep 30, 2026');
    expect(expandShortDates('Audited June-30, 2026')).toBe('Audited June 30, 2026');
    expect(expandShortDates('Half Year Ended March 31,2027 (Rupees)')).toBe('Half Year Ended March 31, 2027 (Rupees)');
    expect(expandShortDates('FOR THE PERIOD ENDED SEPTEMBER 30 ,2026')).toBe('FOR THE PERIOD ENDED SEPTEMBER 30, 2026');
    expect(expandShortDates('Jul-24 To Sep-24')).toBe('Jul-24 To Sep-24');
  });
});

describe('column periods printed as a range of days (C10)', () => {
  it('ends a "first to last" range on its end date and gives it the length it spans', () => {
    const quarter = describeColumns(['July 1 to September 30 2026 (Un-Audited)', 'July 1 to September 30 2025 (Un-Audited)'], 'WIDGETCO LIMITED STATEMENT OF PROFIT OR LOSS FOR THE QUARTER ENDED SEPTEMBER 30, 2026', 'income', { periodEnded: '2026-09-30', yearEndMonthDay: '-06-30' });
    expect(periods(quarter)).toEqual(['2026-09-30/3/true', '2025-09-30/3/true']);
    // A bank's interim profit and loss: year to date and quarter, the note column's word glued on.
    const bank = describeColumns(
      ["(Rupees in '000) January 01 to NoteSeptember 30, 2027", "(Rupees in '000) January 01 to September 2026", 'July 01 to 30,September 2027', 'July 01 to September 30, 2026'],
      'PROFIT AND LOSS ACCOUNT FOR THE NINE MONTHS ENDED SEPTEMBER 30, 2027',
      'income',
      { periodEnded: '2027-09-30' },
    );
    expect(periods(bank)).toEqual(['2027-09-30/9/true', '2026-09-30/9/true', '2027-09-30/3/true', '2026-09-30/3/true']);
  });

  it('gives a range that does not run from the first of a month to the last of one no length', () => {
    const columns = describeColumns(['July 15 to September 30 2026', 'July 1 to September 20 2025'], 'STATEMENT OF CASH FLOWS', 'cash_flow', { periodEnded: '2026-09-30', yearEndMonthDay: '-06-30' });
    expect(periods(columns)).toEqual(['2026-09-30/null/false', '2025-09-20/null/false']);
  });
});

describe('a column length printed only in the title', () => {
  it('takes the title\'s one printed length when the header prints none and the year-end is unknown', () => {
    const columns = describeColumns(['December 31, 2026 Rupees', 'December 31, 2025 Rupees'], 'STATEMENT OF CASH FLOWS FOR THE HALF YEAR ENDED DECEMBER 31, 2026', 'cash_flow', { periodEnded: '2026-12-31' });
    expect(periods(columns)).toEqual(['2026-12-31/6/true', '2025-12-31/6/true']);
    expect(describeColumns(['September 30, 2026'], 'PROFIT OR LOSS FOR THE 1ST QUARTER ENDED SEPTEMBER 30, 2026', 'income', { periodEnded: '2026-09-30' })[0]!.months).toBe(3);
  });

  it('does not read a title\'s quarter as three months: a cash flow "for the third quarter" is year to date', () => {
    const title = 'STATEMENT OF CASH FLOWS FOR THE THIRD QUARTER ENDED SEPTEMBER 30, 2026';
    expect(describeColumns(['September 30, 2026', 'September 30, 2025'], title, 'cash_flow', { periodEnded: '2026-09-30' }).map((column) => column.months)).toEqual([null, null]);
    expect(describeColumns(['September 30, 2026', 'September 30, 2025'], title, 'cash_flow', { periodEnded: '2026-09-30', yearEndMonthDay: '-12-31' }).map((column) => column.months)).toEqual([9, 9]);
  });

  it('trusts neither when the title\'s length and the months since the year-end disagree', () => {
    const columns = describeColumns(['March 31, 2027', 'March 31, 2026'], 'STATEMENT OF CASH FLOWS FOR THE NINE MONTHS ENDED MARCH 31, 2027', 'cash_flow', { periodEnded: '2027-03-31', yearEndMonthDay: '-12-31' });
    expect(periods(columns)).toEqual(['2027-03-31/null/false', '2026-03-31/null/false']);
  });
});

describe('header rows the table model did not flag', () => {
  it('reads a header row whose label cell holds the title and dating line, and whose date cells print the currency', () => {
    const table: PageTable = {
      bbox: [40, 80, 560, 400],
      rows: 5,
      cols: 3,
      cells: [
        cell(0, 0, 'BALANCE SHEET (UN-AUDITED) AS AT DECEMBER 31, 2026'),
        cell(0, 1, 'Unaudited December 31, 2026 Note Rupees', { columnHeader: true }),
        cell(0, 2, '(Audited) June 30, 2026 Rupees'),
        cell(1, 0, 'ASSETS'),
        ...body(2, BALANCE_ROWS),
      ],
    };
    const statement = buildStatementTable({ statementType: 'balance_sheet', basis: 'unknown', pages: [4] }, onePage([text('WIDGETCO MODARABA', [40, 40, 300, 60], 'section_header')], [table]), { periodEnded: '2026-12-31' });
    expect(statement.columns.map((column) => `${column.periodEnd}/${column.kept}`)).toEqual(['2026-12-31/true', '2026-06-30/true']);
    expect(statement.title).toContain('AS AT DECEMBER 31, 2026');
    expect(statement.rows.map((row) => row.label)).toEqual(['Property, plant and equipment', 'Stock in trade', 'Total assets']);
    expect(statement.rows[0]!.headings).toEqual(['BALANCE SHEET (UN-AUDITED)', 'ASSETS']);
  });

  it('keeps a first body row whose figures the table model flagged as column headers', () => {
    const table: PageTable = {
      bbox: [40, 80, 560, 400],
      rows: 4,
      cols: 3,
      cells: [
        cell(0, 0, 'Cash and balances with the central bank'), cell(0, 1, '88,412,905', { columnHeader: true }), cell(0, 2, '(1,207,330)', { columnHeader: true }),
        ...body(1, BALANCE_ROWS),
      ],
    };
    const texts = [text('STATEMENT OF FINANCIAL POSITION AS AT JUNE 30, 2027', [40, 40, 400, 60], 'section_header'), text('June 30, 2027 December 31, 2026', [400, 64, 550, 74])];
    const statement = buildStatementTable({ statementType: 'balance_sheet', basis: 'unknown', pages: [4] }, onePage(texts, [table]), { periodEnded: '2027-06-30' });
    expect(statement.rows[0]!.values).toEqual([88_412_905, -1_207_330]);
    expect(statement.columns.map((column) => column.periodEnd)).toEqual(['2027-06-30', '2026-12-31']);
  });

  it('does not let a later table on the page that prints other years re-date the statement\'s columns', () => {
    const statementTable: PageTable = { bbox: [40, 80, 560, 300], rows: 4, cols: 3, cells: [cell(0, 1, 'Jul-Sep 2026 Rupees', { columnHeader: true }), cell(0, 2, 'Jul-Sep 2025 Rupees', { columnHeader: true }), ...body(1, BALANCE_ROWS)] };
    const noteTable: PageTable = { bbox: [40, 500, 560, 600], rows: 3, cols: 3, cells: [cell(0, 1, 'Sep, 2026 Rupees', { columnHeader: true }), cell(0, 2, 'Jun, 2026 Rupees', { columnHeader: true }), cell(1, 0, 'Loan from a director'), cell(1, 1, '5,000'), cell(1, 2, '5,000'), cell(2, 0, 'Loan from another director'), cell(2, 1, '700'), cell(2, 2, '700')] };
    const statement = buildStatementTable({ statementType: 'cash_flow', basis: 'unknown', pages: [4] }, onePage([text('STATEMENT OF CASH FLOWS FOR THE QUARTER ENDED SEPTEMBER 30, 2026', [40, 40, 500, 60], 'section_header')], [statementTable, noteTable]), { periodEnded: '2026-09-30' });
    expect(statement.columns.map((column) => `${column.periodEnd}/${column.months}/${column.kept}`)).toEqual(['2026-09-30/3/true', '2025-09-30/3/true']);
  });
});

describe('column headers printed above the table (C11)', () => {
  // A grid whose header row holds only the note and the unit: the dates were left on the page.
  const grid = (top: number): PageTable => ({
    bbox: [40, top, 560, 500],
    rows: 4,
    cols: 3,
    cells: [cell(0, 1, "(Rupees in '000)", { columnHeader: true, colSpan: 2 }), ...body(1, BALANCE_ROWS)],
  });
  const title = text('WIDGETCO LIMITED STATEMENT OF FINANCIAL POSITION', [40, 40, 400, 60], 'section_header');
  const dating = text('AS AT MARCH 31, 2027', [40, 62, 200, 72]);
  const build = (texts: PageText[], tables: PageTable[] = [grid(130)]) =>
    buildStatementTable({ statementType: 'balance_sheet', basis: 'unknown', pages: [4] }, onePage(texts, tables), { periodEnded: '2027-03-31' });

  it('gives each column the date and year printed over it, measured against the line of years', () => {
    const statement = build([title, dating, text('Un-audited', [400, 80, 450, 88]), text('March 31', [405, 92, 445, 100]), text('2027', [415, 104, 435, 112]), text('Audited', [490, 80, 530, 88]), text('December 31', [480, 92, 540, 100]), text('2026', [500, 104, 520, 112])]);
    expect(statement.columns.map((column) => `${column.periodEnd}/${column.kept}`)).toEqual(['2027-03-31/true', '2026-12-31/true']);
    expect(statement.problems).toContain('column headers on p.4 read from the lines printed above the table');
  });

  it('gives a length printed over several columns to the columns it spans', () => {
    const texts = [
      text('PROFIT OR LOSS FOR THE HALF YEAR ENDED MARCH 31, 2027', [40, 40, 420, 60], 'section_header'),
      text('Half year ended', [280, 70, 350, 78]), text('October 01 to March 31', [270, 80, 360, 88]), text('2027', [285, 92, 305, 100]), text('2026', [330, 92, 350, 100]),
      text('Quarter ended', [390, 70, 455, 78]), text('January 01 to March 31', [380, 80, 465, 88]), text('2027', [390, 92, 410, 100]), text('2026', [435, 92, 455, 100]),
    ];
    const table: PageTable = {
      bbox: [40, 104, 470, 400],
      rows: 3,
      cols: 5,
      cells: [cell(0, 1, '---- (Rupees in thousand) ----', { columnHeader: true, colSpan: 4 }), cell(1, 0, 'Sales'), cell(1, 1, '9,100'), cell(1, 2, '8,400'), cell(1, 3, '4,700'), cell(1, 4, '4,100'), cell(2, 0, 'Cost of sales'), cell(2, 1, '(7,000)'), cell(2, 2, '(6,600)'), cell(2, 3, '(3,500)'), cell(2, 4, '(3,300)')],
    };
    const statement = buildStatementTable({ statementType: 'income_statement', basis: 'unknown', pages: [4] }, onePage(texts, [table]), { periodEnded: '2027-03-31' });
    expect(statement.columns.map((column) => `${column.periodEnd}/${column.months}/${column.kept}`)).toEqual(['2027-03-31/6/true', '2026-03-31/6/true', '2027-03-31/3/true', '2026-03-31/3/true']);
  });

  it('shares two lengths over four dated columns only when the dates repeat under them', () => {
    const table: PageTable = {
      bbox: [40, 104, 470, 400],
      rows: 3,
      cols: 5,
      cells: [cell(0, 1, 'Rupees', { columnHeader: true }), cell(1, 0, 'Sales'), cell(1, 1, '9,100'), cell(1, 2, '8,400'), cell(1, 3, '4,700'), cell(1, 4, '4,100'), cell(2, 0, 'Cost of sales'), cell(2, 1, '(7,000)'), cell(2, 2, '(6,600)'), cell(2, 3, '(3,500)'), cell(2, 4, '(3,300)')],
    };
    const columns = (dates: string) =>
      buildStatementTable({ statementType: 'income_statement', basis: 'unknown', pages: [4] }, onePage([text('STATEMENT OF PROFIT OR LOSS', [40, 40, 300, 60], 'section_header'), text('Nine months ended Three months ended', [250, 76, 450, 84]), text(dates, [170, 92, 460, 100])], [table]), { periodEnded: '2027-06-30', yearEndMonthDay: '-09-30' })
        .columns.map((column) => `${column.periodEnd}/${column.months}/${column.kept}`);
    expect(columns('Note 30-Jun-27 30-Jun-26 30-Jun-27 30-Jun-26')).toEqual(['2027-06-30/9/true', '2026-06-30/9/true', '2027-06-30/3/true', '2026-06-30/3/true']);
    expect(columns('Note 30-Jun-27 30-Jun-26 30-Jun-25 30-Jun-24').some((column) => column.includes('/3/'))).toBe(false);
  });

  it('reads past the note column\'s "Note" printed just left of the values on the line of years', () => {
    const statement = build([title, dating, text('Quarter ended March 31,', [400, 90, 540, 98]), text('Note', [330, 104, 350, 112]), text('2027', [415, 104, 435, 112]), text('2026', [500, 104, 520, 112])]);
    expect(statement.columns.map((column) => column.periodEnd)).toEqual(['2027-03-31', '2026-03-31']);
  });

  it('reads one line printing a date per column left to right', () => {
    const statement = build([title, dating, text('March 31, 2027 December 31, 2026', [400, 110, 540, 120])]);
    expect(statement.columns.map((column) => column.periodEnd)).toEqual(['2027-03-31', '2026-12-31']);
  });

  it('reads a header-only table set just above the statement\'s table', () => {
    const header: PageTable = { bbox: [400, 100, 560, 130], rows: 2, cols: 2, cells: [cell(0, 0, 'March 31, 2027'), cell(0, 1, 'December 31, 2026'), cell(1, 0, '(Un-audited)'), cell(1, 1, '(Audited)')] };
    const statement = build([title, dating], [grid(130), header]);
    expect(statement.columns.map((column) => column.periodEnd)).toEqual(['2027-03-31', '2026-12-31']);
    expect(statement.problems).toContain('column headers on p.4 read from the header table printed above the table');
  });

  it('uses nothing when the lines above do not give every column exactly one year', () => {
    // One year for two columns: which column it heads is not printed, so neither is dated.
    const statement = build([title, dating, text('March 31', [405, 92, 445, 100]), text('2027', [415, 104, 435, 112])]);
    expect(statement.columns.map((column) => column.reason)).toEqual(['column period not printed', 'column period not printed']);
    // A date set over both columns and another over the second: the second column has two dates.
    const twoDates = build([title, dating, text('March 31', [400, 80, 540, 88]), text('December 31', [480, 92, 540, 100]), text('2027', [415, 104, 435, 112]), text('2026', [500, 104, 520, 112])]);
    expect(twoDates.columns.map((column) => column.kept)).toEqual([false, false]);
    // The title's date, left of the value columns, is no column's header.
    const titleOnly = build([text('STATEMENT OF FINANCIAL POSITION AS AT MARCH 31, 2027 2026', [40, 100, 560, 120], 'section_header')]);
    expect(titleOnly.columns.map((column) => column.kept)).toEqual([false, false]);
  });
});

describe('a comparative dated after the statement (C17)', () => {
  it('is a misprint and is not kept; where no column has the filing\u2019s date, the filing\u2019s date is the one in doubt', () => {
    const kept = (periodEnded: string) => describeColumns(['March 31, 2026', 'June 30, 2026'], 'STATEMENT OF FINANCIAL POSITION AS AT MARCH 31, 2026', 'balance', { periodEnded }).filter((column) => column.kept).map((column) => column.periodEnd);
    expect(kept('2026-03-31')).toEqual(['2026-03-31']);
    expect(kept('2025-12-31')).toEqual(['2026-03-31', '2026-06-30']);
  });
});

describe('a balance sheet whose column headings print no year (C24)', () => {
  const dated = (first: string, second: string, filing = { periodEnded: '2026-09-30' }) =>
    describeColumns([first, second], 'STATEMENT OF FINANCIAL POSITION AS AT SEPTEMBER 30, 2026', 'balance', { yearEndMonthDay: null, ...filing }).map((column) => (column.kept ? column.periodEnd : null));

  it('takes the title\'s year, and the last such day before it for the comparative', () => {
    expect(dated('Un-audited September 30,', 'Audited December 31,')).toEqual(['2026-09-30', '2025-12-31']);
    expect(dated('Un-audited September 30,', 'Audited June 30,')).toEqual(['2026-09-30', '2026-06-30']);
  });

  it('stays undated when the first column is not the title\'s day, or the filing is another period\'s', () => {
    expect(dated('December 31,', 'September 30,')).toEqual([null, null]);
    expect(dated('September 30,', 'December 31,', { periodEnded: '2026-06-30' })).toEqual([null, null]);
  });
});
