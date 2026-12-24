import { describe, expect, it } from 'vitest';
import type { DocumentAnalysis, PageAnalysis } from '../src/pipeline/analyse.js';
import { compare } from '../src/crosscheck.js';
import { classifyPages } from '../src/pipeline/classify.js';
import { needsWholePages } from '../src/pipeline/filing.js';
import { matchRows, normalizeLabel } from '../src/pipeline/labels.js';
import { buildStatementTable, describeColumns, expandShortDates, parseFigure, settleSlippedTotals, splitSideBySide, type StatementRow, type StatementTable } from '../src/pipeline/normalize.js';
import type { PageTables, TableCell } from '../src/pipeline/tables.js';
import { fromSidecar } from '../src/pipeline/tables.js';
import { applyChecks, confirmTotals, valuesFromMatches, type Drop } from '../src/pipeline/validate.js';

function page(pageNumber: number, text: string, kind: PageAnalysis['kind'] = 'native'): PageAnalysis {
  return { pageNumber, kind, text, overlay: '', textSource: 'pdftotext', chars: text.length, imageCoverage: 0, width: 612, height: 792 };
}

const figures = (captions: string[]) => captions.map((caption, index) => `  ${caption.padEnd(40)} ${(index + 1) * 1_111},${String(index).padStart(3, '0')}   ${(index + 2) * 999},${String(index).padStart(3, '0')}`).join('\n');

describe('page classifier', () => {
  const analysis: DocumentAnalysis = {
    pageCount: 7,
    ms: 0,
    pages: [
      page(1, 'Annual Report 2023\n\nSix Years at a Glance\n' + figures(['Sales', 'Gross profit', 'Profit before tax', 'Total assets', 'Share capital', 'Net cash', 'Taxation'])),
      page(2, "INDEPENDENT AUDITOR'S REPORT\nWe have audited the accompanying statement of financial position,\nstatement of profit or loss, and statement of cash flows"),
      page(3, 'Statement of Financial Position\nAs at December 31, 2023\n                         Note     2023      2022\n' + figures(['NON-CURRENT ASSETS', 'Property, plant and equipment 3', 'Stock-in-trade   9', 'Trade debts', 'Cash and bank balances', 'TOTAL ASSETS', 'Share capital   16', 'CURRENT LIABILITIES', 'TOTAL EQUITY AND LIABILITIES'])),
      page(4, 'Statement of Profit or Loss\nFor the year ended December 31, 2023\n' + figures(['Revenue - net', 'Cost of sales', 'Gross profit', 'Profit before taxation', 'Taxation', 'Profit for the year', 'Earnings per share'])),
      page(5, 'Statement of Cash Flows\nFor the year ended December 31, 2023\n' + figures(['CASH FLOWS FROM OPERATING ACTIVITIES', 'Cash generated from operations', 'Net cash generated from operating activities', 'Net cash used in investing activities', 'Net cash used in financing activities', 'Cash and cash equivalents at the end of the year'])),
      page(6, 'Notes to the Financial Statements\n2.3  Property, plant and equipment\n     Accounting policy text.\n3    PROPERTY, PLANT AND EQUIPMENT\n     Operating fixed assets   3.1   1,000'),
      page(7, 'Notes\n9.   STOCK-IN-TRADE\n     Raw materials   1,000   2,000\n16   SHARE CAPITAL\n     Issued, subscribed and paid-up capital'),
    ],
  };
  const result = classifyPages(analysis);

  it('keeps the statements and the notes the balance sheet cites, nothing else', () => {
    expect(result.statements.map((item) => `${item.statementType}:${item.pages.join('+')}`)).toEqual(['balance_sheet:3', 'income_statement:4', 'cash_flow:5']);
    expect(result.notes.map((note) => `${note.topic}:${note.number}:${note.pages[0]}`).sort()).toEqual(['fixed_assets:3:6', 'share_capital:16:7', 'stock_in_trade:9:7']);
    expect(result.selectedPages).toEqual([3, 4, 5, 6, 7]);
  });

  it('never selects summary pages or titles inside a sentence', () => {
    expect(result.pages[0]!.selected).toBe(false);
    expect(result.pages[0]!.reasons.join()).toMatch(/summary/u);
    expect(result.pages[1]!.selected).toBe(false);
  });

  it('reads a wrapped combined title, the older account wording and a title under a running header', () => {
    const types = (text: string) => classifyPages({ pageCount: 1, ms: 0, pages: [page(1, text)] }).statements.map((item) => item.statementType);
    const income = figures(['Sales - net', 'Cost of sales', 'Gross profit', 'Profit before taxation', 'Taxation', 'Profit for the year', 'Earnings per share']);
    expect(types('STATEMENT OF PROFIT OR LOSS AND\nOTHER COMPREHENSIVE INCOME\nFOR THE YEAR ENDED JUNE 30, 2026\n' + income)).toEqual(['income_statement']);
    expect(types('SALLY TEXTILE MILLS LIMITED Condensed Interim Profit Or Loss Account (Un-audited)\n' + income)).toEqual(['income_statement']);
    expect(types('ANNUAL REPORT 2025 STATEMENT OF FINANCIAL POSITION\nAS AT DECEMBER 31, 2025\n' + figures(['NON-CURRENT ASSETS', 'Property, plant and equipment', 'Stock-in-trade', 'Trade debts', 'TOTAL ASSETS', 'Share capital', 'CURRENT LIABILITIES', 'TOTAL EQUITY AND LIABILITIES']))).toEqual(['balance_sheet']);
    // Still not a title: the auditor's sentence, and the combined title followed by prose.
    expect(types('We have audited the statement of profit or loss and other comprehensive income, and notes\n' + income)).toEqual([]);
  });

  it('reads a title followed by a bracketed "[unaudited]" and one printed twice over itself', () => {
    const types = (text: string) => classifyPages({ pageCount: 1, ms: 0, pages: [page(1, text)] }).statements.map((item) => `${item.statementType}:${item.basis}`);
    const income = figures(['Sales - net', 'Royalty', 'Gross profit', 'Profit before taxation', 'Taxation', 'Profit for the period', 'Earnings per share']);
    expect(types('Condensed Interim Statement of Profit or Loss [unaudited]\nFor the Quarter ended 30 September 2025\n' + income)).toEqual(['income_statement:unknown']);
    // UBL H1 2026, p.50 as pdftotext -layout reads it.
    const balance = figures(['Cash and balances with treasury banks', 'Advances', 'Other assets', 'TOTAL ASSETS', 'Deposits and other accounts', 'Share capital', 'Other liabilities']);
    expect(types('CONSOLIDATED\nCONSOLIDATED       CONDENSED\n               CONDENSED INTERIM INTERIM  STATEMENT\n                                 STATEMENT OF FINANCIAL OF  FINANCIAL POSITION\n                                                       POSITION\nAS AT\nAS AT JUNE\n' + balance)).toEqual(['balance_sheet:consolidated']);
    // Words kept once never make a title out of a page that has none.
    expect(types('NOTES TO THE CONSOLIDATED FINANCIAL STATEMENTS\nSTATEMENT OF FINANCIAL POSITION items\n' + balance)).toEqual([]);
  });

  it('follows a balance sheet that prints equity and liabilities before its assets', () => {
    // OGDC Q1 FY2026: p.9 ends at "TOTAL LIABILITIES", the assets are overleaf.
    const result = classifyPages({
      pageCount: 3,
      ms: 0,
      pages: [
        page(1, 'Condensed Interim Statement of Financial Position [unaudited]\nAs at 30 September 2025\n' + figures(['Share capital', 'Reserves', 'Unappropriated profit', 'NON CURRENT LIABILITIES', 'Deferred taxation', 'CURRENT LIABILITIES', 'Trade and other payables', 'TOTAL LIABILITIES'])),
        page(2, '                     Unaudited   Audited\n' + figures(['NON CURRENT ASSETS', 'Property, plant and equipment', 'CURRENT ASSETS', 'Trade debts', 'Cash and bank balances', 'Other receivables'])),
        page(3, 'Condensed Interim Statement of Profit or Loss [unaudited]\n' + figures(['Sales - net', 'Royalty', 'Gross profit', 'Profit before taxation', 'Taxation', 'Profit for the period'])),
      ],
    });
    expect(result.statements.map((item) => `${item.statementType}:${item.pages.join('+')}`)).toEqual(['balance_sheet:1+2', 'income_statement:3']);
  });

  it('reads a title after a company name, as OCR prints a letterhead', () => {
    const scanned = classifyPages({ pageCount: 1, ms: 0, pages: [page(1, 'ADAM SUGAR MILLS LIMITED STATEMENT OF FINANCIAL POSITION\nAS AT SEPTEMBER 30, 2018\n2018 2017\nProperty, plant and equipment 6 1,814,627,166', 'scanned')] });
    expect(scanned.statements.map((item) => item.statementType)).toEqual(['balance_sheet']);
  });
});

