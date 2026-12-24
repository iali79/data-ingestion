import type { Statement } from '../financials/definitions.js';
import type { ReportedValue } from '../financials/derive.js';
import { independentSignals, judgeBasis, type BasisSignal } from './basis.js';
import { buildConstraints } from './constraints.js';
import { holds } from './constraint-types.js';
import { comprehensiveIncome, equityRollForward, type ProofTable } from './equity.js';
import { monthsSince } from '../financials/conventions.js';
import { headerLengths, titlePeriodLength, type StatementColumn, type StatementTable } from './normalize.js';

/**
 * The publication gate (rules BA1-BA7). Run on the values every other check has already confirmed,
 * it decides which statements may be published at all:
 *
 *   BA1  a statement's basis label is backed by the page itself (title, heading line, closing
 *        sentence, a non-controlling interest), and the signals agree (basis.ts).
 *   BA2  filing-wide: an unlabelled statement beside labelled ones, a basis with an incomplete set
 *        when both bases are printed, or two bases printing identical figures, are not published.
 *   BA3  a label that rests only on a banner is published only when an arithmetic tie holds to a
 *        partner whose label another signal proves; a tie that holds only with the OTHER basis's
 *        statement marks the label as swapped and withholds the pair.
 *   BA4  the profit and closing equity printed by the comprehensive income and equity statements
 *        (read only as proof, equity.ts) tie to the income statement and the balance sheet.
 *   BA5  a balance sheet is published only when assets equal equity and liabilities (B1 or B5), and
 *        a cash flow only when its closing cash is proven (F4, F5 or X4 holds).
 *   BA6  a statement is withheld whole, with the reason, never published partly guessed.
 *   BA7  the months an income statement or cash flow column is labelled with agree with the
 *        heading's printed length and the months since the financial year-end.
 */
export interface Unproven {
  statement: Statement | 'all';
  basis: string;
  reason: string;
}

export interface ProofResult {
  values: ReportedValue[];
  unproven: Unproven[];
}

/** What the task says about the period, for BA7: the financial year-end ("-12-31") when known, and whether the filing is an annual one. */
export interface PeriodContext {
  annual: boolean;
  yearEnd: string | null;
}

type Basis = 'consolidated' | 'unconsolidated';
const OTHER: Record<Basis, Basis> = { consolidated: 'unconsolidated', unconsolidated: 'consolidated' };
const PRIMARY: Statement[] = ['income', 'balance', 'cash_flow'];
const KIND = { income_statement: 'income', balance_sheet: 'balance', cash_flow: 'cash_flow' } as const;

