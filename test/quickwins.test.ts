import { sideBySideColumns, titleOffsets } from '../src/statements/pages.js';
import { describe, expect, it } from 'vitest';
import type { DocumentAnalysis, PageAnalysis } from '../src/pipeline/analyse.js';
import { diagnoseFiling, type DiagnosisInput } from '../src/diagnosis.js';
import type { ReportedValue } from '../src/financials/derive.js';
import { bodyLooksLike, classifyPages, confusedTitleWord, mended, type SelectedStatement } from '../src/pipeline/classify.js';
import { buildStatements, improves } from '../src/pipeline/filing.js';
import { describeColumns, expandShortDates } from '../src/pipeline/normalize.js';
import type { PageTables, TableCell } from '../src/pipeline/tables.js';
import { parseTsvWords, readUnusablePages } from '../src/pipeline/tables.js';
import type { Word, WordsPage } from '../src/pipeline/words-grid.js';
import { uprightWords } from '../src/pipeline/words-grid.js';

function page(pageNumber: number, text: string, extra: Partial<PageAnalysis> = {}): PageAnalysis {
  return { pageNumber, kind: 'native', text, overlay: '', textSource: 'pdftotext', chars: text.length, imageCoverage: 0, width: 612, height: 792, ...extra };
}
const classify = (...pages: PageAnalysis[]) => classifyPages({ pageCount: pages.length, ms: 0, pages });
const figures = (captions: string[]) => captions.map((caption, index) => `  ${caption.padEnd(40)} ${(index + 1) * 1_111},${String(index).padStart(3, '0')}   ${(index + 2) * 999},${String(index).padStart(3, '0')}`).join('\n');
const balanceBody = figures(['NON-CURRENT ASSETS', 'Property, plant and equipment', 'Stock-in-trade', 'Trade debts', 'Cash and bank balances', 'TOTAL ASSETS', 'Share capital', 'CURRENT LIABILITIES', 'TOTAL EQUITY AND LIABILITIES']);
const cashBody = figures(['CASH FLOWS FROM OPERATING ACTIVITIES', 'Cash generated from operations', 'Net cash generated from operating activities', 'Net cash used in investing activities', 'Net cash used in financing activities', 'Cash and cash equivalents at the end of the period']);

describe('title drawn as outlines, read from the page image (P8)', () => {
  it('selects a native page whose body is a statement once the image gives its title', () => {
    const text = `Example Mills Limited\n\n${balanceBody}`;
    expect(classify(page(1, text)).statements).toEqual([]);
    const read = classify(page(1, text, { imageTitle: 'CONDENSED INTERIM STATEMENT OF\nFINANCIAL POSITION\nAS AT MARCH 31, 2026' }));
    expect(read.statements.map((item) => `${item.statementType}:${item.pages}`)).toEqual(['balance_sheet:1']);
    expect(read.pages[0]!.reasons.join()).toContain('title read from the page image');
  });

  it('still needs the body: a title read from an image over a page of prose selects nothing', () => {
    const prose = page(1, 'Directors report to the members\n\nThe board is pleased to present the results of the company for the period.', { imageTitle: 'STATEMENT OF FINANCIAL POSITION' });
    expect(classify(prose).statements).toEqual([]);
  });

  it('restores a small word the OCR dropped from the title, on read text only', () => {
    const body = `\n${cashBody}`;
    expect(classify(page(1, body, { imageTitle: 'CONDENSED INTERIM STATEMENT CASH FLOWS\nFOR THE NINE MONTHS ENDED MARCH 31, 2026' })).statements.map((item) => item.statementType)).toEqual(['cash_flow']);
    expect(classify(page(1, `CONDENSED INTERIM STATEMENT CASH FLOWS\nFOR THE NINE MONTHS ENDED MARCH 31, 2026${body}`)).statements).toEqual([]);
  });

  it('names the pages worth a look: a statement body with at least three of its own captions', () => {
    expect(bodyLooksLike(balanceBody)?.type).toBe('balance_sheet');
    expect(bodyLooksLike(cashBody)?.type).toBe('cash_flow');
    expect(bodyLooksLike(figures(['Sales', 'Rent', 'Insurance', 'Postage', 'Travel', 'Repairs']))).toBeNull();
    expect(bodyLooksLike('Share capital\nTotal assets\nCurrent liabilities')).toBeNull();
  });
});