describe('page classifier: title variants and damaged titles', () => {
  const types = (text: string, kind: PageAnalysis['kind'] = 'native') => classifyPages({ pageCount: 1, ms: 0, pages: [page(1, text, kind)] }).statements.map((item) => item.statementType);
  const income = figures(['Sales - net', 'Cost of sales', 'Gross profit', 'Profit before taxation', 'Taxation', 'Profit for the period', 'Earnings per share']);
  const balance = figures(['NON-CURRENT ASSETS', 'Property, plant and equipment', 'Trade debts', 'TOTAL ASSETS', 'Share capital', 'CURRENT LIABILITIES', 'TOTAL EQUITY AND LIABILITIES']);
  const cash = figures(['CASH FLOWS FROM OPERATING ACTIVITIES', 'Cash generated from operations', 'Net cash used in investing activities', 'Net cash used in financing activities', 'Net increase in cash', 'Cash and cash equivalents at the end of the period']);

  it('reads a title wrapped over two lines', () => {
    // A running header and page number above the title: the words read once (undoubled) start with them.
    expect(types('  10      Half Yearly Report June 2026\n\nCondensed Interim Profit and Loss\nAccount (Un-audited)\nFor the three and six months period ended June 30, 2026\n' + income)).toEqual(['income_statement']);
    expect(types('  12      Half Yearly Report June 2026\n\nCondensed Interim Statement of Cash\nFlows (Un-audited)\nFor the six months period ended June 30, 2026\n' + cash)).toEqual(['cash_flow']);
  });

  it('reads "&" for "and", and the profit or loss statement worded in reverse', () => {
    expect(types('PEBBLE TEXTILE MILLS LIMITED.\nPROFIT & LOSS ACCOUNT (UN-AUDITED)\n' + income)).toEqual(['income_statement']);
    expect(types('Condensed Interim Statement of Profit or Loss & Other\nComprehensive Income(Un-audited)\n' + income)).toEqual(['income_statement']);
    expect(types('Statement of Profit or Loss & other Comprehensive Income\nFor the year ended June 30, 2026\n' + income)).toEqual(['income_statement']);
    expect(types('CONDENSED INTERIM PROFIT OR LOSS STATEMENT ((UN-AUDITED))\n' + income)).toEqual(['income_statement']);
    // Still not a title: the auditor's sentence listing the statements.
    expect(types('We have reviewed the statement of profit or loss & other comprehensive income, and notes\n' + income)).toEqual([]);
  });

  it('reads a title printed with ligatures, a split word, a misspelt word or a closing full stop', () => {
    expect(types('Statement of Proﬁt or Loss\nFor the year ended June 30, 2026\n' + income)).toEqual(['income_statement']);
    expect(types('STA TEMENT OF CASH FLOWS\nFOR THE YEAR ENDED JUNE 30, 2026\n' + cash)).toEqual(['cash_flow']);
    expect(types('   CONDENSED INTERIM UNCONSOLIDATED\n      C A S H F LO W S TAT E M E N T ( U N AU D I T E D)\n' + cash)).toEqual(['cash_flow']);
    expect(types('CONDENSED INERIM STATEMENT OF FINANCIAL POSITION\nAS AT SEPTEMBER 30, 2026\n' + balance)).toEqual(['balance_sheet']);
    expect(types('STATEMENT OF PROFIT OR LOSS AND OTHER COMPERHENSIVE INCOME.\n' + income)).toEqual(['income_statement']);
    expect(types('STATEMENT OF CASH FLOW.\nFOR THE QUARTER ENDED MARCH 31, 2026\n' + cash)).toEqual(['cash_flow']);
  });

  it('reads a scanned title between stray marks the OCR made of a border', () => {
    expect(types('PEBBLE JUTE MILLS LIMITED\nZ CONDENSED INTERIM STATEMENT OF PROFIT OR LOSS (UN-AUDITED) |\nNine Months Ended\n31.03.2026 31.03.2025\nSALES', 'scanned')).toEqual(['income_statement']);
    expect(types('Harbour Life Assurance Limited\n\nCondensed Interim Statement of Financial Position <—@\nAs at September 30, 2026\n2026 2025\nProperty and equipment 6 216,100 220,150', 'scanned')).toEqual(['balance_sheet']);
  });

  it('never reads a sentence of a review report listing the statements as a title, even with years on the page', () => {
    expect(types('Harbour Life Assurance Limited\nstatement of profit or loss and other comprehensive income, condensed interim statement of\nchanges in equity for the periods ended 2026 and 2025', 'scanned')).toEqual([]);
  });

  it("never takes an insurer's window takaful statements for the company's", () => {
    const window = 'Harbour Life Assurance Limited\nCondensed Interim Statement of Financial Position\nWindow Takaful Operations (Un-audited)\nAs at September 30, 2026\n' + balance;
    expect(types(window)).toEqual([]);
  });

  it('never reads a multi-year financial summary as a statement', () => {
    const summary = 'COMPARATIVE FINANCIAL SUMMARY\n   Balance Sheet\nYear Ended June 30.   2021   2022   2023   2024   2025   2026\n' + balance;
    const result = classifyPages({ pageCount: 2, ms: 0, pages: [page(1, summary), page(2, 'Statement of Financial Position\nAs at June 30, 2026\n' + balance)] });
    expect(result.statements.map((item) => `${item.statementType}:${item.pages.join('+')}`)).toEqual(['balance_sheet:2']);
  });

  it('reads the comprehensive income statement as the income statement when no profit or loss statement is printed', () => {
    const insurer = figures(['Net premium revenue', 'Net insurance benefits', 'Investment income', 'Profit before tax', 'Taxation', 'Profit after tax', 'Earnings per share']);
    const result = classifyPages({
      pageCount: 2,
      ms: 0,
      pages: [
        page(1, 'CONDENSED INTERIM STATEMENT OF FINANCIAL POSITION\nAS AT 30 SEPTEMBER 2026\n' + balance),
        page(2, 'CONDENSED INTERIM STATEMENT OF\nCOMPREHENSIVE INCOME (UN-AUDITED)\nFOR THE NINE MONTHS PERIOD ENDED 30 SEPTEMBER 2026\n' + insurer),
      ],
    });
    expect(result.statements.map((item) => `${item.statementType}:${item.pages.join('+')}`)).toEqual(['balance_sheet:1', 'income_statement:2']);
  });

  it('leaves the comprehensive income statement alone when it only restates the profit, or a profit or loss statement exists', () => {
    const restated = 'STATEMENT OF COMPREHENSIVE INCOME\nFOR THE YEAR ENDED JUNE 30, 2026\n' + figures(['Profit after taxation', 'Items that will not be reclassified', 'Remeasurement of defined benefit plan', 'Related tax', 'Other comprehensive income', 'Total comprehensive income for the year']);
    expect(types(restated)).toEqual([]);
    const both = classifyPages({ pageCount: 2, ms: 0, pages: [page(1, 'STATEMENT OF PROFIT OR LOSS\n' + income), page(2, 'STATEMENT OF COMPREHENSIVE INCOME\n' + income)] });
    expect(both.statements.map((item) => `${item.statementType}:${item.pages.join('+')}`)).toEqual(['income_statement:1']);
  });
});

