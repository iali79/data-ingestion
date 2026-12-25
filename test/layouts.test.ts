import { describe, expect, it } from 'vitest';
import type { PageAnalysis } from '../src/pipeline/analyse.js';
import { classifyPages, type SelectedStatement } from '../src/pipeline/classify.js';
import { matchRows } from '../src/pipeline/labels.js';
import { buildStatementTable, describeColumns, expandShortDates, parseFigure, printedYearEnd, type StatementRow } from '../src/pipeline/normalize.js';
import type { PageTable, PageTables } from '../src/pipeline/tables.js';
import { readSides, type Word } from '../src/pipeline/words-grid.js';

const row = (label: string, cells: string[], headings: string[] = []): StatementRow => ({ id: `${label}|${cells[0]}`, page: 1, label, cells, values: cells.map(parseFigure), note: null, headings, ocr: false });
const items = (kind: 'income' | 'balance' | 'cash_flow', rows: StatementRow[]) => Object.fromEntries(matchRows(kind, rows).matches.map((match) => [match.items.join('+'), match.row.values[0]]));

describe('a cash flow captioned by dates and without "net"', () => {
  const flow = (operating: StatementRow[]) => [
    ...operating,
    row('Capital expenditure', ['(300)'], ['CASH FLOWS FROM INVESTING ACTIVITIES']),
    row('Cash used in investing activities', ['(300)']),
    row('Dividend paid', ['(50)'], ['CASH FLOWS FROM FINANCING ACTIVITIES']),
    row('INCREASE IN CASH AND CASH EQUIVALENTS', ['250']),
    row('CASH AND CASH EQUIVALENTS AT JULY 01,', ['1,000']),
    row('EFFECT OF EXCHANGE RATE CHANGES', ['(20)']),
    row('CASH AND CASH EQUIVALENTS AT SEP 30,', ['1,230']),
  ];

  it('reads opening, closing, exchange and section totals', () => {
    const rows = flow([row('Receipts from customers', ['600'], ['CASH FLOWS FROM OPERATING ACTIVITIES']), row('Cash provided by operating activities', ['600'])]);
    expect(items('cash_flow', rows)).toMatchObject({ cash_from_operations: 600, cash_from_investing: -300, net_change_in_cash: 250, cash_at_beginning: 1000, fx_adjustments: -20, cash_at_end: 1230 });
  });

  it('does not take the cash generated before tax and finance cost for the section total', () => {
    const rows = flow([row('Cash generated from operating activities', ['700'], ['CASH FLOWS FROM OPERATING ACTIVITIES']), row('Income tax paid', ['(100)'])]);
    expect(items('cash_flow', rows)).not.toHaveProperty('cash_from_operations');
  });
});