describe('titles damaged by OCR (P2)', () => {
  it('skips a line of noise between the two halves of a wrapped title', () => {
    const scanned = (text: string) => classify(page(1, text, { kind: 'scanned' })).statements.map((item) => item.statementType);
    const noise = 'Statement Of Financial\neae\nPosition\nAs at June 30, 2026\n' + balanceBody;
    expect(scanned(noise)).toEqual(['balance_sheet']);
    // The noise is a short line, not a word: a real line between the halves is no title.
    expect(scanned('Statement Of Financial\nDirectors and officers of the company\nPosition\n' + balanceBody)).toEqual([]);
  });

  it('reads the letters OCR confuses, only when the result is exactly a title word', () => {
    expect(confusedTitleWord('statenient')).toBe('statement');
    expect(confusedTitleWord('cornprehensive')).toBe('comprehensive');
    expect(confusedTitleWord('conclensed')).toBe('condensed');
    expect(confusedTitleWord('lnterirn')).toBeNull();
    expect(confusedTitleWord('international')).toBeNull();
    expect(confusedTitleWord('statement')).toBeNull();
    expect(mended('STATENIENT OF FINANCIAL POSITION')).toBe('STATEMENT OF FINANCIAL POSITION');
    expect(mended('Annual accounts of Mills')).toBe('Annual accounts of Mills');
  });

  it('selects a scanned page whose title OCR read as "STATENIENT"', () => {
    const result = classify(page(1, 'STATENIENT OF FINANCIAL POSITION\nAS AT MARCH 31, 2026\n' + balanceBody, { kind: 'scanned' }));
    expect(result.statements.map((item) => item.statementType)).toEqual(['balance_sheet']);
  });
});

describe('chart pages and alternate pages (P10)', () => {
  const balance = (heading: string, number = 1) => page(number, `${heading}\nAs at June 30, 2026\n${balanceBody}`);

  it('never takes a "graphical presentation" page for the statement, whatever its heading wraps to', () => {
    const chart = page(1, `GRAPHICAL PRESENTATION OF\nSTATEMENT OF FINANCIAL POSITION\n${balanceBody}`);
    const real = page(2, `STATEMENT OF FINANCIAL POSITION\nAs at June 30, 2026\n${balanceBody}`);
    const result = classify(chart, real);
    expect(result.statements.map((item) => `${item.statementType}:${item.pages}`)).toEqual(['balance_sheet:2']);
    expect(result.pages[0]!.reasons.join()).toMatch(/summary or analysis page/u);
  });

  it('keeps the next two pages that passed every check for a statement, in page order, and no more', () => {
    const pages = [1, 2, 3, 4].map((number) => balance('STATEMENT OF FINANCIAL POSITION', number));
    const result = classify(...pages);
    expect(result.statements.map((item) => item.pages)).toEqual([[1]]);
    expect(result.alternates!.map((item) => `${item.statementType}:${item.pages}`)).toEqual(['balance_sheet:2', 'balance_sheet:3']);
    // They are not read unless needed.
    expect(result.selectedPages).toEqual([1]);
  });

  it('does not keep as an alternate a page that failed the statement checks', () => {
    const empty = page(2, 'STATEMENT OF FINANCIAL POSITION\nAs at June 30, 2026\nSee the notes.');
    expect(classify(balance('STATEMENT OF FINANCIAL POSITION'), empty).alternates).toEqual([]);
  });
});