describe("page classifier: the filer's statements and their basis", () => {
  const selected = (pages: PageAnalysis[]) => classifyPages({ pageCount: pages.length, ms: 0, pages }).statements.map((item) => `${item.statementType}/${item.basis}:${item.pages.join('+')}`);
  const balance = figures(['NON-CURRENT ASSETS', 'Property, plant and equipment', 'Trade debts', 'TOTAL ASSETS', 'Certificate capital', 'CURRENT LIABILITIES', 'TOTAL EQUITY AND LIABILITIES']);
  const income = figures(['Sales - net', 'Cost of sales', 'Gross profit', 'Profit before taxation', 'Taxation', 'Profit for the period', 'Earnings per share']);
  const cash = figures(['CASH FLOWS FROM OPERATING ACTIVITIES', 'Cash generated from operations', 'Net cash used in investing activities', 'Net cash used in financing activities', 'Net increase in cash', 'Cash and cash equivalents at the end of the period']);

  it("reads a modaraba's profit or loss account by its own captions", () => {
    const modaraba = figures(['Rental income', 'Administrative expenses', 'Profit/(loss) before income tax', 'Income tax expense', 'Profit for the period', 'Earnings / (loss) per certificate']);
    expect(selected([page(1, 'ORCHID LEASING MODARABA\nCONDENSED INTERIM PROFIT AND LOSS ACCOUNT\n' + modaraba)])).toEqual(['income_statement/unknown:1']);
  });

  it("never takes the statements of another entity appended to the filing for the filer's", () => {
    const result = selected([
      page(1, 'ORCHID LEASING MODARABA\nCONDENSED INTERIM BALANCE SHEET\n' + balance),
      page(2, 'ORCHID LEASING MODARABA\nCONDENSED INTERIM CASH FLOW STATEMENT\n' + cash),
      page(3, 'SAFFRON WEAVING LIMITED\nCONDENSED INTERIM PROFIT AND LOSS ACCOUNT\n' + income),
    ]);
    expect(result).toEqual(['balance_sheet/unknown:1', 'cash_flow/unknown:2']);
  });

  it('reads the same name with OCR noise as the same entity', () => {
    const result = selected([
      page(1, 'ORCHID LEASING MODARABA\nCONDENSED INTERIM BALANCE SHEET\n' + balance),
      page(2, 'ORCHlD LEASlNG MODARABA\nCONDENSED INTERIM PROFIT AND LOSS ACCOUNT\n' + income),
    ]);
    expect(result).toEqual(['balance_sheet/unknown:1', 'income_statement/unknown:2']);
  });

  it('reads a scanned title behind the letters OCR made of a logo, and two title words run together', () => {
    const scanned = (title: string) => selected([page(1, `QUARRY CEMENT LIMITED\n${title}\nFOR THE HALF YEAR ENDED DECEMBER 31, 2026\nDec 2026 Dec 2025\nSales 1,200 1,100`, 'scanned')]);
    expect(scanned('4 QCL STATEMENT OF PROFIT OR LOSS (UNAUDITED)')).toEqual(['income_statement/unknown:1']);
    expect(scanned('sd Statement of Cash Flows')).toEqual(['cash_flow/unknown:1']);
    expect(selected([page(1, 'Condensed Interim Statement of Cashflows (Un-Audited)\n' + cash)])).toEqual(['cash_flow/unknown:1']);
    expect(selected([page(1, 'STATEMENT OF FINANCIALPOSITION\nAs at June 30, 2026\n' + balance)])).toEqual(['balance_sheet/unknown:1']);
  });

  it('takes the basis from a line of its own above the title', () => {
    const result = selected([
      page(1, 'CONDENSED INTERIM UNCONSOLIDATED\nSTATEMENT OF FINANCIAL POSITION\nAS AT SEPTEMBER 30, 2026\n' + balance),
      page(2, 'CONDENSED INTERIM CONSOLIDATED\nSTATEMENT OF FINANCIAL POSITION\nAS AT SEPTEMBER 30, 2026\n' + balance),
    ]);
    expect(result).toEqual(['balance_sheet/unconsolidated:1', 'balance_sheet/consolidated:2']);
  });

  it('never takes a sentence that wraps to start with a basis for a basis banner', () => {
    const result = selected([
      page(1, 'unconsolidated financial statements of the Company for the year ended June 30, 2026, except as stated below.\nOther text.'),
      page(2, 'STATEMENT OF FINANCIAL POSITION\nAS AT DECEMBER 31, 2026\n' + balance),
    ]);
    expect(result).toEqual(['balance_sheet/unknown:2']);
  });

  it("never reads a statement title under a notes heading as the statement (a note's disclosure)", () => {
    const note = 'NOTES TO THE CONDENSED INTERIM FINANCIAL STATEMENTS\nFOR THE NINE MONTHS ENDED MARCH 31, 2026\nCondensed interim statement of profit or loss\n' + income;
    expect(selected([page(1, note)])).toEqual([]);
  });

  it('never reads a statement title under a numbered note as the statement', () => {
    const note = '29.\n30.\nRECLASSIFICATION\nCorresponding figures have been reclassified as follows:\nCondensed interim statement of profit or loss\n2026 2025\n';
    expect(selected([page(1, note + income, 'scanned')])).toEqual([]);
  });

  it('takes a title that leaves out "statement of", but not the bare words', () => {
    expect(selected([page(1, 'Condensed Interim Consolidated Profit or Loss (Unaudited)\n' + income)])).toEqual(['income_statement/consolidated:1']);
    expect(selected([page(1, 'Statement of Condensed Interim Profit or Loss\n' + income)])).toEqual(['income_statement/unknown:1']);
    expect(selected([page(1, 'Condensed Interim Statement of Financial Profit or Loss [unaudited]\n' + income)])).toEqual(['income_statement/unknown:1']);
    expect(selected([page(1, 'Profit or loss\n' + income)])).toEqual([]);
  });

  it('reads only its own half of a page shared with a statement of changes in equity whose title wraps', () => {
    const half = (text: string) => text.split('\n').map((line) => `${' '.repeat(60)}${line}`).join('\n');
    const text = `${'Condensed Interim Statement of Changes'.padEnd(60)}Condensed Interim Statement of Cash Flows (Un-audited)\nin Equity (Un-audited)\n${half(cash)}`;
    const result = classifyPages({ pageCount: 1, ms: 0, pages: [page(1, text)] });
    expect(result.statements.map((item) => `${item.statementType}:${item.columns?.join('-')}`)).toEqual(['cash_flow:58-10000']);
  });

  it("keeps a note's profit and loss table out of the next basis: the notes are the statements' basis, not a contents entry's", () => {
    const bank = figures(['Mark-up / return / interest earned', 'Mark-up / return / interest expensed', 'Net mark-up / interest income', 'Fee and commission income', 'Profit before taxation', 'Taxation', 'Profit after taxation']);
    const bankBalance = figures(['ASSETS', 'Cash and balances with treasury banks', 'Advances', 'TOTAL ASSETS', 'Deposits and other accounts', 'Share capital', 'TOTAL LIABILITIES']);
    const result = selected([
      page(1, 'CONTENTS\nUnconsolidated Condensed Interim Statement of Financial Position        3\nNotes to the Unconsolidated Condensed Interim Financial Statements      5\nConsolidated Financial Statements                                       7'),
      page(2, 'Directors review\nThe Bank grew its deposits.'),
      page(3, 'UNCONSOLIDATED CONDENSED INTERIM STATEMENT OF FINANCIAL POSITION\nAS AT 31 MARCH 2026\n' + bankBalance),
      page(4, 'UNCONSOLIDATED CONDENSED INTERIM STATEMENT OF PROFIT AND LOSS ACCOUNT (UN-AUDITED)\n' + bank),
      page(5, 'NOTES TO THE UNCONSOLIDATED CONDENSED INTERIM FINANCIAL STATEMENTS (UN-AUDITED)\n1.  STATUS AND NATURE OF BUSINESS\n    The Bank is a banking company.'),
      page(6, '30. SEGMENT INFORMATION\n    Three months period ended 31 March 2026\nProfit and loss account\n' + bank),
      page(7, 'CONSOLIDATED CONDENSED INTERIM STATEMENT OF FINANCIAL POSITION\nAS AT 31 MARCH 2026\n' + bankBalance),
      page(8, 'CONSOLIDATED CONDENSED INTERIM STATEMENT OF PROFIT AND LOSS ACCOUNT (UN-AUDITED)\n' + bank),
    ]);
    expect(result).toEqual(['balance_sheet/unconsolidated:3', 'income_statement/unconsolidated:4', 'balance_sheet/consolidated:7', 'income_statement/consolidated:8']);
  });

  it('never takes a basis from a contents page for the statements that follow it', () => {
    const result = selected([
      page(1, 'CONTENTS\nUNCONSOLIDATED FINANCIAL STATEMENTS\nCondensed interim statement of financial position        6\nCONSOLIDATED FINANCIAL STATEMENTS\nCondensed interim consolidated statement of financial position        16'),
      page(2, 'Condensed interim statement of financial position\nAs at September 30, 2026\n' + balance),
      page(3, 'Condensed interim consolidated statement of financial position\nAs at September 30, 2026\n' + balance),
    ]);
    expect(result).toEqual(['balance_sheet/unknown:2', 'balance_sheet/consolidated:3']);
  });

  it('never continues a scanned cash flow onto the statement of changes in equity behind a logo', () => {
    const cashPage = 'QUARRY CEMENT LIMITED\nSTATEMENT OF CASH FLOWS (UNAUDITED)\nDec 2026 Dec 2025\nCash generated from operations 1,200 1,100';
    const equity = 'QUARRY CEMENT LIMITED\nav ‘0 STATEMENT OF CHANGES IN EQUITY (UNAUDITED)\n1,200 1,100 2,300\n1,300 1,400 2,700\n1,500 1,600 3,100\nBalance at the end of the period 4,000 4,100 8,100';
    expect(selected([page(1, cashPage, 'scanned'), page(2, equity, 'scanned')])).toEqual(['cash_flow/unknown:1']);
  });
});

describe('whole-page OCR of a scanned filing', () => {
  const found = (...types: Array<'income_statement' | 'balance_sheet' | 'cash_flow'>) => ({
    pages: [],
    statements: types.map((statementType, index) => ({ statementType, basis: 'unknown' as const, pages: [index + 1] })),
    notes: [{ topic: 'fixed_assets' as const, basis: 'unknown' as const, pages: [9], number: '5' }],
    selectedPages: [],
  });

  it('runs when the title strips missed the cash flow', () => {
    expect(needsWholePages(found('income_statement', 'balance_sheet'))).toBe(true);
    expect(needsWholePages(found('income_statement', 'balance_sheet', 'cash_flow'))).toBe(false);
  });
});

function row(id: string, label: string, cells: string[], headings: string[] = [], ocr = false): StatementRow {
  return { id, page: 1, label, cells, values: cells.map(parseFigure), note: null, headings, ocr };
}