export function proveFiling(tables: StatementTable[], values: ReportedValue[], proofs: ProofTable[] = [], filingPeriod?: PeriodContext): ProofResult {
  const withheld = new Map<string, Unproven>();
  const withhold = (statement: Statement, basis: string, reason: string) => {
    const key = `${statement}|${basis}`;
    if (!withheld.has(key)) withheld.set(key, { statement, basis, reason });
  };
  const isWithheld = (statement: Statement, basis: string) => withheld.has(`${statement}|${basis}`);

  const bySet = new Map<string, ReportedValue[]>();
  for (const value of values) bySet.set(`${value.statement}|${value.basis}`, [...(bySet.get(`${value.statement}|${value.basis}`) ?? []), value]);
  const setOf = (statement: Statement, basis: string) => bySet.get(`${statement}|${basis}`) ?? [];
  const scaleOf = (value: ReportedValue) => tables[value.cell?.table ?? -1]?.unitScale ?? 1;
  /** Two printed figures of different tables agree to the rounding of their units. */
  const same = (a: number, aScale: number, b: number, bScale: number) => Math.abs(a - b) <= 0.5 * aScale + 0.5 * bScale + 0.5 * Math.max(aScale, bScale);
  const figure = (statement: Statement, basis: string, key: string, periodEnd: string, months: number) =>
    setOf(statement, basis).find((value) => value.key === key && value.periodEnd === periodEnd && value.months === months);

  // The statements that have something to publish, once per kind and basis.
  const present = [...bySet.keys()].map((key) => {
    const [kind, basis] = key.split('|') as [Statement, string];
    return { kind, basis };
  });
  const signalsOf = (kind: Statement, basis: string): BasisSignal[] => {
    const table = tables.find((item) => KIND[item.statementType] === kind && item.basis === basis);
    const signals = [...(table?.basisSignals ?? [])];
    // A non-controlling interest is printed by group statements only.
    if (setOf(kind, basis).some((value) => (value.key === 'minority_interest' || value.key === 'net_income_to_minority') && value.value !== 0)) signals.push({ source: 'structure', basis: 'consolidated' });
    return signals;
  };

  // U5: a figure whose unit nobody printed may be a thousand times too small.
  for (const table of tables.filter((item) => item.unitAssumed)) withhold(KIND[table.statementType], table.basis, 'U5: no unit is printed, and no other statement or the share capital line gives it');

  // BA1 / BA2: the label of each statement, and the filing's labels together.
  const labelled = present.some((item) => item.basis !== 'unknown');
  const weak = new Set<string>();
  const proven = new Set<string>();
  for (const { kind, basis } of present) {
    const verdict = judgeBasis(basis as 'consolidated' | 'unconsolidated' | 'unknown', signalsOf(kind, basis));
    if (verdict.standing === 'conflict') withhold(kind, basis, `BA1: ${verdict.reason}`);
    else if (basis === 'unknown' && labelled) withhold(kind, basis, 'BA2: no basis is printed, and the filing has statements that print one');
    else if (verdict.standing === 'weak') weak.add(`${kind}|${basis}`);
    else if (verdict.standing === 'proven') proven.add(`${kind}|${basis}`);
  }

  /**
   * The group's and the company's statements of one kind can print the same figures when the
   * subsidiaries are tiny (OGDC). They are two statements, not one read twice, when they stand on
   * different pages and another statement of the same two sets prints different figures.
   */
  const separateSets = (kind: Statement): boolean => {
    const pagesOf = (basis: Basis) => tables.filter((item) => KIND[item.statementType] === kind && item.basis === basis).flatMap((item) => item.pages);
    const group = pagesOf('consolidated');
    if (pagesOf('unconsolidated').some((page) => group.includes(page))) return false;
    return PRIMARY.some((other) => other !== kind && proven.has(`${other}|consolidated`) && proven.has(`${other}|unconsolidated`) &&
      setOf(other, 'consolidated').some((value) => (figure(other, 'unconsolidated', value.key, value.periodEnd, value.months)?.value ?? value.value) !== value.value));
  };

  const explicit = (['consolidated', 'unconsolidated'] as Basis[]).filter((basis) => present.some((item) => item.basis === basis && !isWithheld(item.kind, basis)));
  if (explicit.length === 2) {
    for (const basis of explicit) {
      const have = new Set(present.filter((item) => item.basis === basis && !isWithheld(item.kind, basis)).map((item) => item.kind));
      const missing = PRIMARY.filter((kind) => !have.has(kind));
      if (missing.length === 0) continue;
      for (const kind of have) {
        // Two independent signals agreeing on the label prove it without the missing statement.
        if (independentSignals(signalsOf(kind, basis)) < 2) withhold(kind, basis, `BA2: both bases are printed but the ${basis} set lacks ${missing.join(', ')}, and the label rests on one signal`);
      }
    }
    for (const kind of PRIMARY) {
      const [a, b] = [setOf(kind, 'consolidated'), setOf(kind, 'unconsolidated')];
      if (isWithheld(kind, 'consolidated') || isWithheld(kind, 'unconsolidated')) continue;
      const shared = a.filter((first) => b.some((second) => second.key === first.key && second.periodEnd === first.periodEnd && second.months === first.months));
      if (shared.length >= 3 && !separateSets(kind) && shared.every((first) => { const second = b.find((item) => item.key === first.key && item.periodEnd === first.periodEnd && item.months === first.months)!; return first.value === second.value; })) {
        for (const basis of explicit) withhold(kind, basis, `BA2: the consolidated and unconsolidated ${kind} print the same ${shared.length} figures; which one is which cannot be proven`);
      }
    }
  }

  // BA3: ties between statements of one label, and the same ties against the other label. A tie
  // proves a label only through a partner whose own label is already proven by a signal other than
  // a banner: two statements under one stale banner agree with each other whichever basis they
  // really are (constraints.ts pairs statements by label), so a tie between two banner-only
  // statements proves nothing.
  const constraints = buildConstraints(tables, values);
  const ties: Array<{ members: string[]; external: boolean }> = [];
  const tie = (kinds: Statement[], basis: string, external = false) => ties.push({ members: kinds.map((kind) => `${kind}|${basis}`), external });
  const swapped = (kinds: Statement[], basis: Basis, reason: string) => kinds.forEach((kind) => withhold(kind, basis, `BA3: ${reason}`));
  for (const constraint of constraints) {
    if (!/^(?:X1|X3|X4)$/u.test(constraint.rule) || holds(tables, constraint) !== true) continue;
    const members = [...new Set(constraint.terms.map((term) => tables[term.cell.table]).filter((table): table is StatementTable => !!table).map((table) => `${KIND[table.statementType]}|${table.basis}`))];
    ties.push({ members, external: false });
  }
  for (const basis of explicit) {
    const other = OTHER[basis];
    const cashes = setOf('cash_flow', basis).filter((value) => value.key === 'cash_at_end' || value.key === 'cash_at_beginning');
    for (const flow of cashes) {
      if (isWithheld('cash_flow', basis)) break;
      const closing = flow.key === 'cash_at_end';
      const date = closing ? flow.periodEnd : addMonths(flow.periodEnd, -flow.months);
      const against = (owner: string) => {
        const cash = figure('balance', owner, 'cash_and_equivalents', date, 0);
        if (!cash) return null;
        const borrowings = setOf('balance', owner).filter((value) => (value.key === 'short_term_borrowings' || value.key === 'bank_overdraft') && value.periodEnd === date);
        const sf = scaleOf(flow);
        // Cash, or cash less running finance and overdrafts: both are what a cash flow calls cash.
        return same(flow.value, sf, cash.value, scaleOf(cash)) || (borrowings.length > 0 && same(flow.value, sf, cash.value - borrowings.reduce((sum, value) => sum + value.value, 0), scaleOf(cash)));
      };
      const mine = against(basis);
      const theirs = explicit.includes(other) ? against(other) : null;
      if (mine === true) tie(['cash_flow', 'balance'], basis);
      else if (theirs === true && mine === false) swapped(['cash_flow', 'balance'], basis, `the ${basis} cash flow's ${closing ? 'closing' : 'opening'} cash matches the ${other} balance sheet and not its own`);
    }
  }

  // BA4: the proof statements.
  for (const proof of proofs) {
    const basis = proof.basis;
    if (basis === 'unknown') continue;
    const ties = (kind: Statement, owner: string, key: string[], amount: number, scale: number, at?: { periodEnd: string; months: number }) =>
      setOf(kind, owner).some((value) => key.includes(value.key) && (!at || (value.periodEnd === at.periodEnd && value.months === at.months)) && same(amount, scale, value.value, scaleOf(value)));
    const unit = proof.table.unitScale;
    const checks: Array<{ kind: Statement; keys: string[]; amount: number; at?: { periodEnd: string; months: number } }> = [];
    if (proof.type === 'comprehensive_income') {
      const columns = comprehensiveIncome(proof.table);
      if (columns.length === 0 || columns.some((column) => !column.holds)) continue;
      for (const column of columns) checks.push({ kind: 'income', keys: ['profit_after_tax'], amount: column.profit, at: { periodEnd: column.periodEnd, months: column.months } });
    } else {
      const roll = equityRollForward(proof.table);
      if (!roll.holds) continue;
      for (const closing of roll.closings) checks.push({ kind: 'balance', keys: ['total_equity', 'shareholders_equity'], amount: closing });
      for (const profit of roll.profits) checks.push({ kind: 'income', keys: ['profit_after_tax', 'net_income_to_owners'], amount: profit });
    }
    for (const check of checks) {
      if (setOf(check.kind, basis).length === 0 || isWithheld(check.kind, basis)) continue;
      const mine = ties(check.kind, basis, check.keys, check.amount, unit, check.at);
      const theirs = ties(check.kind, OTHER[basis], check.keys, check.amount, unit, check.at);
      if (mine) tie([check.kind], basis, independentSignals(proof.signals) > 0);
      else if (theirs && independentSignals(proof.signals) >= independentSignals(signalsOf(check.kind, basis))) {
        swapped([check.kind], basis, `the ${basis} ${proof.type.replace('_', ' ')} statement ties to the ${OTHER[basis]} ${check.kind === 'income' ? 'income statement' : 'balance sheet'} and not its own`);
      }
    }
  }
  const tied = new Set<string>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const { members, external } of ties) {
      if (!external && !members.some((member) => (proven.has(member) && !withheld.has(member)) || tied.has(member))) continue;
      for (const member of members) if (!tied.has(member)) grew = tied.add(member).has(member) || grew;
    }
  }
  for (const key of weak) {
    const [kind, basis] = key.split('|') as [Statement, string];
    if (!tied.has(key)) withhold(kind, basis, 'BA3: the basis rests only on a banner printed on an earlier page, and no tie to a statement whose own basis is proven holds');
  }

  // BA5: each period of the statement closes on itself. Judged per period column: the identity is
  // a property of one date, and a proven column stands independently of an unproven neighbour.
  // A balance sheet closes by B1 or B5, or in the net-assets layout banks print by B6 and B7 both.
  const unprovenColumns = new Set<string>();
  const unproven: Unproven[] = [];
  for (const [index, table] of tables.entries()) {
    const kind = KIND[table.statementType];
    if (isWithheld(kind, table.basis)) continue;
    const columns = [...new Set(setOf(kind, table.basis).filter((value) => value.cell?.table === index).map((value) => value.cell!.column))];
    for (const column of columns) {
      // BA7: the period length the columns are labelled with.
      const described = table.columns.find((item) => item.index === column);
      const length = filingPeriod && kind !== 'balance' && described ? lengthProblem(table, described, filingPeriod) : null;
      if (length) {
        unprovenColumns.add(`${index}:${column}`);
        unproven.push({ statement: kind, basis: table.basis, reason: `BA7 ${described!.periodEnd}: ${length}` });
        continue;
      }
      if (kind === 'income') continue;
      const touching = (rule: RegExp) => constraints.filter((constraint) => rule.test(constraint.rule) && constraint.terms.some((term) => term.cell.table === index && term.cell.column === column)).map((constraint) => holds(tables, constraint));
      const [primary, bankSides] = kind === 'balance' ? [touching(/^(?:B1|B5)$/u), [touching(/^B6$/u), touching(/^B7$/u)]] : [touching(/^(?:F4|F5|X4)$/u), []];
      // A net-assets line that disagrees with assets less liabilities is a misread even when the
      // totals read from the same page agree with one another (B1).
      const closes = (primary.includes(true) || (bankSides.length > 0 && bankSides.every((side) => side.includes(true)))) && !bankSides.some((side) => side.includes(false));
      if (closes) continue;
      unprovenColumns.add(`${index}:${column}`);
      const period = table.columns.find((item) => item.index === column);
      const at = period?.periodEnd ?? `column ${column + 1}`;
      const results = [...primary, ...bankSides.flat()];
      const what = kind === 'balance' ? 'total assets are not proven equal to equity and liabilities (B1, B5; B6, B7 for net assets)' : 'closing cash is not proven (F4, F5, X4)';
      // Never evaluated (no total or cash line was read for it) is a different finding from evaluated and failed.
      const why = results.includes(false) ? 'an identity was evaluated and failed' : results.includes(true) ? 'only part of the identity could be evaluated' : "no identity could be evaluated: the statement's totals or cash lines were not read";
      unproven.push({ statement: kind, basis: table.basis, reason: `BA5 ${at}: ${what}; ${why}` });
    }
  }

  const kept = values.filter((value) => !isWithheld(value.statement, value.basis) && !(value.cell && unprovenColumns.has(`${value.cell.table}:${value.cell.column}`)));
  return { values: kept, unproven: [...withheld.values(), ...unproven] };
}

