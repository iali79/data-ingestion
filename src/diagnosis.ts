import { STATEMENT_ITEMS, type Statement } from './financials/definitions.js';
import type { PeriodFigures } from './financials/derive.js';
import type { DocumentAnalysis, PageAnalysis } from './pipeline/analyse.js';
import type { PageDecision, SelectedStatement } from './pipeline/classify.js';
import type { StatementSummary } from './pipeline/filing.js';
import type { Drop } from './pipeline/validate.js';
import { TITLES, TITLE_PREFIX } from './statements/pages.js';

export const DIAGNOSIS_STATEMENTS = ['income', 'balance', 'cash_flow'] as const satisfies readonly Statement[];

const SECTIONS = {
  income: { type: 'income_statement', field: 'income' },
  balance: { type: 'balance_sheet', field: 'balance' },
  cash_flow: { type: 'cash_flow', field: 'cashFlow' },
} as const;

const COLUMN_REASONS = [
  ['two columns describe the same period', 'duplicate_period'],
  ['too far from the filing period', 'out_of_window'],
  ['column period not printed', 'no_year'],
  ['no period length', 'no_length'],
  ['not a date', 'invalid_date'],
] as const;

const IDENTITY_RULES = ['I1', 'I2', 'I3', 'I4', 'I5', 'B1', 'B2', 'B3', 'B4', 'B5', 'F4', 'F5', 'E1', 'X1', 'X2', 'X3', 'X4', 'X5'] as const;

type ColumnSlug = typeof COLUMN_REASONS[number][1];
type FailureCode =
  | 'no_pages:document_empty' | 'no_pages:not_found' | 'no_pages:title_without_table' | 'no_pages:scan_strip_rejected'
  | 'no_grid' | 'no_rows' | `no_columns:${ColumnSlug | 'other'}` | 'no_labels'
  | 'dropped:V6' | `dropped:identity:${typeof IDENTITY_RULES[number]}` | 'dropped:other';

export interface FilingDiagnosis {
  statements: Record<Statement, 'delivered' | FailureCode>;
  codes: FailureCode[];
}

type Summary = Pick<StatementSummary, 'statementType' | 'rows' | 'matched'> & {
  columns: ReadonlyArray<Pick<StatementSummary['columns'][number], 'kept' | 'reason'>>;
};

export interface DiagnosisInput {
  periods: ReadonlyArray<Partial<Pick<PeriodFigures, 'income' | 'balance' | 'cashFlow'>>>;
  analysis: (Pick<DocumentAnalysis, 'pageCount'> & { pages?: ReadonlyArray<Pick<PageAnalysis, 'kind'>> }) | null;
  classification: {
    pages: ReadonlyArray<Pick<PageDecision, 'reasons'>>;
    statements: ReadonlyArray<Pick<SelectedStatement, 'statementType' | 'pages'>>;
  } | null;
  statements: readonly Summary[];
  drops: readonly Drop[];
}

function list<T>(value: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(value) ? value : [];
}

/** A page headed by this many statement titles lists them (a contents page). */
const LISTING_TITLES = 3;

function noPages(input: DiagnosisInput, type: SelectedStatement['statementType']): FailureCode {
  const pages = list(input.analysis?.pages);
  if (input.analysis?.pageCount === 0 || (pages.length > 0 && pages.every((page) => page?.kind === 'blank'))) {
    return 'no_pages:document_empty';
  }

  const titlePattern = TITLES.find(([statementType]) => statementType === type)?.[1];
  // The candidate that came closest names the failure (P10's companion for the diagnosis): a page
  // with the most captions and figure lines, not the first title seen. A page headed by three or more
  // statement titles is a contents page listing them, never a candidate.
  let best: { score: number; code: FailureCode } | null = null;
  for (const page of list(input.classification?.pages)) {
    const reasons = list(page?.reasons).filter((reason): reason is string => typeof reason === 'string');
    if (reasons.filter((reason) => reason.startsWith('title "')).length >= LISTING_TITLES) continue;
    for (const reason of reasons) {
      const found = /^title "(.*?)", (\d+) anchor caption\(s\), (\d+) figure line\(s\)/u.exec(reason);
      if (!found || !titlePattern?.test(found[1]!.replace(TITLE_PREFIX, ''))) continue;
      const code: FailureCode | null = reason.endsWith(': title without a statement table')
        ? 'no_pages:title_without_table'
        : reason.endsWith(': title strip shows no figures, year header or statement caption')
          ? 'no_pages:scan_strip_rejected'
          : null;
      const score = Number(found[2]) * 1000 + Number(found[3]);
      if (code && (!best || score > best.score)) best = { score, code };
    }
  }
  return best?.code ?? 'no_pages:not_found';
}

function noColumns(tables: readonly Summary[]): FailureCode {
  for (const table of tables) {
    for (const column of list(table.columns)) {
      const known = COLUMN_REASONS.find(([reason]) => column?.reason === reason);
      if (known) return `no_columns:${known[1]}`;
    }
  }
  return 'no_columns:other';
}

function dropped(drops: readonly Drop[], keys: ReadonlySet<string>): FailureCode {
  let v6 = false;
  for (const drop of drops) {
    if (typeof drop?.item !== 'string' || typeof drop.reason !== 'string') continue;
    // A failed relation can list items from more than one statement, separated by slashes.
    if (!drop.item.split('/').some((item) => keys.has(item.trim()))) continue;
    const rule = /^([A-Z]\d+)(?=\s|:)/u.exec(drop.reason)?.[1];
    const identity = IDENTITY_RULES.find((id) => id === rule);
    if (identity) return `dropped:identity:${identity}`;
    if (drop.reason.startsWith('V6:')) v6 = true;
  }
  return v6 ? 'dropped:V6' : 'dropped:other';
}

function diagnoseStatement(input: DiagnosisInput, statement: Statement): FilingDiagnosis['statements'][Statement] {
  const { type, field } = SECTIONS[statement];
  const keys = new Set(STATEMENT_ITEMS[statement].map((item) => item.key));
  for (const period of list(input.periods)) {
    for (const key of keys) {
      if (period?.[field]?.[key]?.source === 'reported') return 'delivered';
    }
  }

  if (!list(input.classification?.statements).some((selected) => selected?.statementType === type && list(selected.pages).length > 0)) {
    return noPages(input, type);
  }
  const tables = list(input.statements).filter((summary) => summary?.statementType === type);
  if (!tables.length) return 'no_grid';

  // Keep the same candidates through each stage so a different table cannot mask a failure.
  const withRows = tables.filter((table) => typeof table.rows === 'number' && table.rows > 0);
  if (!withRows.length) return 'no_rows';
  const withColumns = withRows.filter((table) => list(table.columns).some((column) => column?.kept === true));
  if (!withColumns.length) return noColumns(withRows);
  if (!withColumns.some((table) => typeof table.matched === 'number' && table.matched > 0)) return 'no_labels';
  return dropped(list(input.drops), keys);
}

export function diagnoseFiling(input: DiagnosisInput | null | undefined): FilingDiagnosis {
  const filing = input ?? { periods: [], analysis: null, classification: null, statements: [], drops: [] };
  const statements = {
    income: diagnoseStatement(filing, 'income'),
    balance: diagnoseStatement(filing, 'balance'),
    cash_flow: diagnoseStatement(filing, 'cash_flow'),
  };
  const codes = [...new Set(Object.values(statements).filter((code) => code !== 'delivered'))];
  return { statements, codes };
}