describe('cash flow section totals under other wordings and layouts', () => {
  const flow = (operating: StatementRow, investing: StatementRow[], financing: StatementRow[], change = '(870)') => [
    row('Receipts from customers', ['1,200'], ['CASH FLOWS FROM OPERATING ACTIVITIES']),
    row('Income tax paid', ['(200)']),
    operating,
    row('Property, plant and equipment', ['(500)'], ['CASH FLOWS FROM INVESTING ACTIVITIES']),
    row('Interest received', ['30']),
    ...investing,
    ...financing,
    row('Net decrease in cash and cash equivalents', [change]),
  ];
  const financing = [row('Finance cost paid', ['(400)'], ['CASH FLOWS FROM FINANCING ACTIVITIES']), row('Dividend paid', ['(1,000)'])];
  const totals = { cash_from_operations: 1000, cash_from_investing: -470, cash_from_financing: -1400, net_change_in_cash: -870 };

  it.each([
    ['Cash generated from operating activities', 'Cash utilized in investing activities', 'Cash utilized in financing activities'],
    ['Net cash inflows / (outflows) from operating activities', 'Net cash outflows from investing activities', 'Net cash (utilised) in / generated from financing activities'],
    ['Net cash (used)/generated in operating activities', 'Not cash used in investing activities', 'Net cash from / (used in) nancing activities'],
    ['Net cash generated from operating activities ( A )', 'Net cash flows towards investing activities ( B )', 'Net cash used in financing activities ( C )'],
    ['Net cash from / (used in) opera ng ac vi es', 'Net cash (used in) / from inves ng ac vi es', 'Net cash from financing ac vi es'],
    ['', '', ''],
  ])('reads %j, %j and %j', (operating, investing, financed) => {
    const rows = flow(row(operating, ['1,000']), [row(investing, ['(470)'])], [...financing, row(financed, ['(1,400)'])]);
    expect(items('cash_flow', rows)).toMatchObject(totals);
  });

  it('takes the only line of a section as its total, and keeps what the line is', () => {
    const rows = flow(row('Cash provided by operating activities', ['1,000']), [row('Cash used in investing activities', ['(470)'])], [row('Dividend paid', ['(1,400)'], ['CASH FLOWS FROM FINANCING ACTIVITIES'])]);
    expect(items('cash_flow', rows)).toMatchObject({ ...totals, dividends_paid: -1400 });
  });

  it('takes neither of two net lines of one section, nor an insurer\'s "other operating activities"', () => {
    const rows = flow(row('Net cash flow from other operating activities', ['1,000']), [row('Net cash utilized in investing activities', ['(500)']), row('Net cash utilised in investing activities', ['(470)'])], financing);
    expect(items('cash_flow', rows)).not.toHaveProperty('cash_from_operations');
    expect(items('cash_flow', rows)).not.toHaveProperty('cash_from_investing');
  });
});

describe('a section total printed with no caption under a captioned part', () => {
  const rows = (total: string) => [
    row('Cash flows from operations', ['(868)', '20,880'], ['CASH FLOWS FROM OPERATING ACTIVITIES']),
    row('Purchase of investments', ['(4,784)', '(10,584)']),
    row('Net cash generated from/(used in) operating activities', ['(4,784)', '(10,584)']),
    row('', [total, '10,296']),
    row('CASH FLOWS FROM INVESTING ACTIVITIES', ['-', '-']),
    row('Net increase / (decrease) in cash and cash equivalents', ['(5,652)', '10,296']),
  ];

  it('takes the uncaptioned line when it adds the captioned part to an earlier line', () => {
    expect(items('cash_flow', rows('(5,652)'))).toMatchObject({ cash_from_operations: -5652, cash_from_investing: 0, net_change_in_cash: -5652 });
  });

  it('keeps the captioned line when the uncaptioned one does not add up in every column', () => {
    expect(items('cash_flow', rows('(5,952)'))).toMatchObject({ cash_from_operations: -4784 });
  });
});

it('takes an insurer\u2019s total over all operating activities, not its last part', () => {
  const rows = [row('Net cash flow from underwriting activities', ['(1,544)']), row('Net cash flow from operating activities', ['(58,505)']), row('Total cash from all operating activities', ['(60,049)'])];
  expect(items('cash_flow', rows)).toMatchObject({ cash_from_operations: -60_049 });
});

describe('a net change in cash printed with no caption', () => {
  const rows = (change: string) => [
    row('Net cash generated from investing activities', ['8']),
    { ...row('', [change]), id: 'change' },
    row('Cash and cash equivalents at the beginning of the year', ['1,547']),
    row('Cash and cash equivalents at the end of the year', ['99']),
  ];

  it('is the line that leads from opening to closing cash', () => {
    expect(items('cash_flow', rows('(1,448)'))).toMatchObject({ net_change_in_cash: -1448 });
    expect(items('cash_flow', rows('(1,398)'))).not.toHaveProperty('net_change_in_cash');
  });
});

