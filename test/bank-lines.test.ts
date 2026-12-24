import { describe, expect, it } from 'vitest';
import { buildPeriods, type ReportedValue } from '../src/financials/derive.js';
import { matchRows } from '../src/pipeline/labels.js';
import { buildStatementTable, parseFigure, undoubleCells, type StatementRow, type StatementTable } from '../src/pipeline/normalize.js';
import type { PageTables, TableCell } from '../src/pipeline/tables.js';
import { applyChecks, confirmTotals, valuesFromMatches, type Drop } from '../src/pipeline/validate.js';

// Every figure and caption here is invented; only the wording of a bank statement's lines is the
// conventional one.

function row(id: string, label: string, cells: string[], headings: string[] = []): StatementRow {
  return { id, page: 1, label, cells, values: cells.map(parseFigure), note: null, headings, ocr: false };
}

function table(statementType: StatementTable['statementType'], rows: StatementRow[]): StatementTable {
  const months = statementType === 'balance_sheet' ? 0 : 12;
  return {
    statementType,
    basis: 'unconsolidated',
    pages: [1],
    method: 'docling-pdf',
    title: '',
    unitScale: 1000,
    unitPrinted: true,
    columns: [
      { index: 0, header: '2025', periodEnd: '2025-12-31', months, kept: true },
      { index: 1, header: '2024', periodEnd: '2024-12-31', months, kept: true },
    ],
    rows,
    problems: [],
  };
}

const KIND = { income_statement: 'income', balance_sheet: 'balance', cash_flow: 'cash_flow' } as const;

/** What a statement delivers: the label rules, table sums and every identity, as production runs them. */
function delivered(source: StatementTable): { values: ReportedValue[]; drops: Drop[] } {
  const kind = KIND[source.statementType];
  const drops: Drop[] = [];
  const values = applyChecks(valuesFromMatches(kind, source, matchRows(kind, source.rows).matches, confirmTotals(source), drops), [source], drops);
  return { values, drops };
}

/** key -> [2025, 2024] in thousands. */
function byKey(values: ReportedValue[]): Record<string, Array<number | undefined>> {
  const out: Record<string, Array<number | undefined>> = {};
  for (const value of values) (out[value.key] ??= [undefined, undefined])[value.periodEnd === '2025-12-31' ? 0 : 1] = value.value / 1000;
  return out;
}

const itemOf = (kind: 'income' | 'balance' | 'cash_flow', label: string, headings: string[] = []) => matchRows(kind, [row('r', label, ['1'], headings)]).matches[0]?.items.join('+');