function table(rows: StatementRow[], statementType: StatementTable['statementType'] = 'income_statement'): StatementTable {
  return {
    statementType,
    basis: 'unknown',
    pages: [1],
    method: 'docling-pdf',
    title: '',
    unitScale: 1000,
    unitPrinted: true,
    columns: [{ index: 0, header: '2023', periodEnd: '2023-12-31', months: statementType === 'balance_sheet' ? 0 : 12, kept: true }],
    rows,
  problems: [],
  };
}

describe('labels', () => {
  it('normalises printed labels', () => {
    expect(normalizeLabel('Stock-in-trade - net')).toBe('stock-in-trade - net');
    expect(normalizeLabel('Trade debts- net')).toBe('trade debts - net');
    expect(normalizeLabel('Long-term loans:')).toBe('long-term loans');
  });

  it('matches specific wording first, by side and heading, and claims uncaptioned totals', () => {
    const rows = [
      row('r1', 'Property, plant and equipment', ['1,768,485'], ['ASSETS', 'NON-CURRENT ASSETS']),
      row('r2', 'Long-term deposits', ['15,983']),
      row('r3', '', ['1,784,468']),
      row('r4', 'Stock-in-trade', ['4,312,764'], ['CURRENT ASSETS']),
      row('r5', 'Cash and bank balances', ['331,484']),
      row('r6', '', ['4,644,248']),
      row('r7', 'TOTAL ASSETS', ['6,428,716']),
      row('r8', 'Share capital', ['96,448'], ['EQUITY AND LIABILITIES', 'SHARE CAPITAL AND RESERVES']),
      row('r9', 'Current maturity of lease liabilities', ['1,000'], ['CURRENT LIABILITIES']),
    ];
    const { matches, unmatched } = matchRows('balance', rows);
    const items = Object.fromEntries(matches.map((match) => [match.row.id, match.items.join()]));
    expect(items).toMatchObject({
      r1: 'net_ppe',
      r3: 'total_non_current_assets',
      r4: 'total_inventory',
      r5: 'cash_and_equivalents',
      r6: 'total_current_assets',
      r7: 'total_assets',
      r8: 'share_capital',
      r9: 'current_portion_lease_liabilities',
    });
    expect(unmatched.map((item) => item.label)).toEqual(['Long-term deposits']);
  });

  it('gives a heading only the uncaptioned total its rows add up to (R3)', () => {
    const rows = [
      row('a1', 'Property, plant and equipment', ['1,768,485'], ['ASSETS', 'NON-CURRENT ASSETS']),
      row('a2', 'Intangible assets', ['14,012']),
      row('a3', '', ['1,782,497']),
      row('a4', 'Long-term deposits', ['15,983']),
      row('a5', '', ['1,798,480']),
      row('e1', '25,000,000 ordinary shares of Rs 10/= each', ['250,000,000'], ['EQUITY AND LIABILITIES', 'Share capital and reserves', 'Authorized Capital']),
      row('e2', 'Issued, subscribed and paid up capital', ['172,909,620']),
      row('e3', 'Accumulated profit', ['185,203,797']),
      row('e4', '', ['358,113,417']),
      row('c1', 'Short term borrowings', ['1,233,855,153'], ['CURRENT LIABILITIES']),
      row('c2', 'Accrued markup', ['26,176,195']),
      row('c3', '', ['1,260,031,348']),
      row('c4', 'Contingencies and commitments', ['-']),
      row('c5', '', ['3,700,987,123']),
    ];
    const items = Object.fromEntries(matchRows('balance', rows).matches.map((match) => [match.row.id, match.items.join()]));
    // The fixed-assets subtotal (a3) adds up too, but the last row that adds up closes the heading.
    expect(items.a3).toBeUndefined();
    expect(items.a5).toBe('total_non_current_assets');
    // Authorised capital is printed under equity but is not part of it.
    expect(items.e4).toBe('shareholders_equity');
    // The grand total below "Contingencies" is not the current liabilities.
    expect(items.c3).toBe('total_current_liabilities');
    expect(items.c5).toBeUndefined();
  });

  it('knows the wording PSX filings print for tax, levies, EPS, Islamic financing and older lease terms', () => {
    const cases: Array<[Parameters<typeof matchRows>[0], string, string, string[]]> = [
      ['income', 'Income tax (expense) / credit', 'taxation', []],
      ['income', 'Taxation (charge) / credit', 'taxation', []],
      ['income', 'Levies - minimum and final taxes', 'levies', []],
      ['income', 'Minimum tax differential', 'levies', []],
      ['income', 'Basic and diluted earnings per share', 'eps_basic+eps_diluted', []],
      ['income', 'Direct costs', 'cost_of_sales', []],
      ['income', 'Profit on bank deposits', 'interest_income', []],
      ['income', 'Mark-up / return / interest earned', 'interest_income', []],
      ['income', 'Mark-up / return / interest expensed', 'finance_cost', []],
      ['balance', 'Paid-up capital', 'share_capital', ['EQUITY AND LIABILITIES', 'SHARE CAPITAL AND RESERVES']],
      ['balance', 'Unappropriated profit / (accumulated loss)', 'retained_earnings', ['EQUITY AND LIABILITIES', 'SHARE CAPITAL AND RESERVES']],
      ['balance', 'Diminishing musharaka', 'long_term_debt_excl_leases', ['EQUITY AND LIABILITIES', 'NON-CURRENT LIABILITIES']],
      ['balance', 'Liabilities against assets subject to finance lease', 'lease_liabilities_non_current', ['EQUITY AND LIABILITIES', 'NON-CURRENT LIABILITIES']],
      ['balance', 'Current portion of liabilities against assets subject to finance lease', 'current_portion_lease_liabilities', ['EQUITY AND LIABILITIES', 'CURRENT LIABILITIES']],
      ['balance', 'Short-term finances', 'short_term_borrowings', ['EQUITY AND LIABILITIES', 'CURRENT LIABILITIES']],
      ['cash_flow', 'Profit received on bank deposits', 'cf_interest_income', ['CASH FLOWS FROM OPERATING ACTIVITIES']],
      ['cash_flow', 'Sale proceeds of property, plant and equipment', 'sale_of_assets', ['CASH FLOWS FROM INVESTING ACTIVITIES']],
    ];
    for (const [kind, label, item, headings] of cases) {
      const found = matchRows(kind, [row('r', label, ['1'], headings)]).matches[0]?.items.join('+');
      expect(found, label).toBe(item);
    }
    // The subtotal before levies is not profit before tax (which is after levies), nor is a levy line.
    expect(matchRows('income', [row('r', 'Profit before levies and income tax', ['1'])]).matches).toEqual([]);
    expect(matchRows('income', [row('r', 'Levy', ['1'])]).matches[0]?.items).toEqual(['levies']);
  });

  it('takes the uncaptioned total under split tax lines as taxation', () => {
    const rows = [
      row('a', 'PROFIT BEFORE TAXATION', ['276,363']),
      row('b', 'Taxation - Current', ['(408,584)']),
      row('c', 'Taxation - Deferred', ['79,389']),
      row('d', '', ['(329,195)']),
      row('e', 'EARNINGS PER SHARE - basic and diluted (Rupees)', ['(5.48)']),
    ];
    const items = matchRows('income', rows).matches.map((match) => `${match.row.id}:${match.items.join('+')}`);
    expect(items).toEqual(['a:profit_before_tax', 'd:taxation', 'e:eps_basic+eps_diluted']);
  });
});

describe('table repairs', () => {
  it('separates a heading fused onto its first row and closes the assets headings on the claims side', () => {
    const rows = [
      row('a', 'Stock-in-trade', ['4,312,764'], ['ASSETS', 'CURRENT ASSETS']),
      row('b', '', ['4,312,764']),
      row('c', 'TOTAL ASSETS', ['4,312,764']),
      row('d', 'Share capital', ['96,448'], ['EQUITY AND LIABILITIES', 'SHARE CAPITAL AND RESERVES']),
      row('e', 'Reserves', ['100']),
      row('f', '', ['96,548']),
    ];
    const items = Object.fromEntries(matchRows('balance', rows).matches.map((match) => [match.row.id, match.items.join()]));
    expect(items).toMatchObject({ b: 'total_current_assets', f: 'shareholders_equity' });
  });

  it('takes the exchange line only below the activity sections', () => {
    const rows = [
      row('a', 'Exchange loss - net', ['100'], ['CASH FLOWS FROM OPERATING ACTIVITIES']),
      row('b', 'Net cash generated from operating activities', ['1,000']),
      row('c', 'Net increase in cash and cash equivalents', ['1,000']),
      row('d', 'Net foreign exchange differences', ['(5)']),
    ];
    const items = Object.fromEntries(matchRows('cash_flow', rows).matches.map((match) => [match.row.id, match.items.join()]));
    expect(items.a).toBeUndefined();
    expect(items.d).toBe('fx_adjustments');
  });

  it.each([
    'Effect of movements in exchange rate on cash and cash equivalents',
    'Exchange (loss) / gain on cash and cash equivalents',
    'Currency translation difference on cash and cash equivalents',
    'Net foreign exchange difference on translating cash and bank balances',
    'Effects of exchange rate changes on cash & cash equivalents',
  ])('reads "%s" as the exchange line', (label) => {
    const [match] = matchRows('cash_flow', [row('a', label, ['(75,143)'])]).matches;
    expect(match?.items).toEqual(['fx_adjustments']);
  });

  it('does not take cash gained in a merger, or a loss allowance, for the exchange line', () => {
    const rows = [
      row('a', 'Acquisition of cash and cash equivalents pursuant to merger', ['25,949,860']),
      row('b', 'Opening expected credit loss allowance on cash and cash equivalents', ['(12)']),
      row('c', 'Exchange gain on foreign currency loans', ['40']),
    ];
    expect(matchRows('cash_flow', rows).matches).toEqual([]);
  });

  it('reads opening and closing cash written with an ampersand', () => {
    const rows = [
      row('a', 'Net increase in cash & cash equivalents', ['50']),
      row('b', 'Cash & cash equivalents at the beginning of the period', ['100']),
      row('c', 'Cash & cash equivalent at the end of the period', ['150']),
    ];
    expect(matchRows('cash_flow', rows).matches.map((match) => match.items.join())).toEqual(['net_change_in_cash', 'cash_at_beginning', 'cash_at_end']);
  });
});