describe('choosing between readings by their arithmetic (P10)', () => {
  const value = (statement: ReportedValue['statement'], basis: string, key = 'x'): ReportedValue => ({ statement, key, periodEnd: '2026-06-30', months: 12, basis, value: 1, page: 1, text: '' });
  const balance = { statementType: 'balance_sheet', basis: 'unconsolidated' } as const;

  it('takes the alternate only when the statement then delivers and nothing else delivers less', () => {
    const before = [value('income', 'unconsolidated'), value('income', 'unconsolidated', 'y')];
    expect(improves(before, [...before, value('balance', 'unconsolidated')], balance)).toBe(true);
    expect(improves(before, before, balance)).toBe(false);
    // Delivering the balance sheet by losing an income figure is not an improvement.
    expect(improves(before, [value('income', 'unconsolidated'), value('balance', 'unconsolidated')], balance)).toBe(false);
    // Figures for another basis do not count for this statement.
    expect(improves(before, [...before, value('balance', 'consolidated')], balance)).toBe(false);
  });
});

describe('header formats (C12)', () => {
  const cashFlow = (headers: string[], filing: Parameters<typeof describeColumns>[3]) =>
    describeColumns(headers, 'Statement of Cash Flows', 'cash_flow', filing).map((column) => `${column.periodEnd}/${column.months}/${column.kept}`);

  it('reads a year the print letter-spaced', () => {
    expect(expandShortDates('2 0 2 6')).toBe('2026');
    expect(expandShortDates('Year ended 1 9 9 8')).toBe('Year ended 1998');
    const columns = describeColumns(['2 0 2 6', '2 0 2 5'], 'Statement of Profit or Loss For the year ended December 31, 2026', 'income', { periodEnded: '2026' });
    expect(columns.map((column) => `${column.periodEnd}/${column.months}`)).toEqual(['2026-12-31/12', '2025-12-31/12']);
    // Not a year: a figure's digits, or digits that do not start 19 or 20.
    expect(expandShortDates('3 1 2 4')).toBe('3 1 2 4');
    expect(expandShortDates('1 0 2 4')).toBe('1 0 2 4');
  });

  it('reads a month and a two-digit year as that month of that year, never a day', () => {
    expect(expandShortDates('September-25')).toBe('September 2025');
    expect(expandShortDates('Jun 25')).toBe('Jun 2025');
    // A month's last day (28 to 31) is a day, as are ranges and any header printing a full year.
    expect(expandShortDates('Sep-30')).toBe('Sep-30');
    expect(expandShortDates('January 01 to March 31')).toBe('January 01 to March 31');
    expect(expandShortDates('Sep-25 and Dec-24')).toBe('Sep-25 and Dec-24');
    const balance = describeColumns(['September-25', 'June-25'], 'Statement of Financial Position As at September 30, 2025', 'balance', { periodEnded: '2025-09-30' });
    expect(balance.map((column) => `${column.periodEnd}/${column.months}/${column.kept}`)).toEqual(['2025-09-30/0/true', '2025-06-30/0/true']);
  });

  it('reads "Period ended" as the year to date, from the year-end', () => {
    const headers = ['Quarter ended March 31, 2026', 'Period ended March 31, 2026', 'Period ended March 31, 2025'];
    expect(cashFlow(headers, { periodEnded: '2026-03-31', yearEndMonthDay: '-06-30' })).toEqual(['2026-03-31/3/true', '2026-03-31/9/true', '2025-03-31/9/true']);
    // Without a year-end the length is unknown, and a column of unknown length is not used.
    expect(cashFlow(headers, { periodEnded: '2026-03-31' })).toEqual(['2026-03-31/3/true', '2026-03-31/null/false', '2025-03-31/null/false']);
  });
});

