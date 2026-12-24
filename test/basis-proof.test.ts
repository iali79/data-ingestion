import { describe, expect, it } from 'vitest';
import type { Statement } from '../src/financials/definitions.js';
import type { ReportedValue } from '../src/financials/derive.js';
import type { DocumentAnalysis, PageAnalysis } from '../src/pipeline/analyse.js';
import { basisSignals, footerBases, judgeBasis, type BasisSignal } from '../src/pipeline/basis.js';
import { classifyPages } from '../src/pipeline/classify.js';
import { comprehensiveIncome, equityRollForward, type ProofTable } from '../src/pipeline/equity.js';
import { matchRows } from '../src/pipeline/labels.js';
import { parseFigure, type StatementRow, type StatementTable } from '../src/pipeline/normalize.js';
import { proveStatements } from '../src/pipeline/filing.js';
import { proveFiling, type PeriodContext } from '../src/pipeline/proof.js';
import { confirmTotals, valuesFromMatches } from '../src/pipeline/validate.js';

type Basis = 'consolidated' | 'unconsolidated' | 'unknown';
const TITLE = (basis: 'consolidated' | 'unconsolidated'): BasisSignal => ({ source: 'title', basis });
const FOOTER = (basis: 'consolidated' | 'unconsolidated'): BasisSignal => ({ source: 'footer', basis });
const BANNER = (basis: 'consolidated' | 'unconsolidated'): BasisSignal => ({ source: 'banner', basis });

function row(id: string, label: string, cells: string[], headings: string[] = []): StatementRow {
  return { id, page: 1, label, cells, values: cells.map(parseFigure), note: null, headings, ocr: false };
}

function table(statementType: StatementTable['statementType'], basis: Basis, rows: StatementRow[], signals: BasisSignal[]): StatementTable {
  const months = statementType === 'balance_sheet' ? 0 : 12;
  return {
    statementType,
    basis,
    pages: [1],
    method: 'docling-pdf',
    title: '',
    unitScale: 1000,
    unitPrinted: true,
    columns: [
      { index: 0, header: '2025', periodEnd: '2025-06-30', months, kept: true },
      { index: 1, header: '2024', periodEnd: '2024-06-30', months, kept: true },
    ],
    rows,
    problems: [],
    basisSignals: signals,
  };
}

const KIND = { income_statement: 'income', balance_sheet: 'balance', cash_flow: 'cash_flow' } as const satisfies Record<string, Statement>;
function valuesOf(tables: StatementTable[]): ReportedValue[] {
  return tables.flatMap((item, index) => {
    const kind = KIND[item.statementType];
    return valuesFromMatches(kind, item, matchRows(kind, item.rows).matches, confirmTotals(item), [], index);
  });
}

/** Hand-made figures in thousands. Assets 1,200 = equity 700 + payables 500; 2024: 1,000 = 550 + 450. */
const balanceRows = (cash = ['500', '400'], assets = ['1,200', '1,000']) => [
  row('a1', 'Cash and bank balances', cash, ['ASSETS', 'CURRENT ASSETS']),
  row('a2', 'Trade debts', ['700', '600']),
  row('a3', 'TOTAL ASSETS', assets),
  row('e1', 'Share capital', ['300', '300'], ['EQUITY AND LIABILITIES', 'SHARE CAPITAL AND RESERVES']),
  row('e2', 'Unappropriated profit', ['400', '250']),
  row('e3', '', ['700', '550']),
  row('l1', 'Trade and other payables', ['500', '450'], ['CURRENT LIABILITIES']),
  row('l2', 'Total equity and liabilities', ['1,200', '1,000']),
];
/** 400 + 100 = 500 (2025); 350 + 50 = 400 (2024). */
const cashRows = (end = ['500', '400']) => [
  row('c0', 'Profit before taxation', ['500', '400']),
  row('c1', 'Cash and cash equivalents at beginning of the year', ['400', '350']),
  row('c2', 'Net increase in cash and cash equivalents', ['100', '50']),
  row('c3', 'Cash and cash equivalents at end of the year', end),
];
/** 2,000 - 1,200 = 800; 500 - 150 = 350. */
const incomeRows = (profit = ['350', '280']) => [
  row('i1', 'Revenue - net', ['2,000', '1,800']),
  row('i2', 'Cost of sales', ['(1,200)', '(1,100)']),
  row('i3', 'Gross profit', ['800', '700']),
  row('i4', 'Profit before taxation', ['500', '400']),
  row('i5', 'Taxation', ['(150)', '(120)']),
  row('i6', 'Profit after taxation', profit),
];

const set = (basis: Basis, signals: BasisSignal[], overrides: { cash?: string[]; end?: string[]; assets?: string[]; profit?: string[] } = {}) => [
  table('balance_sheet', basis, balanceRows(overrides.cash, overrides.assets), signals),
  table('income_statement', basis, incomeRows(overrides.profit), signals),
  table('cash_flow', basis, cashRows(overrides.end), signals),
];

const prove = (tables: StatementTable[], proofs: ProofTable[] = [], period?: PeriodContext) => {
  const result = proveFiling(tables, valuesOf(tables), proofs, period);
  return { ...result, kept: new Set(result.values.map((value) => `${value.statement}|${value.basis}`)), reasons: result.unproven.map((item) => `${item.statement}|${item.basis}: ${item.reason}`) };
};

describe('basis signals (BA1)', () => {
  it('reads the closing sentence a statement page prints, and only that sentence', () => {
    expect(footerBases('The annexed notes 1 to 30 form an integral part of these unconsolidated condensed interim financial statements.')).toEqual(['unconsolidated']);
    expect(footerBases('form an integral part of these Consolidated Financial Statements')).toEqual(['consolidated']);
    expect(footerBases('These standalone financial statements and these group financial statements')).toEqual(['unconsolidated', 'consolidated']);
    expect(footerBases('the auditors reported on the consolidated financial statements of the company')).toEqual([]);
  });

  it('ranks a banner below the page: it is dropped when the title names a basis', () => {
    const text = 'x';
    expect(basisSignals({ title: 'consolidated', line: null, banner: 'unconsolidated', text })).toEqual([TITLE('consolidated')]);
    expect(basisSignals({ title: null, line: null, banner: 'unconsolidated', text })).toEqual([BANNER('unconsolidated')]);
    expect(basisSignals({ title: null, line: 'consolidated', banner: 'unknown', text: 'integral part of the unconsolidated financial statements' }).map((signal) => `${signal.source}:${signal.basis}`)).toEqual(['line:consolidated', 'footer:unconsolidated']);
  });

  it('proves a label only when the signals agree', () => {
    expect(judgeBasis('unconsolidated', [TITLE('unconsolidated'), FOOTER('unconsolidated')]).standing).toBe('proven');
    expect(judgeBasis('consolidated', [TITLE('consolidated'), FOOTER('unconsolidated')]).standing).toBe('conflict');
    expect(judgeBasis('unconsolidated', [BANNER('unconsolidated')]).standing).toBe('weak');
    expect(judgeBasis('unconsolidated', []).standing).toBe('weak');
    expect(judgeBasis('unknown', []).standing).toBe('unlabelled');
    expect(judgeBasis('unconsolidated', [FOOTER('consolidated')]).standing).toBe('conflict');
  });
});