describe('statement table from a cell grid', () => {
  const cell = (row: number, col: number, text: string, extra: Partial<TableCell> = {}): TableCell => ({ row, col, rowSpan: 1, colSpan: 1, text, columnHeader: false, rowHeader: false, rowSection: false, ...extra });
  const page: PageTables = {
    pageNumber: 10,
    method: 'docling-pdf',
    width: 612,
    height: 792,
    texts: [{ label: 'section_header', text: 'Statement of Cash Flows', bbox: [40, 40, 400, 60] }, { label: 'text', text: 'For the nine months ended September 30, 2025', bbox: [40, 62, 400, 75] }],
    tables: [
      {
        bbox: [40, 80, 580, 700],
        rows: 6,
        cols: 3,
        cells: [
          cell(0, 1, 'September 30, 2025', { columnHeader: true }),
          cell(0, 2, 'September 30,', { columnHeader: true }),
          cell(1, 0, 'Note'),
          cell(1, 1, "2024 ------ Rupees in '000 ------", { columnHeader: true, colSpan: 2 }),
          cell(2, 0, 'CASH FLOWS FROM FINANCING ACTIVITIES Dividends paid'),
          cell(2, 1, '(1,537,772)'),
          cell(2, 2, '(528,293)'),
          cell(3, 0, 'Lease rentals paid Net cash used in financing activities'),
          cell(3, 1, '(29,656) (1,567,428)'),
          cell(3, 2, '- (528,293)'),
          cell(4, 0, 'NET INCREASE IN CASH AND CASH EQUIVALENTS'),
          cell(4, 1, '(29,618)'),
          cell(4, 2, '(1,292,033)'),
        ],
      },
    ],
  };
  const table = buildStatementTable({ statementType: 'cash_flow', basis: 'unconsolidated', pages: [10] }, [page], { periodEnded: '2025-09-30', yearEndMonthDay: '-12-31' });

  it('gives a merged header cell\'s years to the columns under it', () => {
    expect(table.columns.map((column) => `${column.periodEnd}/${column.months}`)).toEqual(['2025-09-30/9', '2024-09-30/9']);
    expect(table.unitScale).toBe(1000);
  });

  it('splits a fused heading and a fused total row (R4b)', () => {
    expect(table.rows.map((item) => item.label)).toEqual(['Dividends paid', 'Lease rentals paid', 'Net cash used in financing activities', 'NET INCREASE IN CASH AND CASH EQUIVALENTS']);
    expect(table.rows[0]!.headings).toEqual(['CASH FLOWS FROM FINANCING ACTIVITIES']);
    expect(table.rows[2]!.values).toEqual([-1_567_428, -528_293]);
  });
});

describe('an OCR table whose first rows mix headings and column headers', () => {
  const cell = (row: number, col: number, text: string, extra: Partial<TableCell> = {}): TableCell => ({ row, col, rowSpan: 1, colSpan: 1, text, columnHeader: false, rowHeader: false, rowSection: false, ...extra });
  const page: PageTables = {
    pageNumber: 25,
    method: 'docling-ocr',
    width: 648,
    height: 828,
    texts: [{ label: 'section_header', text: 'ADAM SUGAR MILLS LIMITED STATEMENT OF FINANCIAL POSITION AS AT SEPTEMBER 30, 2018', bbox: [77, 98, 224, 126] }],
    tables: [
      {
        bbox: [75, 127, 579, 643],
        rows: 5,
        cols: 4,
        cells: [
          cell(0, 0, 'ASSETS'),
          cell(0, 1, 'Note', { columnHeader: true }),
          cell(0, 2, '2018 =£————————__', { columnHeader: true }),
          cell(0, 3, '2017 Rupees', { columnHeader: true }),
          cell(1, 0, 'Non-current assets'),
          cell(1, 3, '(Restated)'),
          cell(2, 0, 'Property, plant and equipment'),
          cell(2, 1, '6'),
          cell(2, 2, '1,814,627,166'),
          cell(2, 3, '= 1,580,825,659'),
          cell(3, 0, 'Long term deposits'),
          cell(3, 2, '32,400'),
          cell(3, 3, '32,400.'),
          cell(4, 2, '1,814,659,566'),
          cell(4, 3, '1,580,858,059'),
        ],
      },
    ],
  };
  const table = buildStatementTable({ statementType: 'balance_sheet', basis: 'unknown', pages: [25] }, [page], { periodEnded: '2018-09-30', yearEndMonthDay: null });

  it('reads the column headers beside the heading and keeps the headings', () => {
    expect(table.columns.map((column) => column.periodEnd)).toEqual(['2018-09-30', '2017-09-30']);
    expect(table.rows[0]!.label).toBe('Property, plant and equipment');
    expect(table.rows[0]!.headings).toEqual(['ASSETS', 'Non-current assets']);
  });
});

describe('header dates and side-by-side tables', () => {
  it('reads short header dates as full dates', () => {
    expect(expandShortDates('30-Jun-23 Rupees')).toBe('June 30, 2023 Rupees');
    expect(expandShortDates('30 Sep 2025')).toBe('September 30, 2025');
    expect(expandShortDates('31.12.2025')).toBe('December 31, 2025');
    expect(expandShortDates('1,234,567')).toBe('1,234,567');
    expect(describeColumns(['30-Jun-25', '30-Jun-24'], 'STATEMENT OF FINANCIAL POSITION', 'balance', { periodEnded: '2025' }).map((column) => column.periodEnd)).toEqual(['2025-06-30', '2024-06-30']);
  });

  it('splits a balance sheet printed in two halves into assets first, then equity and liabilities', () => {
    const cell = (row: number, col: number, text: string, columnHeader = false): TableCell => ({ row, col, rowSpan: 1, colSpan: 1, text, columnHeader, rowHeader: false, rowSection: false });
    const rows = ['Share capital|100|90|Property, plant|300|280', 'Reserves|50|40|Stock in trade|60|50', 'Trade payables|210|200|Cash and bank|0|0', 'Total|360|330|Total|360|330'];
    const table = {
      bbox: [0, 0, 800, 400] as [number, number, number, number],
      rows: rows.length + 1,
      cols: 6,
      cells: [
        cell(0, 0, 'EQUITY & LIABILITIES', true), cell(0, 1, '2023', true), cell(0, 2, '2022', true), cell(0, 3, 'ASSETS', true), cell(0, 4, '2023', true), cell(0, 5, '2022', true),
        ...rows.flatMap((line, index) => line.split('|').map((text, col) => cell(index + 1, col, text))),
      ],
    };
    const [first, second] = splitSideBySide(table);
    expect(first!.cells.find((item) => item.row === 1 && item.col === 0)?.text).toBe('Property, plant');
    expect(second!.cells.find((item) => item.row === 1 && item.col === 0)?.text).toBe('Share capital');
    expect(first!.cols).toBe(3);
    expect(splitSideBySide({ ...table, cells: table.cells.filter((item) => item.col < 3), cols: 3 })).toHaveLength(1);

    // The two halves come from one page: their rows keep distinct ids, or a cell could not be named
    // and one half's arithmetic would confirm the other's rows.
    const statement = buildStatementTable(
      { statementType: 'balance_sheet', basis: 'unconsolidated', pages: [5] },
      [{ pageNumber: 5, method: 'docling-pdf', width: 800, height: 600, texts: [{ label: 'section_header', text: 'Statement of Financial Position as at June 30, 2023', bbox: [0, 0, 400, 20] }], tables: [table] }],
      { periodEnded: '2023-06-30' },
    );
    const idsOf = statement.rows.map((item) => item.id);
    expect(idsOf.length).toBe(8);
    expect(new Set(idsOf).size).toBe(idsOf.length);
    expect(idsOf.slice(4)).toEqual(['p5.t1.r1', 'p5.t1.r2', 'p5.t1.r3', 'p5.t1.r4']);
  });
});