describe('task period and year-end in the columns (C13, C14)', () => {
  const cell = (row: number, col: number, text: string, extra: Partial<TableCell> = {}): TableCell => ({ row, col, rowSpan: 1, colSpan: 1, text, columnHeader: false, rowHeader: false, rowSection: false, ...extra });
  const grid = (pageNumber: number, title: string, headers: [string, string], rows: Array<[string, string, string]>): PageTables => ({
    pageNumber,
    method: 'docling-pdf',
    width: 612,
    height: 792,
    texts: [{ label: 'section_header', text: title, bbox: [40, 40, 400, 60] }],
    tables: [{ bbox: [40, 80, 580, 700], rows: rows.length + 1, cols: 3, cells: [cell(0, 1, headers[0], { columnHeader: true }), cell(0, 2, headers[1], { columnHeader: true }), ...rows.flatMap(([label, a, b], index) => [cell(index + 1, 0, label), cell(index + 1, 1, a), cell(index + 1, 2, b)])] }],
  });
  const cashPage = grid(5, 'Statement of Cash Flows', ['March 31, 2026', 'March 31, 2025'], [['Cash generated from operations', '500', '400'], ['Net cash from operating activities', '500', '400'], ['Net cash used in investing activities', '(200)', '(100)']]);
  const balancePage = (headers: [string, string]) => grid(4, 'Statement of Financial Position', headers, [['Cash and bank balances', '90', '80'], ['Trade debts', '60', '70'], ['TOTAL ASSETS', '150', '150']]);
  const cashFlow: SelectedStatement = { statementType: 'cash_flow', basis: 'unknown', pages: [5] };
  const kept = (tables: ReturnType<typeof buildStatements>) => tables[0]!.columns.map((column) => `${column.periodEnd}/${column.months}/${column.kept}${column.reason ? ` ${column.reason}` : ''}`);

  it('dates interim columns from the hinted year-end when the balance sheet is missing, and from nothing without it', () => {
    expect(kept(buildStatements([cashFlow], [cashPage], { periodEnded: '2026-03-31' }, null))).toEqual(['2026-03-31/null/false no period length', '2025-03-31/null/false no period length']);
    expect(kept(buildStatements([cashFlow], [cashPage], { periodEnded: '2026-03-31', fiscalYearEnd: '-06-30' }, null))).toEqual(['2026-03-31/9/true', '2025-03-31/9/true']);
  });

  it('prefers the year-end the balance sheet prints over a hint that disagrees, and says so', () => {
    const balance: SelectedStatement = { statementType: 'balance_sheet', basis: 'unknown', pages: [4] };
    const tables = buildStatements([cashFlow, balance], [cashPage, balancePage(['March 31, 2026', 'December 31, 2025'])], { periodEnded: '2026-03-31', fiscalYearEnd: '-06-30' }, null);
    const [first, second] = [tables.find((table) => table.statementType === 'cash_flow')!, tables.find((table) => table.statementType === 'balance_sheet')!];
    expect(first.columns.map((column) => `${column.months}`)).toEqual(['3', '3']);
    expect(second.problems.join()).toContain("prints a year-end of 12-31, not the task's 06-30");
  });

  it('uses the hint for the filing that has a balance sheet printing none of its own', () => {
    const balance: SelectedStatement = { statementType: 'balance_sheet', basis: 'unknown', pages: [4] };
    const tables = buildStatements([cashFlow, balance], [cashPage, balancePage(['', ''])], { periodEnded: '2026-03-31', fiscalYearEnd: '-06-30' }, null);
    expect(tables.find((table) => table.statementType === 'cash_flow')!.columns.map((column) => `${column.months}:${column.kept}`)).toEqual(['9:true', '9:true']);
  });

  it('puts no window on the columns when the task period was set aside', () => {
    const headers = ['June 30, 2019', 'June 30, 2018'];
    const columns = (periodEnded: string | null) => describeColumns(headers, 'Statement of Financial Position', 'balance', { periodEnded }).map((column) => `${column.periodEnd}:${column.reason ?? 'ok'}`);
    expect(columns('2109')).toEqual(['2019-06-30:too far from the filing period', '2018-06-30:too far from the filing period']);
    expect(columns(null)).toEqual(['2019-06-30:ok', '2018-06-30:ok']);
  });

  it("dates an interim balance sheet's comparative at the last year-end, never the same day a year earlier (C18)", () => {
    const columns = (title: string, headers = ['2023', '2022'], fiscalYearEnd: string | null = null) =>
      describeColumns(headers, title, 'balance', { periodEnded: '2023-09-30', fiscalYearEnd }).map((column) => (column.kept ? column.periodEnd : null));
    expect(columns('STATEMENT OF FINANCIAL POSITION AS AT 30 SEPTEMBER 2023 (Un-audited) 30 September (Audited) 31 December')).toEqual(['2023-09-30', '2022-12-31']);
    expect(columns('STATEMENT OF FINANCIAL POSITION AS AT 30 SEPTEMBER 2023')).toEqual(['2023-09-30', null]);
    expect(columns('STATEMENT OF FINANCIAL POSITION', ['September 30, 2023', 'September 30, 2022'])).toEqual(['2023-09-30', null]);
    // Accounts for a full year listed as a quarter's.
    expect(columns('STATEMENT OF FINANCIAL POSITION AS AT 30 SEPTEMBER 2023', ['2023', '2022'], '-09-30')).toEqual(['2023-09-30', '2022-09-30']);
  });

  it('keeps no interim profit column that ends on another day of the year than the statement (C19)', () => {
    const kept = (headers: string[], periodEnded: string) => describeColumns(headers, 'Statement of Profit or Loss', 'income', { periodEnded, yearEndMonthDay: '-06-30' }).map((column) => column.kept);
    expect(kept(['Three months ended September 30, 2026', 'Year ended June 30, 2026'], '2026-09-30')).toEqual([true, false]);
    expect(kept(['Three months ended September 30, 2026', 'Three months ended September 30, 2025'], '2026-09-30')).toEqual([true, true]);
    // The filing's own column misprinted: the comparative is the one that agrees with its period.
    expect(kept(['Nine months ended December 31, 2022', 'Nine months ended March 31, 2022'], '2023-03-31')).toEqual([false, true]);
    // A leap year's February, and an annual filing after a change of year-end.
    expect(kept(['Six months ended February 29, 2024', 'Six months ended February 28, 2023'], '2024-02-29')).toEqual([true, true]);
    expect(kept(['Year ended December 31, 2024', 'Year ended June 30, 2023'], '2024')).toEqual([true, true]);
  });

  it('reads an annual filing with no usable period as annual when the task says so', () => {
    const columns = describeColumns(['2019', '2018'], 'Statement of Profit or Loss', 'income', { periodEnded: null, annual: true, yearEndMonthDay: '-06-30' });
    expect(columns.map((column) => `${column.periodEnd}/${column.months}`)).toEqual(['2019-06-30/12', '2018-06-30/12']);
    expect(describeColumns(['2019'], 'Statement of Profit or Loss', 'income', { periodEnded: null, yearEndMonthDay: '-06-30' })[0]!.kept).toBe(false);
  });
});