describe('bank line labels', () => {
  it('maps the conventional and Islamic wordings of the interest lines to the contract items', () => {
    const cases: Array<[string, string]> = [
      ['Mark-up / return / interest earned', 'interest_income'],
      ['Mark-up / interest earned', 'interest_income'],
      ['Profit / return earned on financings, investments and placements', 'interest_income'],
      ['Mark-up / return / interest expensed', 'finance_cost'],
      ['Return on deposits and other dues expensed', 'finance_cost'],
      ['Net mark-up / interest income', 'net_interest_income'],
      ['Net interest income', 'net_interest_income'],
      ['Net spread earned', 'net_interest_income'],
      ['Total non mark-up / interest expenses', 'operating_expenses'],
      ['Total non-mark-up/interest expenses', 'operating_expenses'],
      ['Profit before taxation', 'profit_before_tax'],
      ['Profit before taxation from continuing operations', 'profit_before_tax'],
      ['Profit after taxation', 'profit_after_tax'],
      ['Profit after taxation for the year', 'profit_after_tax'],
      ['Earnings per share - basic and diluted - Restated', 'eps_basic+eps_diluted'],
      ['Equity shareholders of the holding company', 'net_income_to_owners'],
      ['Equity holders of the Bank', 'net_income_to_owners'],
      ['Owners of Example Oilfields Limited (EOL)', 'net_income_to_owners'],
      ['Profit / (loss) attributable to: Owners of the Holding Company', 'net_income_to_owners'],
      ['The equity holders of the holding company', 'net_income_to_owners'],
    ];
    for (const [label, item] of cases) expect(itemOf('income', label), label).toBe(item);
  });

  it('takes the sum, not the continuing profit, where a line proves the discontinued one comes on top (R17)', () => {
    const rows = (discontinued: string, total: string) => [
      row('a', 'Profit for the period', ['1,800']),
      row('b', 'Profit from discontinued operations, net of tax', [discontinued]),
      row('c', 'Other comprehensive income', ['40']),
      row('d', '', [total]),
    ];
    const profit = (printed: StatementRow[]) => matchRows('income', printed).matches.filter(({ items }) => items.includes('profit_after_tax')).map((match) => match.row.id);
    expect(profit(rows('19,500', '21,300'))).toEqual(['d']);
    expect(profit(rows('19,500', '1,840'))).toEqual(['a']);
    expect(profit(rows('-', '1,800'))).toEqual(['a']);
  });

  it("takes the owners' share of the profit, not of comprehensive income or of the EPS", () => {
    const rows = [
      row('a', 'Profit for the period', ['700']),
      row('b', 'Owners of the Holding Company', ['600'], ['Attributable to:']),
      row('c', 'Non-controlling interest', ['100']),
      row('d', 'Total comprehensive income for the period', ['900']),
      row('e', 'Owners of the Holding Company', ['750'], ['Attributable to:']),
      row('f', 'Earnings per share - basic and diluted', []),
      row('g', 'Attributable to owners of the Holding Company', ['6.00']),
    ];
    const ownersRows = (printed: StatementRow[]) => matchRows('income', printed).matches.filter(({ items }) => items.includes('net_income_to_owners')).map((match) => match.row.id);
    expect(ownersRows(rows)).toEqual(['b']);
    // Printed below comprehensive income, and misspelt, but still dividing the profit.
    expect(ownersRows([rows[0]!, rows[3]!, row('h', 'Equity holders of the Holding Company', ['600'], ['PROFIT FOR THE PERIOD ATTRBUTABLE TO:'])])).toEqual(['h']);
  });

  it('leaves the lines that are not the item they resemble unmatched', () => {
    // A component of the expense total, a total of another thing, a net figure after provisions,
    // a subtotal before provisions, the continuing-operations part of the year's profit, and an
    // interest note line: none is what the contract item names.
    for (const label of [
      'Operating expenses',
      'Total non mark-up / interest income',
      'Total income',
      'Net mark-up / interest income after provisions',
      'Profit before credit loss allowance',
      'Profit after taxation from continuing operations',
      'Mark-up / interest earned on advances',
      'Fee and commission income',
      'Credit loss allowance and write-offs - net',
    ]) {
      expect(itemOf('income', label), label).toBeUndefined();
    }
  });

  it('maps the bank asset lines the contract has an item for, and not the ones it has none for', () => {
    const cases: Array<[string, string]> = [
      ['Advances', 'loans_and_advances'],
      ['Advances - net of provision', 'loans_and_advances'],
      ['Financings', 'loans_and_advances'],
      ['Islamic financing and related assets', 'loans_and_advances'],
      ['Property and equipment', 'net_ppe'],
      ['Right-of-use of assets', 'right_of_use_assets'],
      ['Deferred tax assets', 'deferred_tax_asset'],
    ];
    for (const [label, item] of cases) expect(itemOf('balance', label, ['ASSETS']), label).toBe(item);
    // "Investments" mixes held-to-maturity and trading securities; cash and treasury balances
    // are not cash and bank balances; deposits are the bank's liability, not a trade deposit.
    for (const label of ['Cash and balances with treasury banks', 'Balances with other banks', 'Lendings to financial institutions', 'Investments', 'Other assets']) {
      expect(itemOf('balance', label, ['ASSETS']), label).toBeUndefined();
    }
    for (const label of ['Deposits and other accounts', 'Borrowings', 'Bills payable', 'Subordinated debt', 'Other liabilities', 'Surplus on revaluation of assets - net']) {
      expect(itemOf('balance', label, ['LIABILITIES']), label).toBeUndefined();
    }
  });

  it('maps a bank\'s lease payment only when the caption is that line alone, not two lines the table model fused', () => {
    const financing = ['CASH FLOW FROM FINANCING ACTIVITIES'];
    expect(itemOf('cash_flow', 'Payment of lease liability against right-of-use assets', financing)).toBe('lease_payments');
    expect(itemOf('cash_flow', 'Payment of lease liability including prepayments', financing)).toBe('lease_payments');
    // The second line is the repayment of subordinated debt; its figure must not become lease payments.
    expect(itemOf('cash_flow', 'Payment of lease liability against Payment of sub ordinated debt', financing)).toBeUndefined();
  });

  it('keeps a bank\'s lease liabilities and deferred tax placed although it prints no current / non-current headings', () => {
    expect(itemOf('balance', 'Lease liabilities', ['LIABILITIES'])).toBe('lease_liabilities_non_current');
    expect(itemOf('balance', 'Deferred tax liabilities', ['LIABILITIES'])).toBe('deferred_taxes');
  });
});

