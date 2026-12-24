import type { ConsolidationBasis } from '../parser.js';
import type { BasisSignal } from './basis.js';
import { normalizeLabel } from './labels.js';
import type { StatementRow, StatementTable } from './normalize.js';

/**
 * Proof-only statements (rule BA4): the statement of comprehensive income and the statement of
 * changes in equity. The contract has no items for them, so nothing is published from them; they
 * are read so their own arithmetic can be checked and the profit and closing equity they print can
 * be tied to the statements that are published.
 *
 *   OC1  total comprehensive income = profit + other comprehensive income, per column.
 *   EQ1  opening + movements = closing, in every column the statement prints in full.
 */
export interface ProofTable {
  type: 'comprehensive_income' | 'equity_changes';
  basis: ConsolidationBasis;
  signals: BasisSignal[];
  table: StatementTable;
}

/** A figure in rupees. */
const rupees = (value: number, table: StatementTable) => value * table.unitScale;

/** Rounding of the printed unit: half a unit per term plus half a unit, in rupees. */
function tolerance(terms: number, table: StatementTable): number {
  return (terms + 1) * 0.5 * table.unitScale;
}

const PROFIT_ROW = /^(?:net )?(?:\(?(?:profit|loss)\)?(?:\s*\/\s*\(?(?:profit|loss)\)?)?|income)(?: for the (?:year|period|quarter)(?: ended.*)?| after (?:income )?tax(?:ation)?)$/u;
const TOTAL_COMPREHENSIVE = /^total comprehensive (?:income|loss|\(?loss\)?|\(?income\)?)(?:\s*\/\s*\(?(?:income|loss)\)?)?(?: for the (?:year|period|quarter))?$|^comprehensive (?:income|loss) for the (?:year|period|quarter)$/u;
/** A movement that is itself the sum of the movements printed just above it. */
const SUBTOTAL_LABEL = /^total comprehensive\b|^other comprehensive (?:income|loss)\b.*\b(?:for the (?:year|period|quarter)|net of tax)\b|^total other comprehensive\b|^total transactions with owners\b|^total\b/u;
const BALANCE_ROW = /^(?:restated |adjusted |opening |closing )?balance\b|^balance as (?:at|on)\b/u;
const ATTRIBUTABLE = /attributable|owners of|non-?controlling/u;

/** Components that a subtotal row already counts: the rows printed immediately above it whose figures add up to it. */
function componentsOf(rows: Array<{ row: StatementRow; value: number }>, table: StatementTable): Set<number> {
  const components = new Set<number>();
  for (const [at, { row, value }] of rows.entries()) {
    if (!SUBTOTAL_LABEL.test(normalizeLabel(row.label))) continue;
    for (let k = 1; k <= Math.min(8, at); k++) {
      const parts = rows.slice(at - k, at);
      if (parts.some((_, index) => components.has(at - k + index))) continue;
      const sum = parts.reduce((total, part) => total + part.value, 0);
      if (Math.abs(sum - value) * table.unitScale <= tolerance(k, table)) {
        for (let index = at - k; index < at; index++) components.add(index);
        break;
      }
    }
  }
  return components;
}

export interface OciColumn {
  periodEnd: string;
  months: number;
  /** Profit for the period as printed, in rupees. */
  profit: number;
  total: number;
  holds: boolean;
}

/** OC1 for every dated column of a comprehensive income statement that prints a profit row and a total. */
export function comprehensiveIncome(table: StatementTable): OciColumn[] {
  const out: OciColumn[] = [];
  for (const column of table.columns) {
    if (!column.kept || !column.periodEnd || column.months === null) continue;
    const printed = table.rows.filter((row) => row.values[column.index] !== null && row.values[column.index] !== undefined && !ATTRIBUTABLE.test(normalizeLabel(row.label)));
    const profitAt = printed.findIndex((row) => PROFIT_ROW.test(normalizeLabel(row.label)));
    const totalAt = printed.findIndex((row, index) => index > profitAt && TOTAL_COMPREHENSIVE.test(normalizeLabel(row.label)));
    if (profitAt < 0 || totalAt < 0) continue;
    const between = printed.slice(profitAt + 1, totalAt).map((row) => ({ row, value: row.values[column.index]! }));
    const skipped = componentsOf(between, table);
    const counted = between.filter((_, index) => !skipped.has(index));
    const profit = printed[profitAt]!.values[column.index]!;
    const total = printed[totalAt]!.values[column.index]!;
    const residual = profit + counted.reduce((sum, part) => sum + part.value, 0) - total;
    out.push({
      periodEnd: column.periodEnd,
      months: column.months,
      profit: rupees(profit, table),
      total: rupees(total, table),
      holds: Math.abs(residual) * table.unitScale <= tolerance(counted.length + 2, table),
    });
  }
  return out;
}

export interface EquityRollForward {
  /** Every column checked held, and at least one was checked. */
  holds: boolean;
  checked: number;
  failed: number;
  /** Closing balance of the Total column (the last printed column) at the end of each block, in rupees. */
  closings: number[];
  /** Profit for the period in the Total column, one per block that prints it, in rupees. */
  profits: number[];
}

/**
 * EQ1 over a statement of changes in equity. Rows are balances and the movements between them,
 * columns are the components of equity with the total last. Each stretch from one balance row to
 * the next is checked in every column that has a figure on every balance row; a column holding an
 * unreadable cell is skipped, never guessed.
 */
export function equityRollForward(table: StatementTable): EquityRollForward {
  const rows = table.rows;
  const balanceAt = rows.map((row, index) => (BALANCE_ROW.test(normalizeLabel(row.label)) && row.values.some((value) => value !== null) ? index : -1)).filter((index) => index >= 0);
  const width = Math.max(0, ...rows.map((row) => row.values.length));
  const total = width - 1;
  let checked = 0;
  let failed = 0;
  const closings: number[] = [];
  const profits: number[] = [];
  for (let b = 0; b + 1 < balanceAt.length; b++) {
    const [from, to] = [balanceAt[b]!, balanceAt[b + 1]!];
    for (let column = 0; column < width; column++) {
      const opening = rows[from]!.values[column];
      const closing = rows[to]!.values[column];
      if (opening === null || opening === undefined || closing === null || closing === undefined) continue;
      const moving = rows.slice(from + 1, to);
      // A blank cell in a movement row is nothing moved; a printed cell that did not parse is unreadable.
      if (moving.some((row) => row.values[column] === null && /\d/u.test(row.cells[column] ?? ''))) continue;
      const printed = moving.filter((row) => row.values[column] !== null && row.values[column] !== undefined).map((row) => ({ row, value: row.values[column]! }));
      const skipped = componentsOf(printed, table);
      const counted = printed.filter((_, index) => !skipped.has(index));
      const residual = opening + counted.reduce((sum, part) => sum + part.value, 0) - closing;
      checked++;
      if (Math.abs(residual) * table.unitScale > tolerance(counted.length + 2, table)) failed++;
      if (column === total) {
        closings.push(rupees(closing, table));
        const profit = printed.find((part) => PROFIT_ROW.test(normalizeLabel(part.row.label)));
        if (profit) profits.push(rupees(profit.value, table));
      }
    }
  }
  return { holds: checked > 0 && failed === 0, checked, failed, closings, profits };
}