describe('basis proof across a filing (BA1-BA3)', () => {
  it('publishes a complete set whose signals agree', () => {
    const result = prove(set('unconsolidated', [TITLE('unconsolidated'), FOOTER('unconsolidated')]));
    expect(result.unproven).toEqual([]);
    expect([...result.kept].sort()).toEqual(['balance|unconsolidated', 'cash_flow|unconsolidated', 'income|unconsolidated']);
  });

  it('withholds a statement whose title and closing sentence name different bases', () => {
    const tables = set('consolidated', [TITLE('consolidated'), FOOTER('unconsolidated')]);
    expect(prove(tables).reasons.join('\n')).toMatch(/balance\|consolidated: BA1: basis signals disagree/u);
    expect(prove(tables).values).toEqual([]);
  });

  it('withholds a non-controlling interest printed under an unconsolidated label', () => {
    const rows = balanceRows();
    rows.splice(5, 0, row('e2b', 'Non-controlling interest', ['50', '40']));
    const tables = [table('balance_sheet', 'unconsolidated', rows, [TITLE('unconsolidated')])];
    expect(prove(tables).reasons.join()).toMatch(/BA1: .*structure: consolidated/u);
  });

  it('does not publish statements that rest on one banner and only tie to each other (a stale banner)', () => {
    // The cash flow closes on this balance sheet's cash and its profit is the income statement's,
    // yet all three could as well be unconsolidated pages under the previous section's banner.
    const stale = prove(set('consolidated', [BANNER('consolidated')]));
    expect(stale.values).toEqual([]);
    expect(stale.reasons.join('\n')).toMatch(/balance\|consolidated: BA3: the basis rests only on a banner/u);
    expect(stale.reasons.join('\n')).toMatch(/cash_flow\|consolidated: BA3: the basis rests only on a banner/u);
    const lone = prove([table('balance_sheet', 'consolidated', balanceRows(), [BANNER('consolidated')])]);
    expect(lone.values).toEqual([]);
  });

  it('publishes a banner-only statement that ties to a partner proven by its own title', () => {
    const banner = [BANNER('consolidated')];
    const proven = [TITLE('consolidated'), FOOTER('consolidated')];
    const tables = [table('balance_sheet', 'consolidated', balanceRows(), banner), table('income_statement', 'consolidated', incomeRows(), banner), table('cash_flow', 'consolidated', cashRows(), proven)];
    const result = prove(tables);
    expect(result.unproven).toEqual([]);
    expect([...result.kept].sort()).toEqual(['balance|consolidated', 'cash_flow|consolidated', 'income|consolidated']);
  });

  it('credits through a chain: a banner-only statement tied to one that a proven statement vouched for', () => {
    // Income statement banner-only; its tie is to the cash flow, which is banner-only too and ties to the titled balance sheet.
    const banner = [BANNER('consolidated')];
    const proven = [TITLE('consolidated'), FOOTER('consolidated')];
    const tables = [table('balance_sheet', 'consolidated', balanceRows(), proven), table('income_statement', 'consolidated', incomeRows(), banner), table('cash_flow', 'consolidated', cashRows(), banner)];
    expect([...prove(tables).kept].sort()).toEqual(['balance|consolidated', 'cash_flow|consolidated', 'income|consolidated']);
  });

  it('does not publish a statement with no basis beside statements that have one', () => {
    const tables = [...set('unconsolidated', [TITLE('unconsolidated'), FOOTER('unconsolidated')]), table('income_statement', 'unknown', incomeRows(), [])];
    expect(prove(tables).reasons.join()).toMatch(/income\|unknown: BA2: no basis is printed/u);
  });

  it('publishes a single unlabelled set (a company with no group statements)', () => {
    expect(prove(set('unknown', [])).unproven).toEqual([]);
  });

  it('detects swapped labels: the consolidated cash flow closes on the unconsolidated cash', () => {
    const own = [TITLE('unconsolidated'), FOOTER('unconsolidated')];
    const group = [TITLE('consolidated'), FOOTER('consolidated')];
    // Consolidated: cash 900 / 800 on the balance sheet (debts 300 / 200, so assets stay 1,200 / 1,000),
    // profit 600 / 520, and a cash flow 300 + 200 = 500, 340 + 60 = 400: the unconsolidated closing cash.
    const balance = balanceRows(['900', '800']);
    balance[1] = row('a2', 'Trade debts', ['300', '200']);
    const income = [row('i1', 'Revenue - net', ['3,000', '2,500']), row('i2', 'Cost of sales', ['(1,800)', '(1,500)']), row('i3', 'Gross profit', ['1,200', '1,000']), row('i4', 'Profit before taxation', ['800', '700']), row('i5', 'Taxation', ['(200)', '(180)']), row('i6', 'Profit after taxation', ['600', '520'])];
    const cash = [row('c0', 'Profit before taxation', ['800', '700']), row('c1', 'Cash and cash equivalents at beginning of the year', ['300', '340']), row('c2', 'Net increase in cash and cash equivalents', ['200', '60']), row('c3', 'Cash and cash equivalents at end of the year', ['500', '400'])];
    const tables = [...set('unconsolidated', own), table('balance_sheet', 'consolidated', balance, group), table('income_statement', 'consolidated', income, group), table('cash_flow', 'consolidated', cash, group)];
    const result = prove(tables);
    expect(result.reasons.join('\n')).toMatch(/cash_flow\|consolidated: BA3: the consolidated cash flow's closing cash matches the unconsolidated balance sheet/u);
    expect(result.reasons.join('\n')).toMatch(/balance\|consolidated: BA3/u);
    expect([...result.kept].sort()).toEqual(['balance|unconsolidated', 'cash_flow|unconsolidated', 'income|consolidated', 'income|unconsolidated']);
  });

  it('withholds both when the two bases print identical figures', () => {
    const a = [TITLE('unconsolidated'), FOOTER('unconsolidated')];
    const b = [TITLE('consolidated'), FOOTER('consolidated')];
    const result = prove([...set('unconsolidated', a), ...set('consolidated', b)]);
    expect(result.values).toEqual([]);
    expect(result.reasons.join('\n')).toMatch(/BA2: the consolidated and unconsolidated income print the same/u);
  });

  it('requires two complete sets when both bases are printed, unless two signals prove the label', () => {
    const own = set('unconsolidated', [TITLE('unconsolidated'), FOOTER('unconsolidated')]);
    const groupBalance = (signals: BasisSignal[]) => table('balance_sheet', 'consolidated', balanceRows(['900', '800'], ['1,600', '1,400']).map((item) => (item.id === 'a2' ? row('a2', 'Trade debts', ['700', '600']) : item.id === 'l2' ? row('l2', 'Total equity and liabilities', ['1,600', '1,400']) : item.id === 'l1' ? row('l1', 'Trade and other payables', ['900', '850']) : item)), signals);
    const single = prove([...own, groupBalance([TITLE('consolidated')])]);
    expect(single.reasons.join()).toMatch(/balance\|consolidated: BA2: both bases are printed but the consolidated set lacks income, cash_flow/u);
    const doubly = prove([...own, groupBalance([TITLE('consolidated'), FOOTER('consolidated')])]);
    expect(doubly.kept.has('balance|consolidated')).toBe(true);
  });
});

describe('closing arithmetic (BA5)', () => {
  const signals = [TITLE('unconsolidated'), FOOTER('unconsolidated')];

  it('withholds a balance sheet whose assets do not equal equity and liabilities', () => {
    const tables = [table('balance_sheet', 'unconsolidated', balanceRows(['500', '400'], ['1,250', '1,000']), signals)];
    const result = prove(tables);
    expect(result.reasons.join()).toMatch(/balance\|unconsolidated: BA5 2025-06-30: total assets are not proven equal/u);
    // 2024 still closes (1,000 = 550 + 450) and is published on its own.
    expect([...new Set(result.values.map((value) => value.periodEnd))]).toEqual(['2024-06-30']);
  });

  it('withholds a balance sheet with no equity or liability total to tie assets to', () => {
    const rows = balanceRows().filter((item) => !['e1', 'e2', 'e3', 'l1', 'l2'].includes(item.id));
    expect(prove([table('balance_sheet', 'unconsolidated', rows, signals)]).reasons.join()).toMatch(/BA5/u);
  });

  it('withholds a cash flow whose closing cash neither adds up nor matches the balance sheet', () => {
    const rows = [row('c1', 'Cash and cash equivalents at beginning of the year', ['400', '350']), row('c3', 'Cash and cash equivalents at end of the year', ['777', '400'])];
    expect(prove([table('cash_flow', 'unconsolidated', rows, signals)]).reasons.join()).toMatch(/cash_flow\|unconsolidated: BA5/u);
  });
});

describe('the layouts banks print (BA5)', () => {
  const signals = [TITLE('unconsolidated'), FOOTER('unconsolidated')];
  /** Assets 1,000 - liabilities 750 = net assets 250 = capital 100 + reserves 60 + profit 90; 2024: 800 - 600 = 200 = 100 + 50 + 50. Totals carry no caption. */
  const bankRows = (netAssets = ['250', '200']) => [
    row('a1', 'Advances', ['600', '500'], ['ASSETS']),
    row('a2', 'Intangible assets', ['100', '90']),
    row('a3', 'Other assets', ['300', '210']),
    row('a4', '', ['1,000', '800']),
    row('l1', 'Borrowings', ['400', '350'], ['LIABILITIES']),
    row('l2', 'Deposits and other accounts', ['350', '250']),
    row('l3', '', ['750', '600']),
    row('n1', 'NET ASSETS', netAssets),
    row('e1', 'Share capital', ['100', '100'], ['REPRESENTED BY']),
    row('e2', 'Reserves', ['60', '50']),
    row('e3', 'Unappropriated profit', ['90', '50']),
    row('e4', '', ['250', '200']),
  ];

  it('publishes a net-assets balance sheet whose assets less liabilities equal net assets and equity', () => {
    const result = prove([table('balance_sheet', 'unconsolidated', bankRows(), signals)]);
    expect(result.unproven).toEqual([]);
    expect([...new Set(result.values.map((value) => value.periodEnd))].sort()).toEqual(['2024-06-30', '2025-06-30']);
  });

  it('withholds the period whose net assets disagree with assets less liabilities, and keeps the other', () => {
    const result = prove([table('balance_sheet', 'unconsolidated', bankRows(['260', '200']), signals)]);
    expect(result.reasons.join()).toMatch(/balance\|unconsolidated: BA5 2025-06-30: .*an identity was evaluated and failed/u);
    expect([...new Set(result.values.map((value) => value.periodEnd))]).toEqual(['2024-06-30']);
  });

  it('says so when no identity could be evaluated, apart from one that failed', () => {
    const noTotals = bankRows().filter((item) => !['a4', 'l3', 'n1', 'e4'].includes(item.id));
    expect(prove([table('balance_sheet', 'unconsolidated', noTotals, signals)]).reasons.join()).toMatch(/BA5 2025-06-30: .*no identity could be evaluated/u);
    expect(prove([table('balance_sheet', 'unconsolidated', balanceRows(['500', '400'], ['1,250', '1,000']), signals)]).reasons.join()).toMatch(/BA5 2025-06-30: .*evaluated and failed/u);
  });

  /** 300 - 150 - 50 = 100; 80 - 60 + 30 = 50; 400 + 100 = 500; 350 + 50 = 400. */
  const bankCash = (end = ['500', '400'], change = ['100', '50']) => [
    row('c0', 'Net cash flow generated from / (used in) operating activities', ['300', '80']),
    row('c1', 'Net cash flow (used in) / generated from investing activities', ['(150)', '(60)']),
    row('c2', 'Net cash flow used in financing activities', ['(50)', '30']),
    row('c3', 'Increase / (decrease) in cash and cash equivalents', change),
    row('c4', 'Cash and cash equivalents at beginning of the period', ['400', '350']),
    row('c5', 'Cash and cash equivalents at end of the period', end),
  ];

  it("proves a bank cash flow from its own opening, movement and closing cash, whose wording matches no balance sheet cash line", () => {
    expect(prove([table('cash_flow', 'unconsolidated', bankCash(), signals)]).unproven).toEqual([]);
    expect(prove([table('cash_flow', 'unconsolidated', bankCash(['500', '400'], ['90', '50']), signals)]).reasons.join()).toMatch(/cash_flow\|unconsolidated: BA5 2025-06-30: .*evaluated and failed/u);
  });
});

describe('the length of the period (BA7)', () => {
  const signals = [TITLE('unconsolidated'), FOOTER('unconsolidated')];
  const titled = (title: string, months = 12) => {
    const [balance, income, cash] = set('unconsolidated', signals);
    const retitle = (item: StatementTable): StatementTable => ({ ...item, title, columns: item.columns.map((column) => ({ ...column, months })) });
    return [balance!, retitle(income!), retitle(cash!)];
  };

  it('withholds income and cash flow labelled 12 months when their date is six months into a December year', () => {
    // June 30 is 6 months after a -12-31 year-end; "year ended" in the title does not make it 12.
    const result = prove(titled('Statement of Cash Flows for the year ended June 30, 2025'), [], { annual: false, yearEnd: '-12-31' });
    expect(result.reasons.join('\n')).toMatch(/income\|unconsolidated: BA7 2025-06-30: the columns are labelled 12 months, but 2025-06-30 is 6 months into the financial year/u);
    expect(result.reasons.join('\n')).toMatch(/cash_flow\|unconsolidated: BA7 2024-06-30/u);
    expect([...result.kept]).toEqual(['balance|unconsolidated']);
  });

  it('publishes the same statements when the year ends in June', () => {
    expect(prove(titled('Statement of Cash Flows for the year ended June 30, 2025'), [], { annual: false, yearEnd: '-06-30' }).unproven).toEqual([]);
  });

  it('withholds columns labelled 12 months under a heading that prints nine', () => {
    const result = prove(titled('Statement of Profit or Loss for the nine months ended June 30, 2025'), [], { annual: false, yearEnd: '-09-30' });
    expect(result.reasons.join('\n')).toMatch(/income\|unconsolidated: BA7 2025-06-30: the columns are labelled 12 months but the heading prints 9/u);
  });

  it('holds an annual filing to 12 months when no year-end is known', () => {
    expect(prove(titled('Statement of Profit or Loss', 9), [], { annual: true, yearEnd: null }).reasons.join('\n')).toMatch(/BA7 2025-06-30: .*is 12 months into the financial year of an annual filing/u);
    expect(prove(titled('Statement of Profit or Loss', 12), [], { annual: true, yearEnd: null }).unproven).toEqual([]);
  });

  it("production and replay take the year-end from the filing's own balance sheet", () => {
    // The balance sheet's columns end on June 30, so the year ends in June; the income statement's
    // 12-month column ends on September 30, three months into the next year.
    const [balance, income, cash] = titled('Statement of Profit or Loss');
    const shifted: StatementTable = { ...income!, columns: income!.columns.map((column) => ({ ...column, periodEnd: `${column.periodEnd!.slice(0, 4)}-09-30` })) };
    const tables = [balance!, shifted, cash!];
    const result = proveStatements(null, [], { periodEnded: '2025-09-30' }, null, { tables, values: valuesOf(tables) });
    expect(result.unproven.map((item) => `${item.statement}: ${item.reason}`)).toEqual([
      'income: BA7 2025-09-30: the columns are labelled 12 months, but 2025-09-30 is 3 months into the financial year',
      'income: BA7 2024-09-30: the columns are labelled 12 months, but 2024-09-30 is 3 months into the financial year',
    ]);
  });

  it('leaves a column that prints its own length to its header', () => {
    const [balance, income, cash] = titled('Statement of Profit or Loss for the year ended June 30, 2025');
    const quarter = (item: StatementTable): StatementTable => ({ ...item, columns: item.columns.map((column) => ({ ...column, header: `Quarter ended ${column.header}`, months: 3 })) });
    expect(prove([balance!, quarter(income!), quarter(cash!)], [], { annual: false, yearEnd: '-12-31' }).reasons.filter((reason) => /BA7/u.test(reason))).toEqual([]);
    // A month range is a printed length too: "APR-JUN" is three months, six into a December year.
    const range = (item: StatementTable): StatementTable => ({ ...item, columns: item.columns.map((column) => ({ ...column, header: `APR-JUN ${column.header}`, months: 3 })) });
    expect(prove([balance!, range(income!), range(cash!)], [], { annual: false, yearEnd: '-12-31' }).reasons.filter((reason) => /BA7/u.test(reason))).toEqual([]);
  });
});

describe('proof statements (BA4)', () => {
  const signals = [TITLE('unconsolidated'), FOOTER('unconsolidated')];
  /** Columns: share capital, unappropriated profit, total. 550 + 350 - 200 = 700. */
  const equity = (closing = '700', profit = '350') =>
    ({
      ...table('income_statement', 'unconsolidated', [
        row('q1', 'Balance as at July 01, 2024', ['300', '250', '550']),
        row('q2', 'Profit for the year', ['-', profit, profit]),
        row('q3', 'Other comprehensive income', ['-', '-', '-']),
        row('q4', 'Total comprehensive income for the year', ['-', profit, profit]),
        row('q5', 'Final dividend', ['-', '(200)', '(200)']),
        row('q6', 'Balance as at June 30, 2025', ['300', '400', closing]),
      ], signals),
      columns: [],
    }) satisfies StatementTable;

  it('proves the roll-forward, counting a printed total comprehensive income once', () => {
    expect(equityRollForward(equity())).toMatchObject({ holds: true, checked: 3, failed: 0, closings: [700 * 1000], profits: [350 * 1000] });
  });

  it('fails a roll-forward whose closing balance is off by one unit of rounding more than the tolerance', () => {
    expect(equityRollForward(equity('703'))).toMatchObject({ holds: false, failed: 1 });
  });

  it('skips a column holding an unreadable figure rather than guessing it', () => {
    const broken = equity();
    broken.rows[1] = { ...broken.rows[1]!, cells: ['-', '35x', '350'], values: [0, null, 350] };
    expect(equityRollForward(broken)).toMatchObject({ checked: 2, failed: 0 });
  });

  it('proves total comprehensive income = profit + other comprehensive income per column', () => {
    const oci = table('income_statement', 'unconsolidated', [
      row('o1', 'Profit for the year', ['350', '280']),
      row('o2', 'Surplus on revaluation', ['30', '20']),
      row('o3', 'Remeasurement of defined benefit plan', ['10', '5']),
      row('o4', 'Other comprehensive income for the year - net of tax', ['40', '25']),
      row('o5', 'Total comprehensive income for the year', ['390', '305']),
    ], signals);
    expect(comprehensiveIncome(oci).map((column) => [column.periodEnd, column.profit, column.total, column.holds])).toEqual([['2025-06-30', 350_000, 390_000, true], ['2024-06-30', 280_000, 305_000, true]]);
    oci.rows[4] = row('o5', 'Total comprehensive income for the year', ['395', '305']);
    expect(comprehensiveIncome(oci)[0]!.holds).toBe(false);
  });

  it('credits the statements an equity statement ties to, and withholds an income statement that disagrees with it', () => {
    const banner = [BANNER('unconsolidated')];
    const good: ProofTable = { type: 'equity_changes', basis: 'unconsolidated', signals, table: equity() };
    // Income statement and balance sheet alone would be banner-only: the equity statement is the tie.
    const alone = [table('balance_sheet', 'unconsolidated', balanceRows(), banner), table('income_statement', 'unconsolidated', incomeRows(), banner)];
    expect(prove(alone).values).toEqual([]);
    expect(prove(alone, [good]).unproven).toEqual([]);
    // The same equity statement resting on a banner itself vouches for nothing.
    const bannerOnly: ProofTable = { ...good, signals: banner };
    expect(prove(alone, [bannerOnly]).values).toEqual([]);
  });

  it('withholds the unconsolidated income statement when the equity statement carries the other basis profit', () => {
    const group = [TITLE('consolidated'), FOOTER('consolidated')];
    const own = [TITLE('unconsolidated'), FOOTER('unconsolidated')];
    // The consolidated income statement earns 600 (hand-made); the unconsolidated one 350.
    const consolidatedIncome = table('income_statement', 'consolidated', [row('i1', 'Revenue - net', ['3,000', '2,500']), row('i2', 'Cost of sales', ['(1,800)', '(1,500)']), row('i3', 'Gross profit', ['1,200', '1,000']), row('i4', 'Profit before taxation', ['800', '700']), row('i5', 'Taxation', ['(200)', '(180)']), row('i6', 'Profit after taxation', ['600', '520'])], group);
    const tables = [table('balance_sheet', 'unconsolidated', balanceRows(), own), table('income_statement', 'unconsolidated', incomeRows(), own), consolidatedIncome];
    // The statement is headed unconsolidated, but its profit is 600 and the equity closes at 700 (the unconsolidated balance sheet's).
    const mislabelled: ProofTable = { type: 'equity_changes', basis: 'unconsolidated', signals: own, table: { ...equity('700', '600'), rows: equity('700', '600').rows.map((item) => (item.id === 'q5' ? row('q5', 'Final dividend', ['-', '(450)', '(450)']) : item)) } };
    expect(equityRollForward(mislabelled.table).holds).toBe(true);
    expect(prove(tables, [mislabelled]).reasons.join()).toMatch(/income\|unconsolidated: BA3: the unconsolidated equity changes statement ties to the consolidated income statement/u);
  });

  it('ignores a proof statement that fails its own arithmetic, whatever it ties to', () => {
    const group = [TITLE('consolidated'), FOOTER('consolidated')];
    const own = [TITLE('unconsolidated'), FOOTER('unconsolidated')];
    const consolidatedIncome = table('income_statement', 'consolidated', [row('i1', 'Revenue - net', ['3,000', '2,500']), row('i2', 'Cost of sales', ['(1,800)', '(1,500)']), row('i3', 'Gross profit', ['1,200', '1,000']), row('i4', 'Profit before taxation', ['800', '700']), row('i5', 'Taxation', ['(200)', '(180)']), row('i6', 'Profit after taxation', ['600', '520'])], group);
    const tables = [table('balance_sheet', 'unconsolidated', balanceRows(), own), table('income_statement', 'unconsolidated', incomeRows(), own), consolidatedIncome];
    const brokenEquity: ProofTable = { type: 'equity_changes', basis: 'unconsolidated', signals: own, table: equity('999', '600') };
    expect(equityRollForward(brokenEquity.table).holds).toBe(false);
    expect(prove(tables, [brokenEquity]).unproven).toEqual([]);
    const oci = (total: string) => table('income_statement', 'unconsolidated', [row('o1', 'Profit for the year', ['600', '520']), row('o2', 'Surplus on revaluation', ['30', '20']), row('o3', 'Total comprehensive income for the year', [total, '540'])], own);
    expect(prove(tables, [{ type: 'comprehensive_income', basis: 'unconsolidated', signals: own, table: oci('700') }]).unproven).toEqual([]);
    expect(prove(tables, [{ type: 'comprehensive_income', basis: 'unconsolidated', signals: own, table: oci('630') }]).reasons.join()).toMatch(/income\|unconsolidated: BA3: .*comprehensive income statement ties to the consolidated income statement/u);
  });
});

describe('sub-entities and the filer (P11)', () => {
  const page = (pageNumber: number, text: string): PageAnalysis => ({ pageNumber, kind: 'native', text, overlay: '', textSource: 'pdftotext', chars: text.length, imageCoverage: 0, width: 612, height: 792 });
  const body = Array.from({ length: 8 }, (_, index) => `  Cash and bank balances ${index}      ${index + 1},000    ${index + 2},000\n  Total assets      ${index + 3},000    ${index + 4},000`).join('\n') + '\n  Total equity and liabilities      9,000    8,000\n  Gross profit    1,000    900\n  Profit before taxation    800    700\n  Cost of sales    500    400';
  const analyse = (pages: PageAnalysis[]): DocumentAnalysis => ({ pageCount: pages.length, ms: 0, pages });
  const statement = (entity: string, title: string) => `${entity}\n${title}\nAs at June 30, 2025\n${body}\nThe annexed notes form an integral part of these unconsolidated financial statements.`;

  it("does not take an operator's fund or an associate's statements for the company's", () => {
    const result = classifyPages(analyse([
      page(1, statement('EXAMPLE TAKAFUL LIMITED', "Statement of Financial Position - Operator's Fund")),
      page(2, statement('EXAMPLE TAKAFUL LIMITED', 'Statement of Financial Position - OPF')),
      page(3, statement('EXAMPLE TAKAFUL LIMITED', 'Statement of Financial Position')),
    ]));
    expect(result.statements.map((item) => item.pages[0])).toEqual([3]);
    expect(result.pages[0]!.reasons.join()).toMatch(/P11/u);
  });

  it('takes the filer as the name most statement pages carry, not the first', () => {
    const result = classifyPages(analyse([
      page(1, statement('SUBSIDIARY HOLDINGS LIMITED', 'Statement of Financial Position')),
      page(2, statement('EXAMPLE TEXTILE MILLS LIMITED', 'Statement of Financial Position')),
      page(3, statement('EXAMPLE TEXTILE MILLS LIMITED', 'Statement of Profit or Loss')),
      page(4, statement('EXAMPLE TEXTILE MILLS LIMITED', 'Statement of Changes in Equity')),
    ]));
    expect(result.statements.map((item) => `${item.statementType}:${item.pages[0]}`)).toEqual(['balance_sheet:2', 'income_statement:3']);
  });

  it('takes the basis from the closing sentence when the title and heading print none, and records the signals', () => {
    const result = classifyPages(analyse([page(1, statement('EXAMPLE TEXTILE MILLS LIMITED', 'Statement of Financial Position'))]));
    expect(result.statements[0]).toMatchObject({ basis: 'unconsolidated', signals: [{ source: 'footer', basis: 'unconsolidated' }] });
  });

  it('reads a group or company-only title as a basis word', () => {
    const titles = ['Group Statement of Financial Position', 'Company Only Statement of Financial Position'];
    const bases = titles.map((title) => classifyPages(analyse([page(1, statement('EXAMPLE TEXTILE MILLS LIMITED', title).replace(/ these unconsolidated/u, ' these'))])).statements[0]?.basis);
    expect(bases).toEqual(['consolidated', 'unconsolidated']);
  });

  it('selects the equity and comprehensive income pages as proof, never as published statements', () => {
    const result = classifyPages(analyse([
      page(1, statement('EXAMPLE TEXTILE MILLS LIMITED', 'Statement of Financial Position')),
      page(2, statement('EXAMPLE TEXTILE MILLS LIMITED', 'Statement of Changes in Equity')),
    ]));
    expect(result.proofs).toMatchObject([{ type: 'equity_changes', basis: 'unconsolidated', pages: [2] }]);
    expect(result.statements.map((item) => item.statementType)).toEqual(['balance_sheet']);
    expect(result.selectedPages).toEqual([1, 2]);
  });
});

describe('what the heading says is read above the first table row (review fixes 1 and 2)', () => {
  const page = (pageNumber: number, text: string): PageAnalysis => ({ pageNumber, kind: 'native', text, overlay: '', textSource: 'pdftotext', chars: text.length, imageCoverage: 0, width: 612, height: 792 });
  const analyse = (pages: PageAnalysis[]): DocumentAnalysis => ({ pageCount: pages.length, ms: 0, pages });
  const rows = (first: string) =>
    [first, ...Array.from({ length: 6 }, (_, index) => `  Trade debts ${index}      ${index + 1},000    ${index + 2},000`), '  Total assets      9,000    8,000', '  Total equity and liabilities      9,000    8,000', '  Gross profit    1,000    900', '  Profit before taxation    800    700'].join('\n');
  const closing = 'The annexed notes form an integral part of these unconsolidated financial statements.';

  it('keeps a balance sheet whose first row names an associated company', () => {
    const text = ['EXAMPLE TEXTILE MILLS LIMITED', 'Statement of Financial Position', 'As at June 30, 2025', '                      Note     2025      2024', 'ASSETS', rows('  Loan to an Associated Company      1,500    1,400'), closing].join('\n');
    const result = classifyPages(analyse([page(1, text)]));
    expect(result.statements.map((item) => item.statementType)).toEqual(['balance_sheet']);
  });

  it('keeps an income statement whose first rows name a joint venture', () => {
    const text = ['EXAMPLE TEXTILE MILLS LIMITED', 'Statement of Profit or Loss', 'For the year ended June 30, 2025', 'Revenue - net      2,000    1,800', rows('  Share of profit of associates and joint venture      1,070    1,060'), closing].join('\n');
    expect(classifyPages(analyse([page(1, text)])).statements.map((item) => item.statementType)).toEqual(['income_statement']);
  });

  it('still takes out a page whose own heading names the sub-entity above the first row', () => {
    const text = ['EXAMPLE TAKAFUL LIMITED', 'Statement of Financial Position', 'Window Takaful Operations', '                      Note     2025      2024', rows('  Cash and bank balances      500    400'), closing].join('\n');
    expect(classifyPages(analyse([page(1, text)])).statements).toEqual([]);
  });

  it('does not read a "Group" column header below the title as the statement\'s basis', () => {
    const text = ['EXAMPLE TEXTILE MILLS LIMITED', 'Statement of Profit or Loss', 'For the year ended June 30, 2025', '                         Group            Company', '                         2025   2024      2025  2024', rows('  Revenue - net      2,000    1,800'), closing].join('\n');
    const [statement] = classifyPages(analyse([page(1, text)])).statements;
    expect(statement).toMatchObject({ basis: 'unconsolidated', signals: [{ source: 'footer', basis: 'unconsolidated' }] });
  });

  it('does not read "Group" among the column headers of a segment table above the title', () => {
    const text = ['EXAMPLE BANK LIMITED', 'SEGMENT DETAILS WITH RESPECT TO BUSINESS ACTIVITIES', '                    Retail Banking        Treasury', '                       Group                Group', 'Profit and loss account', rows('  Net mark-up / return / interest      (122,610,118)    18,257,990'), 'Notes form an integral part of these financial statements.'].join('\n');
    const [statement] = classifyPages(analyse([page(1, text)])).statements;
    expect(statement).toMatchObject({ basis: 'unknown', signals: [] });
  });

  it('takes no basis from a navigation bar that names both', () => {
    const text = ['Performance        Unconsolidated      Consolidated      Additional', 'Statement of Profit or Loss', 'For the year ended June 30, 2025', rows('  Revenue - net      2,000    1,800'), 'Notes form an integral part of these financial statements.'].join('\n');
    expect(classifyPages(analyse([page(1, text)])).statements[0]).toMatchObject({ basis: 'unknown', signals: [] });
  });

  it('still reads a basis word on a heading line of its own above the title', () => {
    const text = ['EXAMPLE TEXTILE MILLS LIMITED', 'GROUP', 'Statement of Profit or Loss', 'For the year ended June 30, 2025', rows('  Revenue - net      2,000    1,800'), 'Notes form an integral part of these financial statements.'].join('\n');
    expect(classifyPages(analyse([page(1, text)])).statements[0]).toMatchObject({ basis: 'consolidated', signals: [{ source: 'line', basis: 'consolidated' }] });
  });
});

describe("a plain set of statements beside a consolidated one is the company's own (P12)", () => {
  const page = (pageNumber: number, text: string): PageAnalysis => ({ pageNumber, kind: 'native', text, overlay: '', textSource: 'pdftotext', chars: text.length, imageCoverage: 0, width: 612, height: 792 });
  const lines = (captions: string[]) => captions.map((caption, index) => `  ${caption.padEnd(44)} ${index + 1},100    ${index + 1},000`).join('\n');
  const bodies = {
    'Statement of Financial Position': lines(['Non-current assets', 'Stock-in-trade', 'Trade debts', 'Cash and bank balances', 'Total assets', 'Share capital', 'Current liabilities', 'Total equity and liabilities']),
    'Statement of Profit or Loss': lines(['Revenue', 'Cost of sales', 'Gross profit', 'Finance cost', 'Profit before taxation', 'Taxation', 'Profit for the period', 'Earnings per share']),
    'Statement of Cash Flows': lines(['Cash flows from operating activities', 'Cash generated from operations', 'Net cash generated from operating activities', 'Net cash used in investing activities', 'Net cash used in financing activities', 'Cash and cash equivalents at the end of the period']),
  };
  const bases = (titles: string[]) =>
    classifyPages({ pageCount: titles.length, ms: 0, pages: titles.map((title, index) => page(index + 1, `EXAMPLE REFINERY LIMITED\n${title}\n${bodies[title.replace(/^(?:Consolidated|Unconsolidated) /u, '') as keyof typeof bodies]}`)) })
      .statements.map((item) => `${item.statementType}:${item.basis}`);
  const types = Object.keys(bodies);

  it('labels the plain set when all three statements are printed both ways', () => {
    expect(bases([...types, ...types.map((type) => `Consolidated ${type}`)])).toEqual([
      'balance_sheet:unconsolidated', 'income_statement:unconsolidated', 'cash_flow:unconsolidated',
      'balance_sheet:consolidated', 'income_statement:consolidated', 'cash_flow:consolidated',
    ]);
  });

  it('leaves it unlabelled when a statement of either set is missing', () => {
    expect(bases([...types, ...types.slice(0, 2).map((type) => `Consolidated ${type}`)])).toEqual([
      'balance_sheet:unknown', 'income_statement:unknown', 'cash_flow:unknown', 'balance_sheet:consolidated', 'income_statement:consolidated',
    ]);
  });
});

describe('totals of a balance sheet that prints them without captions', () => {
  const items = (rows: StatementRow[]) => Object.fromEntries(matchRows('balance', rows).matches.flatMap((match) => match.items.map((item) => [item, match.row.id])));

  it('takes the last line that adds up the whole assets side as total assets', () => {
    expect(items([
      row('a1', 'Property, plant and equipment', ['600', '500'], ['ASSETS', 'NON - CURRENT ASSETS']),
      row('a2', '', ['600', '500']),
      row('a3', 'Trade debts', ['300', '250'], ['CURRENT ASSETS']),
      row('a4', '', ['300', '250']),
      row('a5', '', ['900', '750']),
      row('a6', 'Assets held for sale', ['100', '50']),
      row('a7', '', ['1,000', '800']),
      row('e1', 'Share capital', ['1,000', '800'], ['EQUITY AND LIABILITIES']),
    ])).toMatchObject({ total_non_current_assets: 'a2', total_current_assets: 'a4', total_assets: 'a7' });
  });

  it('leaves authorised capital out of equity when its caption wraps', () => {
    expect(items([
      row('e1', 'shares of Rs. 10 each', ['5,000', '5,000'], ['EQUITY AND LIABILITIES', 'SHARE CAPITAL AND RESERVES', 'Authorised share capital', '500,000 ordinary']),
      row('e2', 'Issued, subscribed and paid-up capital', ['1,000', '1,000']),
      row('e3', 'Unappropriated profit', ['700', '600']),
      row('e4', '', ['1,700', '1,600']),
      row('l1', 'Trade and other payables', ['300', '200'], ['CURRENT LIABILITIES']),
    ])).toMatchObject({ shareholders_equity: 'e4' });
  });
});

describe('group and company income statements that print the same figures (BA2)', () => {
  const on = (page: number, tables: StatementTable[]) => tables.map((item) => ({ ...item, pages: [page] }));
  const sets = (companyCash: string[], companyAssets: string[], groupPage: number) => [
    ...on(1, set('unconsolidated', [TITLE('unconsolidated')], { cash: companyCash, assets: companyAssets, end: companyCash })),
    ...on(groupPage, set('consolidated', [TITLE('consolidated')])),
  ];
  const reasons = (tables: StatementTable[]) => prove(tables).reasons.filter((reason) => /print the same/u.test(reason)).map((reason) => reason.split(':')[0]);

  it('publishes both when their balance sheets show two different sets', () => {
    const tables = sets(['500', '400'], ['1,200', '1,000'], 2);
    const debts = tables[0]!.rows.find((item) => item.label === 'Trade debts')!;
    const cash = tables[0]!.rows.find((item) => item.label === 'Cash and bank balances')!;
    debts.values = [710, 600];
    cash.values = [490, 400];
    tables[2]!.rows.forEach((item) => { if (item.values[0] === 500 && /end/u.test(item.label)) item.values = [490, 400]; });
    expect(reasons(tables)).not.toContain('income|consolidated');
  });

  it('withholds both when nothing in the filing tells the sets apart, or both were read from one page', () => {
    expect(reasons(sets(['500', '400'], ['1,200', '1,000'], 2))).toContain('income|consolidated');
    expect(reasons(sets(['500', '400'], ['1,200', '1,000'], 1))).toContain('income|unconsolidated');
  });
});

describe('grand totals printed without captions, claims first (B5)', () => {
  const sheet = (claims: string[]) => [
    table('balance_sheet', 'unknown', [
      row('e1', 'Share capital', ['700', '550'], ['EQUITY AND LIABILITIES', 'SHARE CAPITAL AND RESERVES']),
      row('e2', '', ['700', '550']),
      row('l1', 'Trade and other payables', ['400', '350'], ['CURRENT LIABILITIES']),
      row('l2', '', ['400', '350']),
      row('l3', 'Liabilities classified as held for sale', ['100', '100']),
      row('l4', '', claims),
      row('a1', 'Property, plant and equipment', ['700', '600'], ['ASSETS', 'NON-CURRENT ASSETS']),
      row('a2', 'Trade debts', ['500', '400'], ['CURRENT ASSETS']),
      row('a3', '', ['1,200', '1,000']),
    ], []),
  ];

  it('proves the sheet when the last claims line is total assets in every column', () => {
    expect(prove(sheet(['1,200', '1,000'])).kept).toEqual(new Set(['balance|unknown']));
  });

  it('allows the one unit of rounding filers leave between the two sides', () => {
    expect(prove(sheet(['1,200', '1,001'])).kept).toEqual(new Set(['balance|unknown']));
  });

  it('proves nothing when it differs in one column', () => {
    expect(prove(sheet(['1,200', '1,010'])).kept).toEqual(new Set());
  });
});

it("reads an insurer's net cash from all activities, a quarter's profit and a caption with a lost space", () => {
  const item = (kind: Statement, label: string) => matchRows(kind, [row('r', label, ['5', '4'])]).matches.flatMap((match) => match.items);
  expect(item('cash_flow', 'Net cash (used in) / generated from all activities')).toEqual(['net_change_in_cash']);
  expect(item('cash_flow', 'Net (decrease) / imncrease in cash and cash equivalents')).toEqual(['net_change_in_cash']);
  expect(item('income', 'Profit for the quarter')).toEqual(['profit_after_tax']);
  expect(item('income', 'Profit beforeTaxation')).toEqual(['profit_before_tax']);
  expect(item('income', 'General and administration expenses')).toEqual(['admin_expenses']);
});

describe('an item printed at two stages of the calculation (R5a)', () => {
  const taken = (captions: string[]) =>
    matchRows('income', captions.map((caption, index) => row(`r${index}`, caption, [`${900 - index}`, `${800 - index}`]))).matches.map((match) => `${match.row.id}:${match.items.join()}`);

  it('takes net sales under gross sales, and the profit after levies', () => {
    expect(taken(['SALES', 'Sales tax', 'NET SALES'])).toEqual(['r2:revenue']);
    expect(taken(['Turnover', 'Net turnover'])).toEqual(['r1:revenue']);
    expect(taken(['Profit before taxation', 'Levies', 'Profit before income tax'])).toEqual(['r1:levies', 'r2:profit_before_tax']);
  });

  it('leaves two rows at the same stage ambiguous', () => {
    expect(taken(['Net sales', 'Net revenue'])).toEqual(['r0:revenue', 'r1:revenue']);
    expect(taken(['Profit before taxation', 'Profit before taxation'])).toEqual(['r0:profit_before_tax', 'r1:profit_before_tax']);
    expect(taken(['Net sales', 'Sales'])).toEqual(['r0:revenue', 'r1:revenue']);
  });
});

describe('a caption the table reader lost (R11)', () => {
  const delivered = (kind: Statement, rows: StatementRow[]) => {
    const item = table(kind === 'balance' ? 'balance_sheet' : 'income_statement', 'unknown', rows, []);
    return [...new Set(valuesFromMatches(kind, item, matchRows(kind, item.rows).matches, confirmTotals(item), []).map((value) => value.key))].sort();
  };

  it('delivers no row of a sum in which a figure lost its caption', () => {
    const rows = (caption: string) => [
      row('a1', 'Trade debts', ['300', '200'], ['ASSETS', 'CURRENT ASSETS']),
      row('a2', caption, ['80', '70']),
      row('a3', 'Other receivables', ['500', '400']),
      row('a4', 'Total current assets', ['880', '670']),
    ];
    expect(delivered('balance', rows('Loans and advances'))).toEqual(['loans_and_advances', 'net_receivables', 'other_receivables', 'total_current_assets']);
    expect(delivered('balance', rows(''))).toEqual(['total_current_assets']);
  });

  it('trusts a running result printed without a caption', () => {
    const rows = [
      row('i1', 'Gross profit', ['900', '800']),
      row('i2', 'Administrative expenses', ['300', '250']),
      row('i3', '', ['600', '550']),
      row('i4', 'Other income', ['50', '40']),
      row('i5', 'Profit before taxation', ['650', '590']),
    ];
    expect(delivered('income', rows)).toEqual(['admin_expenses', 'gross_profit', 'other_income', 'profit_before_tax']);
  });
});

describe('a balance sheet that ends in net assets (B6, B7)', () => {
  const sheet = (net: string, subtotal = true) => [table('balance_sheet', 'unknown', [
    row('n1', 'Property, plant and equipment', ['700', '600'], ['NON-CURRENT ASSETS']), row('n2', 'Long term deposits', ['50', '50']), row('n3', '', ['750', '650']),
    row('c1', 'Trade debts', ['300', '200'], ['CURRENT ASSETS']), row('c2', 'Cash and bank balances', ['100', '100']), row('c3', '', ['400', '300']),
    row('l1', 'Trade and other payables', ['200', '150'], ['CURRENT LIABILITIES']), row('l2', 'Unclaimed dividend', ['50', '50']), row('l3', '', ['250', '200']),
    row('w', 'Net current assets', ['150', '100']),
    row('m1', 'Deferred taxation', ['60', '40'], ['NON-CURRENT LIABILITIES']), row('m2', 'Lease liabilities', ['40', '10']), ...(subtotal ? [row('m3', '', ['100', '50'])] : []),
    row('na', 'Net assets', [net, '700']),
    row('e1', 'Share capital', ['500', '500'], ['SHARE CAPITAL AND RESERVES']), row('e2', 'Reserves', ['300', '200']), row('e3', '', ['800', '700']),
  ], [])];

  it('is published when assets less liabilities are the net assets and the equity', () => {
    expect(prove(sheet('800')).kept).toEqual(new Set(['balance|unknown']));
  });

  it('is published when the non-current liabilities have no subtotal, each line taken by itself', () => {
    expect(prove(sheet('800', false)).kept).toEqual(new Set(['balance|unknown']));
  });

  it.each([true, false])('is not when the net assets are another figure (subtotal printed: %s)', (subtotal) => {
    expect(prove(sheet('880', subtotal)).unproven.map((item) => item.reason).join()).toContain('BA5');
  });
});

it('leaves an exchange line printed above the net change out of the bridge to closing cash (BOK)', () => {
  const flow = (rows: StatementRow[]) => prove([table('cash_flow', 'unknown', rows, [])]).kept;
  const [fx, net, open, close] = [row('f', 'Effects of exchange rate changes on cash and cash equivalents', ['(30)', '20']), row('c', '(Decrease) / increase in cash and cash equivalents', ['200', '100']), row('o', 'Cash and cash equivalents at beginning of the period', ['1,000', '900']), row('e', 'Cash and cash equivalents at end of the period', ['1,200', '1,000'])];
  expect(flow([fx!, net!, open!, close!])).toEqual(new Set(['cash_flow|unknown']));
  expect(flow([net!, fx!, open!, close!])).toEqual(new Set());
});

it('reads "CAPITAL & LIABILITIES" as the other side of the sheet', () => {
  const sheet = [
    row('e1', 'Share capital', ['400', '300'], ['CAPITAL & LIABILITIES:', 'SHARE CAPITAL AND RESERVES']), row('e2', 'Reserves', ['100', '100']), row('l1', 'Trade & other payables', ['200', '100'], ['CURRENT LIABILITIES:']), row('l2', '', ['700', '500']),
    row('a1', 'Property, plant & equipment', ['300', '250'], ['PROPERTIES & ASSETS:', 'FIXED CAPITAL EXPENDITURE:']), row('a2', 'Stores & spares', ['100', '50'], ['CURRENT ASSETS:']), row('a3', 'Trade debts', ['300', '200']), row('a4', '', ['700', '500']),
  ];
  expect(prove([table('balance_sheet', 'unknown', sheet, [])]).kept).toEqual(new Set(['balance|unknown']));
});