describe('other wordings of the lines a statement is proven by', () => {
  it.each([
    ['cash_at_beginning', 'Cash and cash equivalents at beginning of period'],
    ['cash_at_end', 'Cash and cash equivalents - at end of the period'],
    ['cash_from_operations', 'Net cash (outflow) / inflow from operating activities'],
    ['cash_from_investing', 'Net cash inflow / (outflow) from investing activities'],
    ['cash_from_financing', 'Net used in financing activities'],
    ['cash_from_operations', 'Total cash flows from all operating activities'],
    ['net_change_in_cash', 'Net cash flows from all activities'],
    ['cash_at_end', 'Cash and bank balances at the period ended September 30, 2026'],
    ['cash_from_financing', 'Net cash flows( used in) financing activities'],
  ])('%s: %s', (item, label) => {
    expect(items('cash_flow', [row(label, ['5,000'])])).toEqual({ [item]: 5000 });
  });
});

describe('totals and lines a caption alone misleads about', () => {
  it('gives the grand total printed on the contingencies line back to the sheet', () => {
    const cells = [['Reserves', '400', '300'], ['Trade payables', '200', '100'], ['CONTINGENCIES AND COMMITMENTS', '- 1,600,000', '- 1,400,000']];
    const page: PageTables = { pageNumber: 1, method: 'docling-ocr', width: 595, height: 842, texts: [], tables: [{ bbox: [0, 0, 500, 500], rows: 3, cols: 3, cells: cells.flatMap((line, r) => line.map((text, col) => ({ row: r, col, rowSpan: 1, colSpan: 1, text, columnHeader: false, rowHeader: false, rowSection: false }))) }] };
    const last = buildStatementTable({ statementType: 'balance_sheet', basis: 'unknown', pages: [1] }, [page], { periodEnded: '2026' }).rows.at(-1)!;
    expect([last.label, last.values]).toEqual(['', [1_600_000, 1_400_000]]);
  });

  it('finds uncaptioned total assets under "FIXED ASSETS" and "CURRENT ASSETS"', () => {
    const rows = [
      row('Share capital', ['400'], ['SHARE CAPITAL AND RESERVES']), row('Trade and other payables', ['200'], ['CURRENT LIABILITIES']), row('', ['600']),
      row('Property, plant and equipment', ['250'], ['FIXED ASSETS']), row('LONG TERM LOANS AND ADVANCES', ['50']),
      row('Trade debts', ['300'], ['CURRENT ASSETS']), row('', ['600']),
    ];
    expect(items('balance', rows).total_assets).toBe(600);
  });

  it('reads "Operating income" as profit only below the lines it is struck from', () => {
    expect(items('income', [row('Operating income', ['900']), row('Administrative expenses', ['(300)'])])).not.toHaveProperty('operating_profit');
    expect(items('income', [row('Revenue', ['900']), row('Operating income', ['600'])]).operating_profit).toBe(600);
  });
});