describe('two statements side by side whose titles start on different lines', () => {
  const profit = (indent: number) => `${' '.repeat(indent)}Condensed Interim Consolidated Statement of Profit or Loss and`;
  const position = 'Condensed Interim Consolidated Statement of Financial Position (Unaudited)';

  it('gives each title its own half of the spread', () => {
    const offsets = titleOffsets([profit(120), position, 'As at 30 September 2026'].join('\n'));
    expect(sideBySideColumns(offsets, 'balance_sheet')).toEqual([0, 118]);
    expect(sideBySideColumns(offsets, 'income_statement')).toEqual([118, 10_000]);
  });

  it('does not split titles printed one under the other', () => {
    expect(titleOffsets([profit(0), position].join('\n'))).toEqual([]);
    expect(titleOffsets([profit(45), position].join('\n'))).toEqual([]);
  });
});

// A landscape statement's text, turned a quarter on a portrait page, as a text layer's word boxes give it.
const CHAR = 4.4;
const FONT = 7;
function line(text: string, u: number, v: number): Word[] {
  const words: Word[] = [];
  let at = u;
  for (const part of text.split(' ')) {
    words.push({ text: part, xMin: at, xMax: at + part.length * CHAR, yMin: v - FONT, yMax: v });
    at += part.length * CHAR + 2;
  }
  return words;
}
function figure(text: string, edge: number, v: number): Word {
  return { text, xMin: edge - text.length * CHAR, xMax: edge, yMin: v - FONT, yMax: v };
}
/** An equity and liabilities half at the left (figures' right edges 230, 290) and an assets half at the right (500, 560). */
function sideBySide(): Word[] {
  const words: Word[] = [...line('EQUITY AND LIABILITIES', 40, 90), ...line('Note', 150, 90), ...line('ASSETS', 330, 90), ...line('Note', 440, 90)];
  const equity: Array<[string, string, string]> = [
    ['Share capital', '1,000,000', '1,000,000'], ['Share premium', '250,000', '250,000'], ['Unappropriated profit', '640,100', '580,300'],
    ['Long term loans', '320,400', '350,800'], ['Deferred tax liabilities', '45,900', '41,200'], ['Trade and other payables', '512,300', '447,900'],
    ['Short term borrowings', '98,000', '75,500'], ['Contract liabilities', '12,600', '9,900'], ['Accrued mark-up', '7,400', '6,800'],
  ];
  const assets: Array<[string, string, string]> = [
    ['Property, plant and equipment', '1,450,300', '1,402,100'], ['Intangibles', '3,100', '3,900'], ['Long term deposits', '77,800', '11,800'],
    ['Stock in trade', '520,000', '455,000'], ['Trade debts', '300,700', '210,400'], ['Loans and advances', '90,200', '64,100'],
    ['Short term investments', '110,000', '100,000'], ['Cash and bank balances', '90,100', '82,400'], ['Other receivables', '13,000', '11,300'],
  ];
  equity.forEach(([caption, a, b], index) => words.push(...line(caption, 40, 110 + index * 12), figure(a, 230, 110 + index * 12), figure(b, 290, 110 + index * 12)));
  assets.forEach(([caption, a, b], index) => words.push(...line(caption, 330, 110 + index * 12), figure(a, 500, 110 + index * 12), figure(b, 560, 110 + index * 12)));
  // A signature line runs across the page, as printed under the table.
  words.push(...line('Chief Executive Officer      Director      Chief Financial Officer', 60, 260));
  return words;
}
const sideBySidePage: WordsPage = { width: 612, height: 792, words: sideBySide() };