describe('columns and figures', () => {
  it('dates year-to-date and quarter columns from their headers (C1-C4)', () => {
    const columns = describeColumns(
      ['Nine Months Ended September 30, 2023', 'Nine Months Ended September 30, 2022', 'Quarter Ended September 30, 2023', 'Quarter Ended September 30, 2022'],
      'Condensed Interim Statement of Profit or Loss For the nine-months period and quarter ended September 30, 2023',
      'income',
      { periodEnded: '2023-09-30' },
    );
    expect(columns.map((column) => `${column.periodEnd}/${column.months}`)).toEqual(['2023-09-30/9', '2022-09-30/9', '2023-09-30/3', '2022-09-30/3']);
  });

  it('reads a month-range header as the period it spans (C10)', () => {
    // UBL's half-year profit and loss prints no "months ended": every column took the title's six
    // months, the quarter and half-year columns collided, and C6 dropped all four.
    const columns = describeColumns(
      ['April - June 2026', 'April - June 2025', 'January - June 2026', 'January - June 2025'],
      'UNCONSOLIDATED CONDENSED INTERIM PROFIT AND LOSS ACCOUNT (UN-AUDITED) FOR THE SIX MONTHS ENDED JUNE 30, 2026',
      'income',
      { periodEnded: '2026-06-30', yearEndMonthDay: '-12-31' },
    );
    expect(columns.map((column) => `${column.periodEnd}/${column.months}/${column.kept}`)).toEqual([
      '2026-06-30/3/true', '2025-06-30/3/true', '2026-06-30/6/true', '2025-06-30/6/true',
    ]);
    const nine = describeColumns(['Jul-Mar 2026', 'Jan-Mar 2026', 'July 2025 to June 2026'], 'Profit and loss account', 'income', { periodEnded: '2026-03-31' });
    expect(nine.map((column) => `${column.periodEnd}/${column.months}`)).toEqual(['2026-03-31/9', '2026-03-31/3', '2026-06-30/12']);
    // A range that disagrees with a printed phrase has no length it can be trusted for.
    expect(describeColumns(['Quarter ended April - June 2026'], 'P&L', 'income', { periodEnded: '2026-06-30' })[0]!.months).toBe(3);
    expect(describeColumns(['Six months January - March 2026'], 'P&L', 'income', { periodEnded: '2026-03-31' })[0]!.months).toBeNull();
  });

  it('takes the date and length from the title when the header prints only the year', () => {
    const columns = describeColumns(['2023', '2022'], 'Statement of Profit or Loss For the year ended December 31, 2023', 'income', { periodEnded: '2023' });
    expect(columns.map((column) => `${column.periodEnd}/${column.months}`)).toEqual(['2023-12-31/12', '2022-12-31/12']);
  });

  it('dates an interim column that prints no length from the year-end (C7) and drops duplicates (C6)', () => {
    const columns = describeColumns(['September 30, 2023', 'September 30, 2023'], 'Statement of Cash Flows', 'cash_flow', { periodEnded: '2023-09-30', yearEndMonthDay: '-12-31' });
    expect(columns.map((column) => `${column.months}:${column.kept}`)).toEqual(['9:false', '9:false']);
  });

  it('parses printed figures, trimming OCR residue but never guessing', () => {
    expect(parseFigure('(11,547,720)')).toBe(-11_547_720);
    expect(parseFigure('-')).toBe(0);
    expect(parseFigure('(5.48)')).toBe(-5.48);
    expect(parseFigure('1,244,944,640||')).toBe(1_244_944_640);
    expect(parseFigure('28,661,326,')).toBe(28_661_326);
    // Two figures fused into one cell are unreadable, never glued into a third number.
    expect(parseFigure('8 45,533,482')).toBeNull();
    expect(parseFigure('- 1,289')).toBeNull();
    expect(parseFigure('3 6,279')).toBeNull();
    expect(parseFigure('( 18,320,291 )')).toBe(-18_320_291);
    expect(parseFigure('( 18,320,291)')).toBe(-18_320_291);
    expect(parseFigure('(1;748,793,503)')).toBe(-1_748_793_503);
    expect(parseFigure('§94;104,443')).toBe(94_104_443);
    expect(parseFigure('2,48O,000')).toBeNull();
    expect(parseFigure('')).toBeNull();
  });

  it('keeps a figure negative when OCR lost one bracket, and reads a minus sign, footnote marks and Nil (V2, V3)', () => {
    expect(parseFigure('(1,234')).toBe(-1_234);
    expect(parseFigure('1,234)')).toBe(-1_234);
    expect(parseFigure('\u22121,234')).toBe(-1_234);
    expect(parseFigure('1,234*')).toBe(1_234);
    expect(parseFigure('(1,234)†')).toBe(-1_234);
    expect(parseFigure('Nil')).toBe(0);
    expect(parseFigure('nil')).toBe(0);
    // Still never guessed: lakh grouping and a dash before digits (a table rule as often as a minus).
    expect(parseFigure('12,34,567')).toBeNull();
    expect(parseFigure('\u20131,234')).toBeNull();
  });
});