describe('dates the table model leaves out', () => {
  const table: PageTable = {
    bbox: [50, 130, 540, 600], rows: 5, cols: 3,
    cells: [['', '2026', '2025'], ['Plant', '1,000', '900'], ['Stock', '2,000', '1,800'], ['Trade debts', '3,000', '2,700'], ['Total assets', '6,000', '5,400']]
      .flatMap((cells, r) => cells.map((text, col) => ({ row: r, col, rowSpan: 1, colSpan: 1, text, columnHeader: r === 0, rowHeader: false, rowSection: false }))),
  };
  const page: PageTables = { pageNumber: 1, method: 'docling-pdf', width: 595, height: 842, texts: [], tables: [table] };
  const statement: SelectedStatement = { statementType: 'balance_sheet', basis: 'unknown', pages: [1] };
  const dates = (text: string, fiscalYearEnd: string | null = null) => buildStatementTable(statement, [page], { periodEnded: '2026', fiscalYearEnd }, () => text).columns.map((column) => column.periodEnd);
  const body = 'Plant   1,000   1,900';

  it("takes the dating line from the page's text (C20)", () => {
    expect(dates(`STATEMENT OF FINANCIAL POSITION\nAS AT JUNE 30, 2026\n   2026   2025\n${body}`)).toEqual(['2026-06-30', '2025-06-30']);
    expect(dates(`AS AT JUNE 30, 2026\nAS AT DECEMBER 31, 2026\n${body}`)).toEqual([null, null]);
    expect(dates(`${body}\nAS AT JUNE 30, 2026`)).toEqual([null, null]);
  });

  it('takes the year-end the report prints throughout, and none that is contested (C21)', () => {
    const notes = (day: string, count: number) => Array.from({ length: count }, () => `NOTES FOR THE YEAR ENDED ${day}, 2026`);
    expect(printedYearEnd([...notes('JUNE 30', 20), ...notes('DECEMBER 31', 1)], '2026')).toBe('-06-30');
    expect(printedYearEnd([...notes('JUNE 30', 6), ...notes('DECEMBER 31', 4)], '2026')).toBeNull();
    expect(printedYearEnd(notes('JUNE 30', 20), '2025')).toBeNull();
    expect(dates(body, '-06-30')).toEqual(['2026-06-30', '2025-06-30']);
  });

  it('reads "June-26 June-25" over two columns as two years, and leaves two months alone', () => {
    expect(expandShortDates('June-26              June-25')).toBe('June 2026              June 2025');
    expect(expandShortDates('Jun-26   Jul-26')).toBe('Jun-26   Jul-26');
  });

  it('reads "Sep-2026" as a month and its year', () => {
    expect(describeColumns(['Sep-2026', 'June-2026'], 'BALANCE SHEET AS AT SEPTEMBER 30, 2026', 'balance', { periodEnded: '2026-09-30' }).map((column) => column.periodEnd)).toEqual(['2026-09-30', '2026-06-30']);
  });
});

describe('a caption printed a line above its figures (R13)', () => {
  const cells = [['ASSETS', '', ''], ['Trade debts', '100', '90'], ['Advance income tax', '', ''], ['', '30', '20'], ['Total assets', '130', '110']];
  const page: PageTables = { pageNumber: 1, method: 'pdf-words', width: 595, height: 842, texts: [], tables: [{ bbox: [0, 0, 500, 500], rows: 5, cols: 3, cells: cells.flatMap((line, r) => line.map((text, col) => ({ row: r, col, rowSpan: 1, colSpan: 1, text, columnHeader: false, rowHeader: false, rowSection: false }))) }] };
  const labels = (text: string) => buildStatementTable({ statementType: 'balance_sheet', basis: 'unknown', pages: [1] }, [page], { periodEnded: '2026' }, () => text).rows.map((item) => item.label);

  it('names the figures below a bare caption', () => {
    expect(labels('Deferred grant   Advance income tax\n      30     20')).toContain('Advance income tax');
  });

  it('leaves a total alone when the line above has figures of its own the grid lost', () => {
    expect(labels('Advance income tax    7,077   9,050\n      30     20')).not.toContain('Advance income tax');
  });
});

describe('a balance sheet whose two sides stand close together (T4)', () => {
  const at = (text: string, x: number, y: number, right = false): Word[] => {
    const width = text.length * 4;
    let left = right ? x - width : x;
    return text.split(' ').map((part) => {
      const word = { text: part, xMin: left, xMax: left + part.length * 4, yMin: y - 7, yMax: y };
      left = word.xMax + 2;
      return word;
    });
  };
  const side = (captions: string[], x: number, columns: [number, number], first: number) =>
    captions.flatMap((caption, index) => [...at(caption, x, 100 + index * 12), ...(index === 0 ? [] : [...at(`${first + index},111`, columns[0], 100 + index * 12, true), ...at(`${first + index},222`, columns[1], 100 + index * 12, true)])]);

  it('is cut where the second side begins its captions', () => {
    const claims = ['EQUITY AND LIABILITIES', 'Share capital', 'Reserves', 'Long term loans', 'Deferred grant', 'Trade payables', 'Accrued markup', 'Total liabilities'];
    const assets = ['ASSETS', 'Plant', 'Deposits', 'Stores', 'Stock', 'Debtors', 'Cash', 'Total assets'];
    const words = [...side(claims, 40, [230, 290], 500), ...side(assets, 298, [480, 540], 700)];
    const found = readSides({ width: 595, height: 842, words }, (table) => table.rows >= 6)!;
    expect(found.tables.map((table) => table.cells.find((cell) => cell.text.startsWith('Total'))?.text)).toEqual(['Total assets', 'Total liabilities']);
    expect(found.tables[0]!.cells.map((cell) => cell.text)).toContain('701,111');
  });
});

