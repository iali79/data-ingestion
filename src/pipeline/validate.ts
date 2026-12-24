import type { Statement } from '../financials/definitions.js';
import type { ReportedValue } from '../financials/derive.js';
import { EXPENSES, NON_NEGATIVE, PER_SHARE } from '../financials/conventions.js';
import { buildConstraints } from './constraints.js';
import { cellKey, cellValue, holds, residual, type Constraint, type Term, type Reading } from './constraint-types.js';
import { isAuthorisedCapital, normalizeLabel, type Match } from './labels.js';
import type { StatementRow, StatementTable } from './normalize.js';

/**
 * Stage 6 -- financial validation. Three independent kinds of check, all expressed as relations
 * over printed cells in constraints.ts:
 *
 * 1. Table arithmetic (rule A1). A statement is built from running totals: gross profit is sales
 *    less cost of sales, an uncaptioned line totals the rows above it, "Net cash from operating
 *    activities" sums its section. For every total row and every column, the rows directly above it
 *    are added up; when they equal the printed total exactly (to rounding), the total and each row
 *    in the sum are confirmed, and the same run is checked in the other columns.
 * 2. Accounting identities per period (I1-I6, B1-B5, F4-F5, E1). Values in a failed identity are
 *    dropped: null beats wrong.
 * 3. Ties between statements (X1, X3-X5).
 *
 * The repair stage (filing.ts verifyStatements, repair.ts) has run before this and corrected what
 * the arithmetic could prove. Then rule V6: a figure no relation confirms is never delivered,
 * whether read from a text layer or by OCR.
 */
export interface Drop {
  item: string;
  reason: string;
}