describe('validation', () => {
  const income = [
    row('s', 'NET SALES', ['15,879,229']),
    row('c', 'Cost of sales', ['(11,547,720)']),
    row('g', 'GROSS PROFIT', ['4,331,509']),
    row('d', 'Distribution and marketing costs', ['(1,951,719)']),
    row('a', 'Administrative expenses', ['(686,168)']),
    row('o', 'Other income', ['269,967']),
    row('t', '', ['(2,367,920)']),
    row('p', 'OPERATING PROFIT', ['1,963,589']),
  ];

  it('confirms running totals by arithmetic (A1)', () => {
    const confirmed = confirmTotals(table(income));
    expect([...confirmed.keys()].sort()).toEqual(['a', 'c', 'd', 'g', 'o', 'p', 's', 't']);
  });

  it('does not confirm a total that does not add up', () => {
    const broken = income.map((item) => (item.id === 'g' ? row('g', 'GROSS PROFIT', ['4,331,590']) : item));
    const confirmed = confirmTotals(table(broken));
    expect(confirmed.has('s')).toBe(false);
  });

  it('tells the asset side from the claims side by their own headings (R6)', () => {
    const itemsOf = (rows: StatementRow[]) => matchRows('balance', rows).matches.flatMap((match) => match.items);
    // An insurer: no "equity and liabilities" heading.
    expect(itemsOf([row('a', 'Property and equipment', ['1', '1'], ['Assets']), row('b', 'Deferred taxation', ['5', '4'], ['Liabilities', 'Underwriting provisions'])])).toEqual(['net_ppe', 'deferred_taxes']);
    // Claims printed first: the assets after them are still assets.
    expect(itemsOf([row('a', 'Share capital', ['9', '9'], ['EQUITY AND LIABILITIES', 'Share capital and reserves']), row('b', 'Stock-in-trade', ['3', '2'], ['ASSETS', 'Current assets']), row('c', 'Deferred taxation', ['5', '4'])])).toEqual(['share_capital', 'total_inventory', 'deferred_tax_asset']);
    // A bank's equity stands under "Represented by", here after a "Liabilities" the scan misread.
    expect(itemsOf([row('a', 'Advances', ['9', '9'], ['ASSETS']), row('b', 'Share capital', ['3', '2'], ['REPRESENTED BY:'])])).toContain('share_capital');
  });

  it('does not read a bank\u2019s nil finance lease line as having no lease liabilities', () => {
    const bank = (cells: string[]) => matchRows('balance', [row('l', 'Liabilities against assets subject to finance lease', cells, ['LIABILITIES']), row('n', 'NET ASSETS', ['5', '5'])]).matches.flatMap((match) => match.items);
    expect(bank(['-', '-'])).not.toContain('lease_liabilities_non_current');
    expect(bank(['120', '-'])).toContain('lease_liabilities_non_current');
  });

  it('moves "Total equity" off the last part of equity, which takes the caption above it (R8)', () => {
    const labels = (total: string[]) => {
      const rows = [row('c', 'Paid-up capital', ['653', '653']), row('p', 'Total equity', ['1,252', '1,796'], ['Revenue reserves', 'Unappropriated profits']), row('t', '', total)];
      settleSlippedTotals('balance_sheet', rows);
      return rows.slice(1).map((item) => item.label);
    };
    expect(labels(['1,905', '2,449'])).toEqual(['Unappropriated profits', 'Total equity']);
    expect(labels(['1,905', '9,449'])).toEqual(['Total equity', '']);
  });

  it('settles the caption of the claims total by total assets (R16)', () => {
    const labels = (captions: Array<[string, string[]]>) => {
      const rows = [row('a', 'TOTAL ASSETS', ['973', '873']), ...captions.map(([label, cells], i) => row(`c${i}`, label, cells))];
      settleSlippedTotals('balance_sheet', rows);
      return rows.slice(1).map((item) => item.label);
    };
    expect(labels([['TOTAL EQUITY AND LIABILITIES', ['540', '437']], ['', ['972', '873']]])).toEqual(['', 'TOTAL EQUITY AND LIABILITIES']);
    expect(labels([['TOTAL EQUITY AND LIABILITIES', ['973', '873']], ['', ['973', '873']]])).toEqual(['TOTAL EQUITY AND LIABILITIES', '']);
    expect(labels([['TOTAL EQUITY AND LIABILITIES', ['540', '437']], ['', ['972', '800']]])).toEqual(['TOTAL EQUITY AND LIABILITIES', '']);
    expect(labels([['', ['400', '300']], ['Total Liabilities', ['973', '873']]])).toEqual(['', '']);
    expect(labels([['', ['400', '300']], ['Total Liabilities', ['573', '573']]])).toEqual(['', 'Total Liabilities']);
  });

  it('gives "Total assets" to the total under it when the arithmetic says the caption slipped (R8)', () => {
    const slipped = () => [row('n', '', ['300', '280']), row('c', 'Cash and bank balances', ['40', '50']), row('t', 'Total assets', ['90', '70']), row('u', '', ['390', '350'])];
    const rows = slipped();
    settleSlippedTotals('balance_sheet', rows);
    expect(rows.map((item) => item.label)).toEqual(['', 'Cash and bank balances', '', 'Total assets']);
    // The next uncaptioned row is not the sum in the comparative column: nothing moves.
    const other = slipped();
    other[3] = row('u', '', ['390', '999']);
    settleSlippedTotals('balance_sheet', other);
    expect(other[2]!.label).toBe('Total assets');
    const liabilities = slipped();
    liabilities[2]!.label = 'TOTAL LIABILITIES';
    settleSlippedTotals('balance_sheet', liabilities);
    expect(liabilities.map((item) => item.label)).toEqual(['', 'Cash and bank balances', '', 'TOTAL LIABILITIES']);
    // Equity plus total liabilities is the grand total: the caption is where it belongs.
    const right = slipped();
    right[0]!.headings = ['SHARE CAPITAL AND RESERVES'];
    right[1]!.headings = ['CURRENT LIABILITIES'];
    right[2]!.label = 'TOTAL LIABILITIES';
    settleSlippedTotals('balance_sheet', right);
    expect(right[2]!.label).toBe('TOTAL LIABILITIES');
  });

  it('delivers nothing from a row with two figures in one cell (R9)', () => {
    const rows = [row('s', 'Issued, subscribed and paid up capital', ['1,426,305 41,687,547', '46,410,681'])];
    const drops: Drop[] = [];
    expect(valuesFromMatches('balance', table(rows), [{ row: rows[0]!, items: ['share_capital'], rule: '' } as never], new Map(), drops)).toEqual([]);
    expect(drops[0]!.reason).toMatch(/^R9/u);
  });

  it('drops the values of a failed identity (I1) and keeps expenses positive (U3)', () => {
    const rows = [row('s', 'Revenue', ['1,000']), row('c', 'Cost of sales', ['(600)']), row('g', 'Gross profit', ['500'])];
    const t = table(rows);
    const drops: Drop[] = [];
    const values = valuesFromMatches('income', t, matchRows('income', rows).matches, new Map(), drops);
    expect(values.find((value) => value.key === 'cost_of_sales')?.value).toBe(600_000);
    const kept = applyChecks(values, [t], drops);
    expect(kept).toEqual([]);
    expect(drops.map((drop) => drop.reason)).toEqual([expect.stringMatching(/^I1/u)]);
  });

  it('keeps a net change in cash the three activities prove when opening and closing cash do not agree (F5)', () => {
    const cash = (financing: string) => {
      const rows = [
        row('o', 'Net cash generated from operating activities', ['700']),
        row('i', 'Net cash used in investing activities', ['(60)']),
        row('f', 'Net cash used in financing activities', [financing]),
        row('n', 'Net increase in cash and cash equivalents', ['85']),
        row('b', 'Cash and cash equivalents at beginning of the period', ['2,049']),
        // 2,049 + 85 = 2,134, printed 2,143.
        row('e', 'Cash and cash equivalents at end of the period', ['2,143']),
      ];
      const t: StatementTable = { ...table(rows), statementType: 'cash_flow' };
      return applyChecks(valuesFromMatches('cash_flow', t, matchRows('cash_flow', rows).matches, new Map(), []), [t], []).map((value) => value.key);
    };
    expect(cash('(555)')).toEqual(['cash_from_operations', 'cash_from_investing', 'cash_from_financing', 'net_change_in_cash']);
    // 700 - 60 - 455 is not 85: nothing vouches for the net change either.
    expect(cash('(455)')).toEqual([]);
  });

  it('delivers a tax credit negative and a tax charge positive, whichever sign the filing prints (U3, I2)', () => {
    const run = (cells: [string, string, string]) => {
      const rows = [row('b', 'Loss before taxation', [cells[0]]), row('t', 'Taxation', [cells[1]]), row('a', 'Loss for the year', [cells[2]])];
      const t = table(rows);
      const drops: Drop[] = [];
      const kept = applyChecks(valuesFromMatches('income', t, matchRows('income', rows).matches, new Map(), drops), [t], drops);
      return Object.fromEntries(kept.map((value) => [value.key, value.value]));
    };
    // Expenses in brackets, so an unbracketed tax line is a credit: -1,000 + 200 = -800.
    expect(run(['(1,000)', '200', '(800)'])).toEqual({ profit_before_tax: -1_000_000, taxation: -200_000, profit_after_tax: -800_000 });
    // A charge, printed in brackets: 1,000 - 300 = 700.
    expect(run(['1,000', '(300)', '700'])).toEqual({ profit_before_tax: 1_000_000, taxation: 300_000, profit_after_tax: 700_000 });
    // A filing that prints expenses unbracketed and the credit in brackets: -1,000 + 200 = -800.
    expect(run(['(1,000)', '(200)', '(800)'])).toEqual({ profit_before_tax: -1_000_000, taxation: -200_000, profit_after_tax: -800_000 });
  });

  it('reads a credit from the sum between two profit lines whose captions name no item (U3, A1)', () => {
    const run = (rows: StatementRow[]) => {
      const t = table(rows);
      const drops: Drop[] = [];
      const kept = applyChecks(valuesFromMatches('income', t, matchRows('income', rows).matches, confirmTotals(t), drops), [t], drops);
      return Object.fromEntries(kept.map((value) => [value.key, value.value]));
    };
    // -5,986 + 900 = -5,086: the levy raised the profit.
    expect(run([row('b', 'Profit before levies', ['(5,986)']), row('l', 'Levies', ['900']), row('m', 'Profit after levies and taxation', ['(5,086)'])]).levies).toBe(-900_000);
    expect(run([row('b', 'Profit before levies', ['5,986']), row('l', 'Levies', ['(900)']), row('m', 'Profit after levies and taxation', ['5,086'])]).levies).toBe(900_000);
    // Tax lines adding up to their own total, printed as positive costs: charges.
    expect(run([row('l', 'Levies', ['900']), row('t', 'Deferred', ['100']), row('m', 'Total tax expense for the year', ['1,000'])]).levies).toBe(900_000);
  });

  it('delivers an OCR figure only when a check confirms it (V6)', () => {
    const rows = [row('s', 'Sales - net', ['3,762,793,904'], [], true), row('c', 'Cost of sales', ['(3,658,075,471)'], [], true), row('f', 'Finance cost', ['(108,547,214)'], [], true)];
    const t = { ...table(rows), method: 'docling-ocr' as const, unitScale: 1 };
    const drops: Drop[] = [];
    const values = valuesFromMatches('income', t, matchRows('income', rows).matches, confirmTotals(t), drops);
    const kept = applyChecks(values, [t], drops);
    expect(kept).toEqual([]);
    expect(drops.every((drop) => drop.reason.startsWith('V6'))).toBe(true);
  });

  it('holds a scanned figure whose sums close only within rounding, and keeps the same figure from a text layer (V7)', () => {
    const run = (ocr: boolean, gross: string) => {
      const rows = [row('s', 'Revenue', ['1,000,000'], [], ocr), row('c', 'Cost of sales', ['(600,000)'], [], ocr), row('g', 'Gross profit', [gross], [], ocr)];
      const t = { ...table(rows), unitScale: 1 };
      return applyChecks(valuesFromMatches('income', t, matchRows('income', rows).matches, confirmTotals(t), []), [t], []).length;
    };
    expect(run(true, '400,001')).toBe(0);
    expect(run(true, '400,000')).toBe(3);
    expect(run(false, '400,001')).toBe(3);
  });

  it('never proves a subtotal by a later one-line section it cancels out of (A1)', () => {
    // The investing total should be (300): read without its brackets, it cancels its own rows, and
    // everything above the financing total then "adds up" to that total.
    const t = table(
      [
        row('a', 'Fixed capital expenditure', ['(500)']),
        row('b', 'Dividend income received', ['200']),
        row('i', 'Total cash used in investing activities', ['300']),
        row('d', 'Dividend paid', ['(70)']),
        row('f', 'Total cash used in financing activities', ['(70)']),
      ],
      'cash_flow',
    );
    expect([...confirmTotals(t).keys()]).toEqual([]);
  });

  it('leaves authorised capital out of the equity sum, where it could stand in for a lost digit (A1)', () => {
    const equity = (profit: string) =>
      confirmTotals(
        table(
          [
            row('u', '20,000,000 shares of Rs.10 each', ['200,000'], ['SHARE CAPITAL AND RESERVES', 'Authorized capital']),
            row('i', 'Issued, subscribed and paid up capital', ['119,460']),
            row('p', 'Unappropriated profit', [profit]),
            row('t', '', ['372,224']),
          ],
          'balance_sheet',
        ),
      ).size;
    expect(equity('252,764')).toBe(3);
    expect(equity('52,764')).toBe(0);
  });

  it('drops a native figure no check confirms too, and keeps the ones a sum confirms (V6)', () => {
    const rows = [row('s', 'Revenue', ['1,000']), row('c', 'Cost of sales', ['(600)']), row('g', 'Gross profit', ['400']), row('f', 'Finance cost', ['(50)'])];
    const t = table(rows);
    const drops: Drop[] = [];
    const kept = applyChecks(valuesFromMatches('income', t, matchRows('income', rows).matches, confirmTotals(t), drops), [t], drops);
    expect(kept.map((value) => value.key).sort()).toEqual(['cost_of_sales', 'gross_profit', 'revenue']);
    expect(drops).toEqual([{ item: 'finance_cost', reason: 'V6: no check confirms it (2023-12-31/12)' }]);
  });

  it('confirms EPS when every column implies the same share count (E1), and not otherwise', () => {
    const run = (eps: [string, string], capital?: string) => {
      const rows = [
        row('b', 'Profit before taxation', ['1,000', '800']),
        row('t', 'Taxation', ['(300)', '(240)']),
        row('a', 'Profit for the year', ['700', '560']),
        row('e', 'Earnings per share - basic and diluted', eps),
      ];
      const t = { ...table(rows), columns: [
        { index: 0, header: '2023', periodEnd: '2023-12-31', months: 12, kept: true },
        { index: 1, header: '2022', periodEnd: '2022-12-31', months: 12, kept: true },
      ] };
      const drops: Drop[] = [];
      const income = valuesFromMatches('income', t, matchRows('income', rows).matches, new Map(), drops);
      if (!capital) return applyChecks(income, [t], drops).filter((value) => value.key === 'eps_basic');
      const equity = [row('c', 'Share capital', [capital], ['SHARE CAPITAL AND RESERVES']), row('r', 'Reserves', ['500']), row('s', '', [String(Number(capital.replace(',', '')) + 500)])];
      const sheet = table(equity, 'balance_sheet');
      const balance = valuesFromMatches('balance', sheet, matchRows('balance', equity).matches, confirmTotals(sheet), drops).map((value) => ({ ...value, cell: value.cell && { ...value.cell, table: 1 } }));
      return applyChecks([...income, ...balance], [t, sheet], drops).filter((value) => value.key === 'eps_basic');
    };
    // 700,000 / 7.00 = 100,000 shares and 560,000 / 5.60 = 100,000 shares.
    expect(run(['7.00', '5.60']).map((value) => value.checks)).toEqual([['E1 same share count in every column'], ['E1 same share count in every column']]);
    // 5.60 misread as 8.60: the columns no longer agree, so neither EPS is delivered.
    expect(run(['7.00', '8.60'])).toEqual([]);
    // E2: 1,000,000 of paid-up capital is 100,000 shares, which settles which of the two was misread.
    expect(run(['7.00', '8.60'], '1,000').map((value) => [value.value, value.checks])).toEqual([[7, ['E2 profit over paid-up shares']]]);
    expect(run(['7.00', '8.60'], '2,000')).toEqual([]);
    // The profit printed again on the per-share line (PTL, December 2025) agrees with itself in every column.
    expect(run(['700', '560'])).toEqual([]);
  });

  it('confirms EPS of any size against the listed share count the platform sends (E4)', () => {
    const run = (eps: string, listedShares: number | null) => {
      const rows = [row('b', 'Profit before taxation', ['1,000']), row('t', 'Taxation', ['(300)']), row('a', 'Profit for the year', ['700']), row('e', 'Earnings per share - basic and diluted', [eps])];
      const t = table(rows);
      return applyChecks(valuesFromMatches('income', t, matchRows('income', rows).matches, new Map(), []), [t], [], undefined, listedShares).filter((value) => value.key === 'eps_basic').map((value) => value.value);
    };
    // 700,000 over 14,000,000 shares is 0.05.
    expect(run('0.05', 14_000_000)).toEqual([0.05]);
    expect(run('0.06', 14_000_000)).toEqual([]);
    expect(run('0.05', null)).toEqual([]);
  });

  it('confirms EPS from a column elsewhere with the same share count (E3), but not from the same column printed twice', () => {
    const statement = (index: number, basis: 'consolidated' | 'unconsolidated', cells: Record<'before' | 'tax' | 'after' | 'eps', string>) => {
      const rows = [
        row('b', 'Profit before taxation', [cells.before]),
        row('t', 'Taxation', [cells.tax]),
        row('a', 'Profit for the year', [cells.after]),
        row('e', 'Earnings per share - basic and diluted', [cells.eps]),
      ];
      const t = { ...table(rows), basis, columns: [{ index: 0, header: '2023', periodEnd: '2023-12-31', months: 12, kept: true }] };
      const values = valuesFromMatches('income', t, matchRows('income', rows).matches, new Map(), []);
      return { t, values: values.map((value) => ({ ...value, basis, cell: value.cell && { ...value.cell, table: index } })) };
    };
    const eps = (...statements: Array<ReturnType<typeof statement>>) =>
      applyChecks(statements.flatMap(({ values }) => values), statements.map(({ t }) => t), []).filter((value) => value.key === 'eps_basic').map((value) => value.value);
    const own = { before: '1,000', tax: '(300)', after: '700', eps: '7.00' };
    // 700,000 / 7.00 and 900,000 / 9.00 are both 100,000 shares.
    expect(eps(statement(0, 'unconsolidated', own), statement(1, 'consolidated', { before: '1,300', tax: '(400)', after: '900', eps: '9.00' }))).toEqual([7, 9]);
    // 9.00 misread as 6.00 is 150,000 shares: neither figure is proven.
    expect(eps(statement(0, 'unconsolidated', own), statement(1, 'consolidated', { before: '1,300', tax: '(400)', after: '900', eps: '6.00' }))).toEqual([]);
    expect(eps(statement(0, 'unconsolidated', own), statement(1, 'unconsolidated', own))).toEqual([]);
  });

  it('drops negative sale proceeds, a misprint or a shifted row (U4)', () => {
    const rows = [
      row('p', 'Sale proceeds from disposal of operating fixed assets', ['(136,311)'], ['CASH FLOWS FROM INVESTING ACTIVITIES']),
      row('i', 'Short-term investments made', ['59,157']),
    ];
    const t = table(rows, 'cash_flow');
    const drops: Drop[] = [];
    const values = valuesFromMatches('cash_flow', t, matchRows('cash_flow', rows).matches, confirmTotals(t), drops);
    expect(values.map((value) => value.key)).not.toContain('sale_of_assets');
    expect(drops).toEqual([{ item: 'sale_of_assets', reason: 'negative for 2023-12-31' }]);
  });
});

