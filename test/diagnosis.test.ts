import { describe, expect, it } from 'vitest';
import { diagnoseFiling, type DiagnosisInput } from '../src/diagnosis.js';
import { diagnosisReport } from '../src/diagnosis-report.js';

type Selected = NonNullable<DiagnosisInput['classification']>['statements'][number];
type Summary = DiagnosisInput['statements'][number];

const nativeFiling: DiagnosisInput = {
  periods: [],
  analysis: { pageCount: 1, pages: [{ kind: 'native' }] },
  classification: { pages: [{ reasons: ['no statement title in the heading'] }], statements: [] },
  statements: [],
  drops: [],
};

function selected(statementType: Selected['statementType'], ...statements: Summary[]): DiagnosisInput {
  return { ...nativeFiling, classification: { pages: [], statements: [{ statementType, pages: [1] }] }, statements };
}

const income: Summary = { statementType: 'income_statement', rows: 8, matched: 5, columns: [{ kept: true }] };
const balance: Summary = { statementType: 'balance_sheet', rows: 11, matched: 7, columns: [{ kept: true }] };
const cashFlow: Summary = { statementType: 'cash_flow', rows: 9, matched: 4, columns: [{ kept: true }] };

describe('filing diagnosis', () => {
  it('counts a reported zero in a comparative period as delivered and skips derived or runtime figures', () => {
    const result = diagnoseFiling({
      ...selected('income_statement', { ...income, columns: [] }),
      periods: [
        { income: { revenue: null }, balance: { total_assets: { source: 'derived', value: 1000 } } },
        { income: { revenue: { source: 'reported', value: 0 } }, cashFlow: { cash_at_end: { source: 'runtime', value: 0 } } },
      ],
    });
    expect(result).toEqual({
      statements: { income: 'delivered', balance: 'no_pages:not_found', cash_flow: 'no_pages:not_found' },
      codes: ['no_pages:not_found'],
    });
  });

  it('reads the cashFlow period field and accepts a reported balance-sheet note item', () => {
    const result = diagnoseFiling({
      ...nativeFiling,
      periods: [{ balance: { common_shares_outstanding: { source: 'reported', value: 80_000 } }, cashFlow: { cash_at_end: { source: 'reported', value: 40_000 } } }],
    });
    expect(result.statements).toEqual({ income: 'no_pages:not_found', balance: 'delivered', cash_flow: 'delivered' });
  });

  it.each([
    { pageCount: 0, pages: [] },
    { pageCount: 1, pages: [{ kind: 'blank' as const }] },
  ])('diagnoses an empty document (%j)', (analysis) => {
    expect(diagnoseFiling({ ...nativeFiling, analysis })).toEqual({
      statements: { income: 'no_pages:document_empty', balance: 'no_pages:document_empty', cash_flow: 'no_pages:document_empty' },
      codes: ['no_pages:document_empty'],
    });
  });

  it('diagnoses statements with no matching titles', () => {
    expect(diagnoseFiling(nativeFiling).codes).toEqual(['no_pages:not_found']);
  });

  it('attributes page rejection reasons to the recorded title on a page with multiple candidates', () => {
    const result = diagnoseFiling({
      ...nativeFiling,
      analysis: { pageCount: 2, pages: [{ kind: 'native' }, { kind: 'scanned' }] },
      classification: {
        pages: [
          { reasons: ['title "CONSOLIDATED CONDENSED STATEMENT OF PROFIT OR LOSS", 0 anchor caption(s), 1 figure line(s), native: title without a statement table'] },
          { reasons: [
            'title "Balance Sheet", 1 anchor caption(s), 1 figure line(s), scanned',
            'title "Unconsolidated Statement of Cash Flows", 0 anchor caption(s), 0 figure line(s), scanned: title strip shows no figures, year header or statement caption',
          ] },
        ],
        statements: [{ statementType: 'balance_sheet', pages: [2] }],
      },
      statements: [balance],
      periods: [{ balance: { total_assets: { source: 'reported', value: 10_000 } } }],
    });
    expect(result).toEqual({
      statements: { income: 'no_pages:title_without_table', balance: 'delivered', cash_flow: 'no_pages:scan_strip_rejected' },
      codes: ['no_pages:title_without_table', 'no_pages:scan_strip_rejected'],
    });
  });

  it('diagnoses a selected page with no grid of that statement type', () => {
    expect(diagnoseFiling(selected('income_statement', balance)).statements.income).toBe('no_grid');
  });

  it('diagnoses an empty grid before looking at its columns', () => {
    const result = diagnoseFiling(selected('income_statement', { ...income, rows: 0, matched: 0, columns: [] }));
    expect(result.statements.income).toBe('no_rows');
  });

  it.each([
    ['two columns describe the same period', 'no_columns:duplicate_period'],
    ['too far from the filing period', 'no_columns:out_of_window'],
    ['column period not printed', 'no_columns:no_year'],
    ['no period length', 'no_columns:no_length'],
    ['not a date', 'no_columns:invalid_date'],
    ['unrecognized column rejection', 'no_columns:other'],
    [undefined, 'no_columns:other'],
  ])('diagnoses removed columns with reason %s', (reason, expected) => {
    const result = diagnoseFiling(selected('income_statement', { ...income, matched: 0, columns: [{ kept: false, reason }] }));
    expect(result.statements.income).toBe(expected);
  });

  it('diagnoses missing labels on the grid with usable columns', () => {
    const result = diagnoseFiling(selected('income_statement',
      { ...income, columns: [{ kept: false, reason: 'no period length' }] },
      { ...income, matched: 0 },
    ));
    expect(result.statements.income).toBe('no_labels');
  });

  it('diagnoses unconfirmed figures under V6', () => {
    const result = diagnoseFiling({
      ...selected('income_statement', income),
      drops: [{ item: 'revenue', reason: 'V6: no check confirms it (2025-12-31/12)' }],
    });
    expect(result.statements.income).toBe('dropped:V6');
  });

  it('reads the identity rule at the start of the full constraint id', () => {
    const result = diagnoseFiling({
      ...selected('cash_flow', cashFlow),
      drops: [
        { item: 'cash_from_operations', reason: 'V6: no check confirms it (2025-12-31/12)' },
        { item: 'cash_at_start/net_change_in_cash/cash_at_end', reason: 'F5 2025-12-31/12 unknown: opening cash + net change (+ exchange differences) = closing cash does not hold' },
      ],
    });
    expect(result.statements.cash_flow).toBe('dropped:identity:F5');
  });

  it('attributes a cross-statement identity to both affected statements', () => {
    const result = diagnoseFiling({
      ...nativeFiling,
      classification: { pages: [], statements: [{ statementType: 'balance_sheet', pages: [1] }, { statementType: 'cash_flow', pages: [2] }] },
      statements: [balance, cashFlow],
      drops: [{ item: 'cash_at_end/cash_and_equivalents', reason: "X4 2025-12-31/12 unknown: cash flow's closing cash = balance sheet cash does not hold" }],
    });
    expect(result).toEqual({
      statements: { income: 'no_pages:not_found', balance: 'dropped:identity:X4', cash_flow: 'dropped:identity:X4' },
      codes: ['no_pages:not_found', 'dropped:identity:X4'],
    });
  });

  it.each([
    { item: 'revenue', reason: 'R5: printed on 2 rows with different figures ("Sales", "Revenue")' },
    { item: 'revenue', reason: 'negative for 2025-12-31' },
    { item: 'revenue', reason: 'I99: unknown rule' },
    { item: 'cash_at_end', reason: 'V6: no check confirms it (2025-12-31/12)' },
  ])('diagnoses other validation outcomes (%j)', (drop) => {
    expect(diagnoseFiling({ ...selected('income_statement', income), drops: [drop] }).statements.income).toBe('dropped:other');
  });

  it('never throws on missing and malformed stage data', () => {
    const malformed = {
      analysis: { pageCount: 'unknown', pages: [null, { kind: false }] },
      classification: { pages: [null, { reasons: [false, {}] }], statements: [null, { statementType: 'income_statement', pages: [1] }] },
      periods: [null, { income: { revenue: 17 } }],
      statements: [null, { statementType: 'income_statement', rows: 8, columns: [null, { kept: false, reason: {} }] }],
      drops: { item: 'revenue', reason: {} },
    } as unknown as DiagnosisInput;
    expect(diagnoseFiling(malformed).statements.income).toBe('no_columns:other');
    expect(diagnoseFiling(null).codes).toEqual(['no_pages:not_found']);
  });
});

it('reports counts by statement and lists the codes for each filing', () => {
  const { counts, markdown } = diagnosisReport([
    { id: 'ABC-1', diagnosis: { statements: { income: 'delivered', balance: 'no_grid', cash_flow: 'no_grid' }, codes: ['no_grid'] } },
    { id: 'ABC-2', diagnosis: { statements: { income: 'no_labels', balance: 'delivered', cash_flow: 'no_grid' }, codes: ['no_labels', 'no_grid'] } },
    { id: 'ABC-3', diagnosis: null },
  ]);
  expect(counts).toEqual([
    { code: 'delivered', income: 1, balance: 1, cash_flow: 0 },
    { code: 'no_grid', income: 0, balance: 1, cash_flow: 2 },
    { code: 'no_labels', income: 1, balance: 0, cash_flow: 0 },
  ]);
  expect(markdown).toContain('| ABC-2 | no_labels | delivered | no_grid | no_labels, no_grid |');
  expect(markdown).toContain('| ABC-3 | — | — | — | Diagnosis unavailable |');
});