describe("a cash flow's last lines overleaf", () => {
  const page = (pageNumber: number, text: string): PageAnalysis => ({ pageNumber, kind: 'native', text, overlay: '', textSource: 'pdftotext', chars: text.length, imageCoverage: 0, width: 612, height: 792 });
  const flow = ['STATEMENT OF CASH FLOWS', 'For the year ended June 30, 2026', 'CASH FLOWS FROM OPERATING ACTIVITIES', ...['Profit before taxation', 'Depreciation', 'Trade debts', 'Income tax paid', 'Net cash generated from operating activities', 'Net cash used in investing activities', 'Dividend paid'].map((caption, i) => `${caption.padEnd(50)}${i + 1},111     ${i + 1},222`)].join('\n');
  const pagesOf = (next: string) => classifyPages({ pageCount: 2, ms: 0, pages: [page(1, flow), page(2, next)] }).statements.find((item) => item.statementType === 'cash_flow')?.pages;

  it('are read with it, however few', () => {
    expect(pagesOf('                 2026      2025\nNet increase in cash and cash equivalents     4,111    3,222\nCash and cash equivalents at the end of the year    9,111    5,222')).toEqual([1, 2]);
    expect(pagesOf('                 2026      2025\nNumber of employees     4,111    3,222\nAverage number of employees    9,111    5,222')).toEqual([1]);
  });
});

describe('a balance sheet whose liabilities are overleaf', () => {
  const page = (pageNumber: number, lines: string[]): PageAnalysis => {
    const text = lines.map((line, i) => (/^[A-Z ]+$/u.test(line) ? line : `${line.padEnd(50)}${i + 1},111     ${i + 1},222`)).join('\n');
    return { pageNumber, kind: 'native', text, overlay: '', textSource: 'pdftotext', chars: text.length, imageCoverage: 0, width: 612, height: 792 };
  };
  const first = ['CONDENSED INTERIM STATEMENT OF FINANCIAL POSITION', 'ASSETS', 'NON CURRENT ASSETS', 'Property, plant and equipment', 'Long term deposits', 'CURRENT ASSETS', 'Trade debts', 'Cash and bank balances', 'Total assets', 'EQUITY AND LIABILITIES', 'Share capital', 'Unappropriated profit', 'Deferred taxation'];
  const rest = ['CURRENT LIABILITIES', 'Trade and other payables', 'Short term borrowings', 'Mark-up payable', 'Provision for taxation', 'Dividend payable', 'Unclaimed dividend', 'Total equity and liabilities'];
  const pagesOf = (...pages: string[][]) => classifyPages({ pageCount: pages.length, ms: 0, pages: pages.map((lines, i) => page(i + 1, lines)) }).statements.find((item) => item.statementType === 'balance_sheet')?.pages;

  it('goes on over the page whether or not the title is repeated', () => {
    expect(pagesOf(first, rest)).toEqual([1, 2]);
    expect(pagesOf(first, [first[0]!, ...rest])).toEqual([1, 2]);
  });

  it('ends with its current liabilities though the grand total has no caption', () => {
    expect(pagesOf([...first, 'CURRENT LIABILITIES', 'Trade and other payables', 'Short term borrowings'], rest)).toEqual([1]);
  });
});