describe('a bank income statement', () => {
  /** 1,000 - 600 = 400; 400 + 70 = 470; 470 - 210 = 260; 260 - 10 = 250; 250 - 100 = 150. 2024: 900 - 560 = 340; 340 + 50 = 390; 390 - 178 = 212; 212 + 12 = 224; 224 - 90 = 134. */
  const rows = (net = ['400', '340']) => [
    row('i1', 'Mark-up / return / interest earned', ['1,000', '900']),
    row('i2', 'Mark-up / return / interest expensed', ['600', '560']),
    row('i3', 'Net mark-up / interest income', net),
    row('i4', 'Fee and commission income', ['50', '40'], ['Non mark-up / interest income']),
    row('i5', 'Other income', ['20', '10']),
    row('i6', 'Total non mark-up / interest income', ['70', '50']),
    row('i7', 'Total income', ['470', '390']),
    row('i8', 'Operating expenses', ['200', '170'], ['Non mark-up / interest expenses']),
    row('i9', "Workers' welfare fund", ['10', '8']),
    row('i10', 'Total non mark-up / interest expenses', ['210', '178']),
    row('i11', 'Profit before credit loss allowance', ['260', '212']),
    row('i12', 'Credit loss allowance and write-offs - net', ['10', '(12)']),
    row('i13', 'Profit before taxation', ['250', '224']),
    row('i14', 'Taxation', ['100', '90']),
    row('i15', 'Profit after taxation', ['150', '134']),
  ];

  it('delivers the headline lines and nothing it cannot match', () => {
    const { values } = delivered(table('income_statement', rows()));
    expect(byKey(values)).toEqual({
      interest_income: [1000, 900],
      finance_cost: [600, 560],
      net_interest_income: [400, 340],
      other_income: [20, 10],
      operating_expenses: [210, 178],
      profit_before_tax: [250, 224],
      taxation: [100, 90],
      profit_after_tax: [150, 134],
    });
  });

  it('drops the three interest lines of a period whose net figure is not earned less expensed (I6)', () => {
    const { values, drops } = delivered(table('income_statement', rows(['410', '340'])));
    const kept = byKey(values);
    // Only 2025 is dropped; 2024 still reconciles.
    expect(kept.interest_income).toEqual([undefined, 900]);
    expect(kept.finance_cost).toEqual([undefined, 560]);
    expect(kept.net_interest_income).toEqual([undefined, 340]);
    expect(drops.map((drop) => drop.reason).join()).toMatch(/I6 2025-12-31\/12/u);
  });

  it('does not read "net of tax" lines of a comprehensive-income table as split taxation', () => {
    const oci = [
      row('t1', 'Profit after taxation for the year', ['150', '134']),
      row('t2', 'Movement in surplus on revaluation of investments - net of tax', ['30', '20'], ['Other comprehensive income']),
      row('t3', 'Remeasurement gain on defined benefit obligations - net of tax', ['12', '8']),
      row('t4', '', ['42', '28']),
    ];
    expect(matchRows('income', oci).matches.map((match) => match.items.join())).toEqual(['profit_after_tax']);
  });
});

describe('a bank profit with a discontinued operation', () => {
  /** 2025: 120 + 0 = 120. 2024: 100 + 15 = 115. Tax is 30 and 25 off a profit before tax of 150 and 125. */
  const rows = (total = ['120', '115']) => [
    row('d1', 'Profit before taxation from continuing operations', ['150', '125']),
    row('d2', 'Taxation', ['30', '25']),
    row('d3', 'Profit after taxation from continuing operations', ['120', '100']),
    row('d4', 'Profit from discontinued operations - net of tax', ['-', '15'], ['Discontinued operations']),
    row('d5', '', total),
  ];

  it('takes the uncaptioned total as the year\'s profit only where it is the sum of the two lines above', () => {
    const found = (total?: string[]) => matchRows('income', rows(total)).matches.filter((match) => match.row.id === 'd5').map((match) => match.items.join());
    expect(found()).toEqual(['profit_after_tax']);
    expect(found(['120', '118'])).toEqual([]);
  });

  it('takes the total under a plain profit line too, once it is the sum', () => {
    const plain = (total: string[]) => [row('p1', 'Profit after taxation', ['100', '90']), row('p2', 'Profit from discontinued operations - net of tax', ['15', '10']), row('p3', '', total)];
    const profit = (total: string[]) => matchRows('income', plain(total)).matches.map((match) => match.row.id);
    expect(profit(['115', '100'])).toEqual(['p3']);
    expect(profit(['115', '90'])).toEqual(['p1']);
  });

  it('delivers the total and does not call it the continuing operations\' profit when derived', () => {
    const { values } = delivered(table('income_statement', rows()));
    expect(byKey(values).profit_after_tax).toEqual([120, 115]);
    const periods = buildPeriods(values);
    expect(periods.map((period) => period.cashFlow.net_income_continuing_ops ?? null)).toEqual([null, null]);
  });
});