/** Labels of rows that close a running total. Uncaptioned rows are totals too. */
export const TOTAL_LABEL =
  /^(?:total\b|gross\b|operating \(?(?:profit|loss)|\(?(?:profit|loss)\)?(?: \/ \(?(?:profit|loss)\)?)? from operations$|.*\b(?:profit|loss)\)?(?: \/ \(?(?:profit|loss)\)?)? (?:before|after|for the)\b|(?:share ?holders|members)'? (?:equity|funds)$|equity attributable to (?:the )?(?:owners|equity holders|shareholders)\b|net assets$|net cash\b|net \(?(?:increase|decrease)|cash (?:generated|used|\(used in\)|from)\b.*operations$|cash and cash equivalents at (?:the )?end)/u;
/** How far above a total its components may start. */
const MAX_RUN = 40;

/** Row id -> columns (value indexes) confirmed by table arithmetic, with the total that confirmed them. */
export type Confirmed = Map<string, Map<number, string>>;

/**
 * The runs of rows that totals close in one column, as indexes into table.rows: a live stack of
 * rows, a total row consuming the shortest run of live rows that adds up to it, the total then live
 * in their place. So a subtotal and the rows it closes are never both in a larger run.
 *
 * A total equal to the one row above it closes a section of one line ("Dividend paid" and the
 * financing total): that proves nothing and is not a run, but the total takes the row's
 * place and the search ends: a longer run would need the section above to cancel out, which is what
 * a subtotal read with the wrong sign does. Authorised capital is in no run: with it, a sum can hide
 * a figure that lost a digit.
 */
export function totalRuns(table: StatementTable, column: number): Array<{ total: number; parts: number[] }> {
  const runs: Array<{ total: number; parts: number[] }> = [];
  const live: number[] = [];
  for (const [index, row] of table.rows.entries()) {
    const value = row.values[column];
    if (value === null || value === undefined || isAuthorisedCapital(row)) continue;
    const label = normalizeLabel(row.label);
    if (!label || TOTAL_LABEL.test(label)) {
      let sum = 0;
      for (let k = 1; k <= Math.min(MAX_RUN, live.length); k++) {
        sum += table.rows[live[live.length - k]!]!.values[column]!;
        if (k === 1 && value !== 0 && sum === value) {
          live.pop();
          break;
        }
        if (k >= 2 && Math.abs(sum - value) <= 0.5 * k + 0.5) {
          runs.push({ total: index, parts: live.splice(live.length - k, k) });
          break;
        }
      }
    }
    live.push(index);
  }
  return runs;
}

export function confirmTotals(table: StatementTable): Confirmed {
  const confirmed: Confirmed = new Map();
  for (const { index: column } of table.columns) {
    for (const run of totalRuns(table, column)) {
      const by = `A1 sum to ${table.rows[run.total]!.id}`;
      for (const index of [...run.parts, run.total]) {
        const row = table.rows[index]!;
        const columns = confirmed.get(row.id) ?? new Map<number, string>();
        if (!columns.has(column)) columns.set(column, by);
        confirmed.set(row.id, columns);
      }
    }
  }
  return confirmed;
}

/**
 * Rule R11: rows whose captions a sum cannot vouch for. A table reader that loses one caption moves
 * the captions below it up a row, and the column still adds up whichever caption stands beside which
 * figure. The sign is a figure with no caption among the rows of a sum that is not a subtotal itself
 * (see `carriedDown`).
 */
export function slippedCaptions(table: StatementTable): Set<string> {
  const runs = table.columns.flatMap(({ index }) => totalRuns(table, index));
  const totals = new Set(runs.map((run) => run.total));
  const slipped = runs.filter((run) => run.parts.some((part) => !table.rows[part]!.label.trim() && !totals.has(part) && !carriedDown(table, part)));
  return new Set(slipped.flatMap((run) => run.parts).filter((part) => !totals.has(part)).map((part) => table.rows[part]!.id));
}

/**
 * An uncaptioned figure the rows above it explain: the total of a one-line section, or a running
 * result ("Gross profit" less the total of the expenses), which no run of additions closes.
 */
function carriedDown(table: StatementTable, index: number): boolean {
  const above = table.rows.slice(0, index).filter((row) => row.values.some((value) => value !== null));
  const last = above.at(-1);
  if (!last) return false;
  return table.columns.every(({ index: column }) => {
    const value = table.rows[index]!.values[column];
    const step = last.values[column];
    if (value === null || value === undefined || step === null || step === undefined) return true;
    return value === step || above.some((row) => {
      const from = row.values[column];
      return row !== last && from !== null && from !== undefined && Math.min(Math.abs(from - step - value), Math.abs(from + step - value)) <= 1;
    });
  });
}

/**
 * Matched rows to reported values: one per item and kept column, scaled to rupees, expenses as
 * positive amounts (U1-U3), with the checks that confirmed the printed figure. Rows that break the
 * one-row-one-item and one-item-one-figure rules (R2, R5) are dropped here.
 */
export function valuesFromMatches(kind: Statement, table: StatementTable, matches: Match[], confirmed: Confirmed, drops: Drop[], tableIndex = 0): ReportedValue[] {
  const byItem = new Map<string, Match[]>();
  for (const match of matches) for (const item of match.items) byItem.set(item, [...(byItem.get(item) ?? []), match]);
  const values: ReportedValue[] = [];
  const slipped = slippedCaptions(table);
  for (const [item, found] of byItem) {
    const rows = [...new Map(found.map((match) => [match.row.id, match.row])).values()];
    if (rows.length > 1 && new Set(rows.map((row) => row.values.join('|'))).size > 1) {
      drops.push({ item, reason: `R5: printed on ${rows.length} rows with different figures (${rows.map((row) => `"${row.label || '(no caption)'}"`).join(', ')})` });
      continue;
    }
    const row = rows[0]!;
    if (slipped.has(row.id)) {
      drops.push({ item, reason: 'R11: a figure beside it has no caption, so which caption belongs to which figure is not known' });
      continue;
    }
    if (row.cells.some((cell) => (cell.match(FIGURE) ?? []).length > 1)) {
      drops.push({ item, reason: 'R9: a cell of the row holds two figures, so which column each belongs to is not known' });
      continue;
    }
    for (const column of table.columns) {
      if (!column.kept || !column.periodEnd || column.months === null) continue;
      const raw = row.values[column.index];
      if (raw === null || raw === undefined) continue;
      let value = PER_SHARE.has(item) ? raw : raw * table.unitScale;
      if (kind === 'income' && EXPENSES.has(item)) value = Math.abs(value);
      if (value < 0 && NON_NEGATIVE.has(item)) {
        drops.push({ item, reason: `negative for ${column.periodEnd}` });
        continue;
      }
      const by = confirmed.get(row.id)?.get(column.index);
      values.push({
        statement: kind,
        key: item,
        periodEnd: column.periodEnd,
        months: column.months,
        basis: table.basis,
        value,
        page: row.page,
        text: evidence(row, found.find((match) => match.row.id === row.id)?.rule),
        cell: { table: tableIndex, row: row.id, column: column.index },
        ...(row.repaired?.[column.index] ? { repaired: row.repaired[column.index]! } : {}),
        ...(by ? { checks: [by] } : {}),
      });
    }
  }
  return values;
}

const FIGURE = /(?<![\d,.])\d{1,3}(?:,\d{3})+(?![\d,])/gu;

/** The printed row as evidence: its label and figures, as on the page. */
function evidence(row: StatementRow, rule?: string): string {
  // "discontinued" in the evidence tells derive.ts this profit is not the continuing operations' alone.
  const uncaptioned = rule?.includes('discontinued') ? '(total of continuing and discontinued profit)' : '(total)';
  return [row.label || uncaptioned, row.note ?? '', ...row.cells].filter((part) => part !== '').join(' | ').slice(0, 300);
}

/**
 * Applies every relation the filing must satisfy (constraints.ts: table sums, accounting
 * identities, ties between statements), then rules E1 and V6. Returns the values that survive;
 * every removal is recorded in `drops`.
 *
 * - A relation that holds confirms each figure in it: the figure's `checks` name it. An advisory
 *   relation (one that is not always an equality, such as X1 with levies between the two figures)
 *   still confirms when it holds exactly; when it fails it drops nothing.
 * - A failed identity or tie drops every figure in it: one of them is wrong and the arithmetic
 *   alone cannot say which (null beats wrong). The repair stage (repair.ts) has already corrected
 *   whatever the arithmetic could prove, so what fails here is what stayed unproven. The one
 *   exception is a net change in cash that F4 confirms, which a failed F5 leaves standing. A failed
 *   table sum (A1) drops nothing directly: a total confirmed elsewhere stands, and the figures
 *   nothing confirms fall to V6.
 * - Taxation and levies may be credits. U3 delivered them as positive expenses; where the
 *   identity holds only with the credit sign, that sign is the figure (U3 note in RULEBOOK.md).
 * - V6: a figure is delivered only when at least one relation confirms it, whether it was read
 *   from a text layer or by OCR. A figure no arithmetic touches is not verified.
 *
 * `readings` are the second readings of cells, by cell key (reread.ts).
 */
export function applyChecks(values: ReportedValue[], tables: StatementTable[], drops: Drop[], readings: ReadonlyMap<string, Reading[]> = new Map(), listedShares: number | null = null): ReportedValue[] {
  const removed = new Set<ReportedValue>();
  const confirm = (value: ReportedValue, id: string) => {
    value.checks = [...new Set([...(value.checks ?? []), id.slice(0, 80)])];
  };
  const byCell = new Map<string, ReportedValue>();
  for (const value of values) if (value.cell) byCell.set(cellKey(value.cell), value);

  // Values some relation holds for to the last digit, not only within the allowance for rounding (V7).
  const exact = new Set<ReportedValue>();
  for (const constraint of buildConstraints(tables, values)) {
    const outcome = holds(tables, constraint);
    if (outcome === null) continue;
    const inputs = constraint.terms.map((term) => byCell.get(cellKey(term.cell))).filter((value): value is ReportedValue => value !== undefined);
    if (outcome) {
      const id = constraint.rule === 'A1' ? constraint.id : constraint.rule;
      inputs.forEach((value) => confirm(value, id));
      if (Math.abs(residual(tables, constraint)!) < 0.5) inputs.forEach((value) => exact.add(value));
      for (const term of constraint.terms) {
        const value = byCell.get(cellKey(term.cell));
        // A charge enters these identities as -|x|; a term that holds as +|x| is a credit.
        if (value && constraint.rule === 'A1' && CREDITABLE.has(value.key) && runsBetweenProfits(tables, constraint, term)) value.value = 0 - (cellValue(tables, term.cell) ?? 0) * term.scale;
        if (value && term.magnitude && term.sign === 1 && CREDITABLE.has(value.key) && /^I[24]$/u.test(constraint.rule)) value.value = -Math.abs(value.value);
      }
    } else if (!constraint.advisory && constraint.rule !== 'A1') {
      // The three activities already account for the net change (F4), so what fails to lead from
      // opening to closing cash is another line.
      const doubtful = constraint.rule === 'F5' ? inputs.filter((value) => !value.checks?.includes('F4')) : inputs;
      doubtful.forEach((value) => removed.add(value));
      drops.push({ item: [...new Set(doubtful.map((value) => value.key))].join('/') || constraint.rule, reason: `${constraint.id}: ${constraint.text} does not hold` });
    }
  }

  confirmEps(values, removed, listedShares);

  // V7: a scan's last digit can be misread by less than the allowance for rounding, and every sum
  // still closes within it. Read by OCR, a figure needs one relation that closes exactly, or a second
  // engine that reads the same digits.
  for (const value of values) {
    if (removed.has(value) || !value.checks?.length || exact.has(value) || PER_SHARE.has(value.key) || !value.cell) continue;
    if (!tables[value.cell.table]?.rows.find((row) => row.id === value.cell!.row)?.ocr) continue;
    const second = readings.get(cellKey(value.cell)) ?? [];
    if (second.length > 0 && second.every((reading) => reading.value === cellValue(tables, value.cell!))) {
      confirm(value, 'V7 second reading agrees');
      continue;
    }
    removed.add(value);
    drops.push({ item: value.key, reason: `V7: read from a scan, and its sums close only within rounding (${value.periodEnd}${value.months ? `/${value.months}` : ''})` });
  }

  // V6: nothing unconfirmed is delivered.
  for (const value of values) {
    if (removed.has(value) || value.checks?.length) continue;
    removed.add(value);
    drops.push({ item: value.key, reason: `V6: no check confirms it (${value.periodEnd}${value.months ? `/${value.months}` : ''})` });
  }
  return values.filter((value) => !removed.has(value));
}

const PROFIT_LINE = /\b(?:profit|loss|income)\b.*\b(?:before|after|for the)\b/iu;

/**
 * A printed sum from one profit line to a later one, this charge among its parts: "(Loss) before
 * levies (5,986) + Levies 900 = Loss after levies (5,086)". It adds the figure with the sign it is
 * printed with, so a figure that raised the profit is a credit. This settles the sign where I2 and
 * I4 cannot be evaluated because the profit line's caption is unusual. A sum of tax lines alone has
 * no profit line in it and says nothing about the sign.
 */
function runsBetweenProfits(tables: StatementTable[], constraint: Constraint, charge: Term): boolean {
  const label = (term: Term) => normalizeLabel(tables[term.cell.table]?.rows.find((row) => row.id === term.cell.row)?.label ?? '');
  const total = constraint.terms.at(-1)!;
  return charge !== total && PROFIT_LINE.test(label(total)) && constraint.terms.some((term) => term !== total && term !== charge && PROFIT_LINE.test(label(term)));
}

/** Items U3 delivers as positive expenses that can be credits. */
const CREDITABLE = new Set(['taxation', 'levies']);

interface EpsReading {
  eps: ReportedValue;
  /** The share counts this EPS and its profit allow, given the rounding of the EPS. */
  low: number;
  high: number;
}

/**
 * E1: earnings per share are profit attributable to owners over the weighted number of shares, so
 * every column of the same statement implies the same share count (comparatives are restated for
 * bonus and right issues). Each EPS printed to two decimals gives an interval of share counts;
 * when two or more columns' intervals overlap, the EPS figures and the profits agree with each
 * other, and the EPS figures are confirmed. EPS below 0.10 in size is too coarse to prove
 * anything (its rounding alone is 5%) and is not used there.
 */
function confirmEps(values: ReportedValue[], removed: Set<ReportedValue>, listedShares: number | null): void {
  const live = values.filter((value) => !removed.has(value) && value.statement === 'income');
  // The company's own statements and the group's both print the capital of the one listed company.
  const paidUp = values.filter((value) => value.key === 'share_capital' && value.checks?.length && !removed.has(value)).map((value) => value.value / USUAL_PAR);
  // The owners' profit is what EPS should divide, but some groups divide the whole profit (FFC, 2025).
  for (const profitItem of ['net_income_to_owners', 'profit_after_tax']) for (const key of ['eps_basic', 'eps_diluted']) {
    const readings: EpsReading[] = [];
    for (const eps of live.filter((value) => value.key === key)) {
      const profit = live.find((value) => value.key === profitItem && value.periodEnd === eps.periodEnd && value.months === eps.months && value.basis === eps.basis && value.checks?.length);
      if (!profit || profit.value === 0 || Math.sign(profit.value) !== Math.sign(eps.value)) continue;
      const size = Math.abs(eps.value);
      // E4: a share count known from outside the filing leaves one possible EPS, so the figure is
      // checked to its last digit however small it is.
      if (listedShares && Math.round(profit.value / listedShares * 100) === Math.round(eps.value * 100)) eps.checks = [...new Set([...(eps.checks ?? []), 'E4 profit over listed shares'])];
      const high = Math.abs(profit.value) / (size - 0.005);
      // A filing can print the profit again on the per-share line, which would "agree" at one share.
      if (size < 0.1 || high < A_REAL_SHARE_COUNT) continue;
      readings.push({ eps, low: Math.abs(profit.value) / (size + 0.005), high });
    }
    for (const statement of new Set(readings.map(({ eps }) => `${eps.basis}|${eps.cell?.table ?? ''}`))) {
      const group = readings.filter(({ eps }) => `${eps.basis}|${eps.cell?.table ?? ''}` === statement);
      if (group.length < 2 || Math.max(...group.map(({ low }) => low)) > Math.min(...group.map(({ high }) => high))) continue;
      for (const { eps } of group) eps.checks = [...new Set([...(eps.checks ?? []), 'E1 same share count in every column'])];
    }
    // E2 and E3: columns that do not all agree (a right issue, a loss-making comparative) say nothing
    // together, but one of them can still match the paid-up capital, or a column elsewhere.
    const precise = readings.filter(({ eps }) => Math.abs(eps.value) >= PRECISE_EPS);
    for (const { eps, low, high } of precise) {
      if (eps.checks?.length) continue;
      if (paidUp.some((count) => count >= low && count <= high)) eps.checks = ['E2 profit over paid-up shares'];
      else if (precise.some((other) => isAnotherColumn(eps, other.eps) && other.low !== low && other.low <= high && low <= other.high)) eps.checks = ['E3 same share count in another column'];
    }
  }
}

/** The same column printed twice proves nothing, whether or not both copies name their basis. */
function isAnotherColumn(one: ReportedValue, other: ReportedValue): boolean {
  return one.periodEnd !== other.periodEnd || one.months !== other.months || one.basis !== other.basis;
}

const USUAL_PAR = 10;
/** Far under any listed company's count, so only a per-share line that is not per share falls below it. */
const A_REAL_SHARE_COUNT = 10_000;
/** Below this the rounding of the EPS alone spans more than 2% of share counts, and a coincidence is likely. */
const PRECISE_EPS = 0.5;