describe('two statements side by side, text turned (T4)', () => {
  const unusable = (width: number, height: number): PageTables => ({ pageNumber: 14, method: 'docling-pdf', width, height, texts: [], tables: [] });

  it('reads an assets half and an equity and liabilities half as two tables, assets first', () => {
    const result = readUnusablePages({ pages: [unusable(612, 792)], seconds: {} }, new Map([[14, sideBySidePage]]));
    const [read] = result.pages;
    expect(read!.method).toBe('pdf-words');
    expect(read!.tables).toHaveLength(2);
    const captions = (index: number) => read!.tables[index]!.cells.filter((item) => item.col === 0).map((item) => item.text);
    expect(captions(0)).toContain('Property, plant and equipment');
    expect(captions(0)).not.toContain('Share capital');
    expect(captions(1)).toContain('Share capital');
    expect(captions(1)).not.toContain('Property, plant and equipment');
    // Each figure stays with its own caption's side.
    const figuresOf = (index: number) => read!.tables[index]!.cells.filter((item) => item.text === '1,450,300' || item.text === '640,100' || item.text === '580,300').map((item) => `${item.text}@col${item.col}`);
    expect(figuresOf(0)).toEqual(['1,450,300@col1']);
    expect(figuresOf(1)).toEqual(['640,100@col1', '580,300@col2']);
  });

  it('leaves the table model\'s reading when the halves are not an assets side and an equity and liabilities side', () => {
    const twoAssets = sideBySide().map((word) => (/liabilit/iu.test(word.text) ? { ...word, text: 'assets' } : word));
    const result = readUnusablePages({ pages: [unusable(612, 792)], seconds: {} }, new Map([[14, { ...sideBySidePage, words: twoAssets }]]));
    expect(result.pages[0]!.method).toBe('docling-pdf');
  });

  it.each(['up', 'down'] as const)('turns a landscape page printed on a portrait one upright (text reading %s the page)', (direction) => {
    const upright = sideBySidePage;
    const U = upright.width;
    const V = upright.height;
    const footer: Word[] = ['Interim', 'Financial', 'Information', 'For', 'The', 'Half'].map((text, index) => ({ text, xMin: 40 + index * 50, xMax: 85 + index * 50, yMin: 780, yMax: 790 }));
    const turned: Word[] = upright.words.map((word) =>
      direction === 'up'
        ? { text: word.text, xMin: word.yMin, xMax: word.yMax, yMin: U - word.xMax, yMax: U - word.xMin }
        : { text: word.text, xMin: V - word.yMax, xMax: V - word.yMin, yMin: word.xMin, yMax: word.xMax },
    );
    const read = uprightWords({ width: V, height: U, words: [...turned, ...footer] });
    expect(read.width).toBe(U);
    expect(read.height).toBe(V);
    // Every word back where it was, the running footer set aside.
    const key = (word: Word) => `${word.text}@${word.xMin.toFixed(1)},${word.yMin.toFixed(1)},${word.xMax.toFixed(1)},${word.yMax.toFixed(1)}`;
    expect(read.words.map(key).sort()).toEqual(upright.words.map(key).sort());
  });

  it('leaves a page whose text is not turned alone', () => {
    expect(uprightWords(sideBySidePage)).toBe(sideBySidePage);
  });
});