describe('a statement printed over a spread', () => {
  const selected = (left: string, right: string) => {
    const rows = ['Property, plant and equipment', 'Trade debts', 'Total assets', 'Cash and bank balances', 'Other receivables', 'Current liabilities'].map((caption, i) => `${caption.padEnd(40)}${i + 1},111     ${i + 1},222`.padEnd(110) + `Share capital ${i}`.padEnd(40) + `${i + 1},333    ${i + 1},444`);
    const text = [left.padEnd(110) + right, ...rows].join('\n');
    return classifyPages({ pageCount: 1, ms: 0, pages: [{ pageNumber: 1, kind: 'native', text, overlay: '', textSource: 'pdftotext', chars: text.length, imageCoverage: 0, width: 1190, height: 842 }] }).statements;
  };
  const title = 'CONSOLIDATED STATEMENT OF FINANCIAL POSITION';

  it('is read over both halves when each carries its title, and over its own half beside another statement', () => {
    expect(selected(title, title)).toMatchObject([{ statementType: 'balance_sheet', basis: 'consolidated' }]);
    expect(selected(title, title)[0]!.columns).toBeUndefined();
    expect(selected(title, 'CONSOLIDATED STATEMENT OF CHANGES IN EQUITY')[0]!.columns).toEqual([0, 108]);
  });
});

describe('scans that lose a line, a comma or half a caption', () => {
  const sheet = (claimsTotal: string) => [
    row('Property, plant and equipment', ['250,000'], ['ASSETS', 'NON-CURRENT ASSETS']), row('Trade debts', ['300,000'], ['CURRENT ASSETS']), row('Cash and bank balances', ['']), row('', ['600,000']),
    row('Share capital', ['400,000'], ['EQUITY AND LIABILITIES', 'SHARE CAPITAL AND RESERVES']), row('Reserves', ['60,000']), row('Trade and other payables', [''], ['CURRENT LIABILITIES']), { ...row('', [claimsTotal]), id: 'claims total' },
  ];

  it('takes the figure that closes both sides for total assets though an asset line is unreadable', () => {
    expect(items('balance', sheet('600,000'))).toMatchObject({ total_assets: 600_000 });
  });

  it('leaves it alone when the sides close on different figures', () => {
    expect(items('balance', sheet('600,900'))).not.toHaveProperty('total_assets');
  });

  it.each([['Sep, 30,2026', 'Sep 30, 2026'], ['June,30 2026 (Audited)', 'June 30, 2026 (Audited)']])('dates %s', (printed, date) => {
    expect(expandShortDates(printed)).toBe(date);
  });

  it.each([['1,427,959 —eeeee SS', 1_427_959], ['a 664,548', 664_548], ['~~ (116,807)', -116_807]])('reads the figure in %s', (cell, value) => {
    expect(parseFigure(cell)).toBe(value);
  });

  it.each(['6,3 24', '10,000 shares', '- 1,289 ee', '8 45,533,482', '1,234 )ee'])('does not read %s as a figure', (cell) => {
    expect(parseFigure(cell)).toBeNull();
  });

  it.each([
    ['net_change_in_cash', 'Net increases (decrease) in cash and cash equivalents', []],
    ['net_change_in_cash', 'during the year', ['Net decrease in cash and cash equivalents']],
    ['net_change_in_cash', 'Decrase in cash and cash equivalents', []],
    ['net_change_in_cash', 'NET INCREASE I (DECREASE) IN CASH AND CASH EQUIVALENTS', []],
    ['net_change_in_cash', 'Net (decrease in ) / increase from cash and cash equivalents', []],
    ['net_change_in_cash', 'Increase in cash and bank balances for the period', []],
    ['net_change_in_cash', 'Net increase in cash and cash equivalents (atb+c)', []],
    ['cash_at_beginning', 'Cash and bank balances at beginning of the year', []],
    ['cash_at_end', 'Cash and cash equivallents at the end of the year', []],
    ['cash_at_end', 'Cash and cash equivaients at the end of the quarter', []],
  ])('%s: %s', (item, label, headings) => {
    expect(items('cash_flow', [row(label, ['5,000'], headings)])).toEqual({ [item]: 5000 });
  });
});