describe('a bank balance sheet', () => {
  /** Assets 1,000 = 600 + 100 + 300; liabilities 750 = 400 + 350; 1,000 - 750 = 250 = 100 + 60 + 90. 2024: 800 - 600 = 200 = 100 + 50 + 50. */
  const rows = [
    row('a1', 'Advances', ['600', '500'], ['ASSETS']),
    row('a2', 'Property and equipment', ['100', '90']),
    row('a3', 'Other assets', ['300', '210']),
    row('a4', '', ['1,000', '800']),
    row('l1', 'Borrowings', ['400', '350'], ['LIABILITIES']),
    row('l2', 'Deposits and other accounts', ['350', '250']),
    row('l3', '', ['750', '600']),
    row('n1', 'NET ASSETS', ['250', '200']),
    row('e1', 'Share capital', ['100', '100'], ['REPRESENTED BY']),
    row('e2', 'Reserves', ['60', '50']),
    row('e3', 'Unappropriated profit', ['90', '50']),
    row('e4', '', ['250', '200']),
  ];

  it('reads the three uncaptioned totals by the side they close', () => {
    const items = Object.fromEntries(matchRows('balance', rows).matches.map((match) => [match.row.id, match.items.join()]));
    expect(items).toMatchObject({ a4: 'total_assets', l3: 'total_liabilities', e4: 'total_equity' });
    // The NET ASSETS line is neither a total of equity nor of liabilities.
    expect(items.n1).toBeUndefined();
  });

  it('delivers assets, liabilities and equity, each confirmed by the arithmetic', () => {
    const { values } = delivered(table('balance_sheet', rows));
    const kept = byKey(values);
    expect(kept.total_assets).toEqual([1000, 800]);
    expect(kept.total_liabilities).toEqual([750, 600]);
    expect(kept.total_equity).toEqual([250, 200]);
    expect(kept.loans_and_advances).toEqual([600, 500]);
    expect(kept.net_ppe).toEqual([100, 90]);
  });

  it('delivers none of the three totals of a period where assets less liabilities is not net assets (B6)', () => {
    const wrong = rows.map((item) => (item.id === 'n1' ? row('n1', 'NET ASSETS', ['260', '200']) : item));
    const kept = byKey(delivered(table('balance_sheet', wrong)).values);
    expect(kept.total_assets).toEqual([undefined, 800]);
    expect(kept.total_liabilities).toEqual([undefined, 600]);
  });

  it('does not read the total under a consolidated equity block, which adds a subtotal to its own parts', () => {
    const group = [
      ...rows.slice(0, 8),
      row('e1', 'Share capital', ['100', '100'], ['REPRESENTED BY']),
      row('e2', 'Reserves', ['60', '50']),
      row('e3', 'Unappropriated profit', ['85', '48']),
      row('e4', 'Total equity attributable to the equity holders of the bank', ['245', '198']),
      row('e5', 'Non-controlling interest', ['5', '2']),
      row('e6', '', ['250', '200']),
    ];
    const items = Object.fromEntries(matchRows('balance', group).matches.map((match) => [match.row.id, match.items.join()]));
    expect(items.e4).toBe('shareholders_equity');
    expect(items.e6).toBeUndefined();
  });

  it('does not take "ASSETS" alone as the whole asset side in a balance sheet that is not a bank\'s', () => {
    const plain = [row('a1', 'Trade debts', ['600', '500'], ['ASSETS']), row('a2', 'Other receivables', ['400', '300']), row('a3', '', ['1,000', '800'])];
    expect(matchRows('balance', plain).matches.map((match) => match.items.join())).toEqual(['net_receivables', 'other_receivables']);
  });
});