describe('word boxes from Tesseract (T3)', () => {
  const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
  it('reads word rows into points at the render resolution', () => {
    const tsv = [
      header,
      '1\t1\t0\t0\t0\t0\t0\t0\t2480\t3508\t-1\t',
      '5\t1\t1\t1\t1\t1\t100\t50\t250\t40\t96.5\tTrade',
      '5\t1\t1\t1\t1\t2\t400\t50\t300\t40\t93\tdebts ',
      '5\t1\t1\t1\t1\t3\t900\t50\t100\t40\t-1\tnoise',
      '5\t1\t1\t1\t1\t4\t1000\t50\t100\t40\t80\t   ',
    ].join('\n');
    const result = parseTsvWords(tsv, { width: 2480, height: 3508 }, 300);
    expect(result.width).toBeCloseTo(595.2, 5);
    expect(result.height).toBeCloseTo(841.92, 5);
    expect(result.words.map((word) => [word.text, ...[word.xMin, word.yMin, word.xMax, word.yMax].map((value) => Number(value.toFixed(3)))])).toEqual([
      ['Trade', 24, 12, 84, 21.6],
      ['debts', 96, 12, 168, 21.6],
    ]);
  });
});

describe('diagnosis names the closest candidate (P10 companion)', () => {
  const reasons = (...lines: string[]) => ({ reasons: lines });
  const input = (pages: Array<{ reasons: string[] }>): DiagnosisInput => ({ periods: [], analysis: { pageCount: pages.length, pages: pages.map(() => ({ kind: 'scanned' as const })) }, classification: { pages, statements: [] }, statements: [], drops: [] });
  const rejected = (title: string, anchors: number, figuresCount: number) => `title "${title}", ${anchors} anchor caption(s), ${figuresCount} figure line(s), scanned: title strip shows no figures, year header or statement caption`;

  it('does not name a contents page that lists the statements', () => {
    const contents = reasons(rejected('Statement of Financial Position', 0, 0), rejected('Statement of Profit or Loss', 0, 0), rejected('Statement of Cash Flows', 0, 0));
    expect(diagnoseFiling(input([contents])).statements.balance).toBe('no_pages:not_found');
  });

  it('names the failure of the page with the most captions and figures, not the first title seen', () => {
    const contents = reasons(rejected('Statement of Financial Position', 0, 0), rejected('Statement of Profit or Loss', 0, 0), rejected('Statement of Cash Flows', 0, 0));
    const drawn = reasons('title "STATEMENT OF FINANCIAL POSITION", 5 anchor caption(s), 4 figure line(s), native: title without a statement table');
    const lone = reasons(rejected('Statement of Financial Position', 0, 1));
    expect(diagnoseFiling(input([contents, lone, drawn])).statements.balance).toBe('no_pages:title_without_table');
    expect(diagnoseFiling(input([drawn, lone])).statements.balance).toBe('no_pages:title_without_table');
    expect(diagnoseFiling(input([lone])).statements.balance).toBe('no_pages:scan_strip_rejected');
    // The best candidate may be the scan: more captions than the native page that has a title only.
    const scan = reasons(rejected('Statement of Financial Position', 3, 5));
    const bare = reasons('title "Statement of Financial Position", 0 anchor caption(s), 0 figure line(s), native: title without a statement table');
    expect(diagnoseFiling(input([bare, scan])).statements.balance).toBe('no_pages:scan_strip_rejected');
  });
});