it('does not keep a quarter whose years OCR returned in the other order', () => {
  const columns = describeColumns(['Nine Months Ended June 30 2026', 'Nine Months Ended June 30 2025', 'Three Months Ended June 30 2025', 'Three Months Ended June 30 2026'], '', 'income', { periodEnded: '2026-06-30' });
  expect(columns.map((column) => column.kept)).toEqual([true, true, false, false]);
});

it.each(['Effect of exchange rate changes on cash and cash equivalents', 'Increase in cash and cash equivalents due to amalgamation'])('does not take "%s" for the net change', (label) => {
  expect(items('cash_flow', [row(label, ['5,000'])])).not.toHaveProperty('net_change_in_cash');
});

it('reads captions whose font lost its "ti" ligature', () => {
  expect(items('balance', [row('Trade and other payables', ['200'], ['EQUITY AND LIABILITIES', 'Current Liabili\uFFFDes']), row('Unpaid dividend', ['50']), row('', ['250'])])).toMatchObject({ total_current_liabilities: 250 });
});

it.each(["Shareholder's Equity", "Shareholders' equity"])('reads "%s" as the equity total', (label) => {
  expect(items('balance', [row('Reserves', ['300'], ['EQUITY AND LIABILITIES']), row(label, ['300'])])).toMatchObject({ shareholders_equity: 300 });
});

describe('two columns whose headings lost their dates', () => {
  const dated = (title: string, kind: 'balance' | 'income', periodEnded: string) => describeColumns(['Note', "Rupees in '000"], title, kind, { periodEnded }).map((column) => (column.kept ? column.periodEnd : null));

  it('are the title\'s year and the one before', () => {
    expect(dated('STATEMENT OF FINANCIAL POSITION AS AT JUNE 30, 2026', 'balance', '2026')).toEqual(['2026-06-30', '2025-06-30']);
    expect(dated('STATEMENT OF PROFIT OR LOSS FOR THE THREE MONTHS ENDED SEPTEMBER 30, 2026', 'income', '2026-09-30')).toEqual(['2026-09-30', '2025-09-30']);
  });

  it('stay undated on an interim balance sheet, or under another year\'s title', () => {
    expect(dated('STATEMENT OF FINANCIAL POSITION AS AT SEPTEMBER 30, 2026', 'balance', '2026-09-30')).toEqual([null, null]);
    expect(dated('STATEMENT OF FINANCIAL POSITION AS AT JUNE 30, 2025', 'balance', '2026')).toEqual([null, null]);
  });
});

it.each([[["(Rupees in '000')", '2026', '2025']], [['STATEMENT OF FINANCIAL POSITION', '', ''], ['AS AT JUNE 30, 2026', 'June 30, 2026', 'June 30, 2025']]])('reads the years above the first line as headings: %j', (...heading) => {
  const lines = [...heading, ['Reserves', '400,000', '300,000'], ['Trade payables', '200,000', '100,000'], ['Total', '600,000', '400,000']];
  const cells = lines.flatMap((line, r) => line.flatMap((text, col) => (text ? [{ row: r, col, rowSpan: 1, colSpan: 1, text, columnHeader: false, rowHeader: false, rowSection: false }] : [])));
  const page: PageTables = { pageNumber: 1, method: 'docling-ocr', width: 595, height: 842, texts: [], tables: [{ bbox: [0, 0, 500, 500], rows: lines.length, cols: 3, cells }] };
  const table = buildStatementTable({ statementType: 'balance_sheet', basis: 'unknown', pages: [1] }, [page], { periodEnded: '2026', fiscalYearEnd: '-06-30' });
  expect([table.rows.length, table.columns.map((column) => column.periodEnd)]).toEqual([3, ['2026-06-30', '2025-06-30']]);
});