/**
 * BA7: a column's length in months agrees with what the page and the filing say. A header that
 * prints a length ("Nine months ended") or, failing that, a title that prints one, fixes it. A
 * column printing neither is as long as the months from the financial year-end to its date (an
 * annual filing's, 12). A title that says "year ended" over columns that end nine months into the
 * year is not a 12-month statement, whatever the title says.
 */
function lengthProblem(table: StatementTable, column: StatementColumn, period: PeriodContext): string | null {
  if (column.months === null || !column.periodEnd) return null;
  const own = headerLengths(column.header);
  const printed = own.size > 0 ? (own.size === 1 ? [...own][0]! : null) : titlePeriodLength(table.title);
  if (printed !== null && printed !== column.months) return `the columns are labelled ${column.months} months but the heading prints ${printed}`;
  if (own.size > 0) return null;
  const sinceYearEnd = period.yearEnd ? monthsSince(period.yearEnd, column.periodEnd.slice(4)) : period.annual ? 12 : null;
  return sinceYearEnd !== null && sinceYearEnd !== column.months
    ? `the columns are labelled ${column.months} months, but ${column.periodEnd} is ${sinceYearEnd} months into the financial year${period.yearEnd ? '' : ' of an annual filing'}`
    : null;
}

/** The month-end `months` away from a month-end date ("2025-06-30", -12 gives "2024-06-30"). */
function addMonths(date: string, months: number): string {
  const [year, month] = [Number(date.slice(0, 4)), Number(date.slice(5, 7))];
  const index = year * 12 + (month - 1) + months;
  const [targetYear, targetMonth] = [Math.floor(index / 12), (index % 12) + 1];
  const last = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}