describe('a balance sheet printed over two pages under the same title', () => {
  const title = (basis = '') => `Example Fertilizers Limited\n${basis}Statement of Financial Position\nAs at June 30, 2026\n`;
  const claims = figures(['EQUITY AND LIABILITIES', 'Share capital', 'Unappropriated profit', 'NON-CURRENT LIABILITIES', 'CURRENT LIABILITIES', 'Trade and other payables', 'Short-term borrowings', 'TOTAL EQUITY AND LIABILITIES']);
  const assets = figures(['ASSETS', 'NON-CURRENT ASSETS', 'Property, plant and equipment', 'CURRENT ASSETS', 'Stock-in-trade', 'Trade debts', 'Cash and bank balances', 'TOTAL ASSETS']);
  const sheets = (...pages: PageAnalysis[]) => classify(...pages).statements.map((item) => `${item.basis}:${item.pages.join('+')}`);

  it('reads both sides as one statement', () => {
    expect(sheets(page(1, title() + claims), page(2, title() + assets))).toEqual(['unknown:1+2']);
  });

  it("does not join the group's sheet to the company's", () => {
    expect(sheets(page(1, title() + claims), page(2, title('Consolidated ') + assets))).toEqual(['unknown:1', 'consolidated:2']);
  });
});

describe('two statements side by side whose titles wrap', () => {
  const beside = (left: string[], right: string[]) => Array.from({ length: Math.max(left.length, right.length) }, (_, i) => `${(left[i] ?? '').padEnd(110)}${right[i] ?? ''}`).join('\n');
  const income = figures(['Sales', 'Cost of sales', 'Gross profit', 'Administrative expenses', 'Finance costs', 'Profit before taxation', 'Taxation', 'Earnings per share']);
  const spread = (right: string[]) => page(1, beside(['Condensed Interim', 'Unconsolidated Statement of', 'Financial Position', ...balanceBody.split('\n')], ['Condensed Interim', 'Unconsolidated Statement of', ...right, ...income.split('\n')]));
  const found = (item: PageAnalysis) => classify(item).statements.map((statement) => `${statement.statementType}:${statement.basis}:${statement.columns}`);

  it('finds both, each in its own half of the page', () => {
    expect(found(spread(['Profit or Loss']))).toEqual(['balance_sheet:unconsolidated:0,108', 'income_statement:unconsolidated:108,10000']);
  });
});