describe('cross-filing comparison', () => {
  const filing = (id: string, value: number, periodEnd = '2024-12-31') => ({
    schemaVersion: 2,
    filing: { symbol: 'HPL', url: `https://financials.psx.com.pk/lib/DownloadPDF.php?id=${id}`, periodEnded: periodEnd },
    periods: [{ periodEnd, months: 0, basis: 'consolidated', balance: { total_current_liabilities: { value, source: 'reported', page: 26, text: '(total) | 6,532,317' } } }],
  });

  it('reports a figure two filings print differently, and nothing else', () => {
    const { compared, disagreements } = compare([filing('264465', 6_532_317_000), filing('253213', 6_532_317_000), filing('258531', 13_556_735_000)]);
    expect(compared).toBe(1);
    expect(disagreements).toHaveLength(1);
    expect(disagreements[0]).toContain('258531: 13,556,735,000');
    expect(compare([filing('264465', 1), filing('253213', 1)]).disagreements).toEqual([]);
  });
});

describe('sidecar output', () => {
  it('maps pages back to the filing', () => {
    const empty = { width: 612, height: 792, texts: [], tables: [] };
    const mapped = fromSidecar(
      { schemaVersion: 1, native: [{ index: 1, ...empty }, { index: 2, ...empty }], images: [{ file: 'scan-25.png', ...empty }], seconds: {} },
      { nativePdf: 'native.pdf', nativePages: [45, 46], images: [{ file: '/tmp/x/scan-25.png', pageNumber: 25 }] },
    );
    expect(mapped.pages.map((item) => `${item.pageNumber}:${item.method}`)).toEqual(['25:docling-ocr', '45:docling-pdf', '46:docling-pdf']);
  });
});