describe('a page whose text layer prints every glyph twice', () => {
  const cell = (r: number, col: number, text: string, extra: Partial<TableCell> = {}): TableCell => ({ row: r, col, rowSpan: 1, colSpan: 1, text, columnHeader: false, rowHeader: false, rowSection: false, ...extra });
  const twice = (text: string) => `${text} ${text}`;
  const doubled = [
    cell(0, 1, twice('Note'), { columnHeader: true }),
    cell(0, 2, twice('2025'), { columnHeader: true }),
    cell(0, 3, twice('2024'), { columnHeader: true }),
    cell(1, 1, twice("-------- (Rupees in '000) --------"), { columnHeader: true, colSpan: 3 }),
    cell(2, 0, twice('Profit before taxation')),
    cell(2, 2, twice('1,300')),
    cell(2, 3, twice('1,250')),
    cell(3, 0, twice('Dividend income')),
    cell(3, 2, twice('(1,120)')),
    cell(3, 3, twice('(1,115)')),
    cell(4, 0, twice('Net cash flow generated from operating activities')),
    cell(4, 2, twice('1,280')),
    cell(4, 3, twice('1,235')),
  ];
  const build = (cells: TableCell[]) => {
    const page: PageTables = {
      pageNumber: 5,
      method: 'docling-pdf',
      width: 612,
      height: 792,
      texts: [{ label: 'section_header', text: 'Statement of Cash Flows For the year ended December 31, 2025', bbox: [40, 40, 400, 60] }],
      tables: [{ bbox: [40, 80, 580, 700], rows: 5, cols: 4, cells }],
    };
    return buildStatementTable({ statementType: 'cash_flow', basis: 'unconsolidated', pages: [5] }, [page], { periodEnded: '2025-12-31', yearEndMonthDay: '-12-31' });
  };

  it('reads each cell once', () => {
    const built = build(doubled);
    expect(built.rows.map((item) => [item.label, ...item.values])).toEqual([
      ['Profit before taxation', 1300, 1250],
      ['Dividend income', -1120, -1115],
      ['Net cash flow generated from operating activities', 1280, 1235],
    ]);
    expect(built.columns.map((column) => `${column.periodEnd}/${column.months}`)).toEqual(['2025-12-31/12', '2024-12-31/12']);
  });

  it('leaves a table alone whose captions are not repeated, whatever its figures look like', () => {
    const cells = [
      ...doubled.filter((item) => item.col !== 0),
      cell(2, 0, 'Profit before taxation'),
      cell(3, 0, 'Dividend income'),
      cell(4, 0, 'Net cash flow generated from operating activities'),
    ];
    const table = { bbox: [40, 80, 580, 700] as [number, number, number, number], rows: 5, cols: 4, cells };
    expect(undoubleCells(table)).toBe(table);
  });

  it('leaves a figure that only looks repeated in a table where the captions are not', () => {
    const cells = [cell(0, 0, 'Dividends'), cell(1, 0, 'Interest'), cell(2, 0, 'Rentals'), cell(3, 0, 'Other'), cell(0, 1, '(1,000) (1,000)'), cell(1, 1, '- -'), cell(2, 1, '5'), cell(3, 1, '7')];
    const table = { bbox: [0, 0, 100, 100] as [number, number, number, number], rows: 4, cols: 2, cells };
    expect(undoubleCells(table).cells.map((item) => item.text)).toEqual(cells.map((item) => item.text));
  });
});

describe('a unit header glued to the first figure of a column', () => {
  it('reads a full stop between groups of a long figure as the comma it was', () => {
    expect(parseFigure('12,345,678.901')).toBe(12_345_678_901);
    expect(parseFigure('(1.000.000,000)')).toBe(-1_000_000_000);
    // Shorter figures can be decimals: thousands with a fraction, or a rate.
    expect(parseFigure('1,234.567')).toBe(1_234.567);
    expect(parseFigure('12,345,678.90')).toBe(12_345_678.9);
  });

  it('reads the figure and ignores the header', () => {
    expect(parseFigure('51.33 -------------- (Rupees)')).toBe(51.33);
    expect(parseFigure('(4.10) --------------')).toBe(-4.1);
    expect(parseFigure('1.18 (Rupees)')).toBe(1.18);
    expect(parseFigure('7.42 (Rupees) ------')).toBe(7.42);
  });

  it('still reads a dash on its own as nil, and a header alone as nothing', () => {
    expect(parseFigure('-')).toBe(0);
    expect(parseFigure('-------------- (Rupees)')).toBeNull();
  });
});
