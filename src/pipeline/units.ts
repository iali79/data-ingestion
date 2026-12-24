import type { ReportedValue } from '../financials/derive.js';
import { unitFromHeaders, unitFromText } from '../financials/conventions.js';
import type { StatementTable } from './normalize.js';

/**
 * Rule U1: what one printed figure of a statement is worth in rupees. Read from the page, then
 * checked against the share capital line, which states its own amount in full.
 */

export type Unit = 1 | 1_000 | 1_000_000;

const CURRENCY = /(?<![a-z])(?:rupees|pkr|rs\.?)(?![a-z])/giu;
/** "Rupees in" followed by something: a scale is printed, whether or not it could be read ("(Rupees in G0)"). */
const SCALED = /(?<![a-z])(?:rupees|pkr|rs\.?)\s+in\b|['‘’´`"“”*]\s*[0oq]{3}|\bthousands?\b|\bmillions?\b/iu;
/** What a column heading prints beside its unit: dates, audit notes, the first section's name. */
const HEADING_WORDS = /\b(?:notes?|assets|equity|and|liabilities|particulars|(?:un-?\s*)?audited|restated|as|at|on|the|for|to|from|months?|quarter|half|year|period|ended|ending|first|second|third|nine|six|three|twelve|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/giu;
const EXPRESSED = /\b(?:(?:expressed|stated|presented)\s+in|amounts?\s+(?:are\s+)?in)\s+(?:pkr|(?:pakistan(?:i)?\s+)?rupees)\s*\)?\s*$/iu;
const FIGURE = /\d{1,3}(?:,\d{2,3})+/u;

/** A heading line that names the currency and nothing else but dates and rules: "Note ------- (Rupees) -------". */
export function plainRupees(line: string): boolean {
  if (SCALED.test(line) || FIGURE.test(line)) return false;
  if (EXPRESSED.test(line.trim())) return true;
  const rest = line.replace(CURRENCY, '');
  return rest !== line && !/\p{L}/u.test(rest.replace(HEADING_WORDS, ''));
}

/**
 * The unit printed over the figures. `headers`, `title` and `cells` belong to the statement;
 * `above` is the page text over its first figure, the only place a bare "(Rupees)" is the
 * statement's unit: lower down it is the earnings per share line's.
 */
export function printedUnit(headers: string[], title: string, anywhere: string[], above: string[]): Unit | null {
  const text = [...headers, title, ...anywhere, ...above].join('\n');
  const scaled = unitFromText(text) ?? (/\brupees\b[^\n]{0,40}?\n?[^\n]{0,20}?['‘’`]\s*000\b/iu.test(text) ? 1_000 : null);
  if (scaled) return scaled as Unit;
  // SUTM: "------ Rupees ------" over a line of its own "(000)   (000)".
  if (/^\W*\(\s*000\s*\)\W*(?:\(\s*000\s*\)\W*)*$/mu.test(text) && CURRENCY_ONCE.test(text)) return 1_000;
  if (SCALED.test(text)) return null;
  return unitFromHeaders(headers) ?? ([...headers, title, ...above].some(plainRupees) ? 1 : null);
}
const CURRENCY_ONCE = new RegExp(CURRENCY.source, 'iu');

/** The lines of a page before its first line of figures. */
export function linesAboveFigures(text: string): string[] {
  const lines = text.split('\n');
  const first = lines.findIndex((line) => (line.match(/\d{1,3}(?:,\d{2,3})+/gu) ?? []).length >= 2);
  return first < 0 ? lines : lines.slice(0, first);
}

const COUNT = /(?<![\d,.])\d{1,3}(?:,\d{2,3}){2,}(?![\d,])/gu;
const PAR = /(?:\brs\.?|\brupees|\bpkr|\bre\.?)\s*,?\s*(\d{1,3})\s*(?:\/\s*-?)?\s*(?:\/-)?\s*(?:each|cach|ach)\b/iu;

/**
 * The unit the capital line proves: "75,000,000 ordinary shares of Rs. 10 each   750,000" is worth
 * 750,000,000 rupees, so the statement is in thousands. Null when no such line is printed, or two
 * disagree. `rows` are the statement's rows in order; the caption often runs over two of them.
 */
export function unitFromShareCapital(rows: Array<{ label: string; headings: string[]; values: Array<number | null> }>): Unit | null {
  const found = new Set<Unit>();
  const captions = rows.map((row) => [...row.headings, row.label].join(' '));
  for (const [index, row] of rows.entries()) {
    const counts = [...(captions[index]!.match(COUNT) ?? [])].map((text) => Number(text.replace(/,/gu, '')));
    const caption = [captions[index - 1], captions[index], captions[index + 1]].filter(Boolean).join(' ');
    const par = Number(PAR.exec(PAR.test(captions[index]!) ? captions[index]! : caption)?.[1]);
    if (!par || counts.length === 0) continue;
    for (const value of row.values) {
      if (!value) continue;
      for (const unit of [1, 1_000, 1_000_000] as const) if (counts.some((count) => Math.abs((count * par) / unit - value) <= 0.5)) found.add(unit);
    }
  }
  return found.size === 1 ? [...found][0]! : null;
}

/** No ordinary share listed on PSX has fewer in issue: the smallest company has 800,000. */
const FEWEST_SHARES = 500_000;
const USUAL_PAR = 10;
/** Below this the EPS's own rounding leaves the share count too loose to say anything. */
const LEAST_EPS = 0.05;
/** At this size the EPS's rounding leaves 5% of share counts, far too few for a unit to pass by chance. */
const TELLING_EPS = 0.1;
/** Two statements printing the same small number is chance. */
const TELLING_DIGITS = 1_000;
const UNITS = [1, 1_000, 1_000_000] as const;
/**
 * Profit over EPS is at most this many times today's share count: bonuses and splits make counts
 * grow, and the few that fell (a consolidation, a cancelled holding) fell far less.
 */
const MOST_SHRUNK = 100;
/** The listed count includes every share to the last one, give or take a buy-back or a digit OCR misread. */
const SAME_COUNT = 0.001;
/** Ordinary growth and splits between the filing and today; far inside the thousand that separates two units. */
const USUAL_GROWTH = 3;

/** A figure two statements of one filing both print: the profit a cash flow starts from, the closing cash. */
export interface SharedFigure {
  tables: [number, number];
  printed: [number, number];
}

type Range = [low: number, high: number];

/**
 * The figures' own sizes against the unit in the heading, which can be missing or plain wrong.
 *
 * U8: the listed share count proves the unit. The paid-up capital at Rs 10 a share is that count to
 *     a thousandth, or profit over EPS is; in one unit only, since units are a thousand apart.
 * U9: profit over EPS leaves over a hundred times the listed count: the unit is too large, and the
 *     one that leaves a possible count is the right one.
 * U6: profit over EPS is a share count no listed company has, and the paid-up capital agrees.
 * U10: the paid-up capital gives the income statement's own share count in one unit only.
 * U11: no unit is printed, and only one leaves the paid-up capital near today's listed share count. An
 *     income statement that gives the same count as printed is in that unit too.
 * U7: two statements printing the same digits for one figure are in one unit.
 */
export function settleUnits(tables: StatementTable[], values: ReportedValue[], shared: SharedFigure[], listedShares: number | null = null): void {
  const asRead = tables.map((table) => table.unitScale);
  const settled = new Set<number>();
  const settle = (index: number, unit: Unit, why: string) => {
    const table = tables[index]!;
    settled.add(index);
    [table.unitPrinted, table.unitAssumed] = [true, false];
    if (table.unitScale === unit) return;
    table.problems.push(`the page prints x${table.unitScale}, but ${why}: read as x${unit}`);
    if (unit < table.unitScale) table.unitOverruled = true;
    table.unitScale = unit;
  };
  const inTable = (index: number) => values.filter((value) => value.cell?.table === index);
  // What the tables print, before any unit: a unit is then tried by multiplying.
  const capitals = tables.map((_, index) => inTable(index).filter(({ key, value }) => key === 'share_capital' && value > 0).map(({ value }) => value / asRead[index]!));
  const counts = tables.map((_, index) => impliedShares(inTable(index), asRead[index]!));
  const onlyUnit = (fits: (unit: Unit) => boolean): Unit | null => {
    const found = UNITS.filter(fits);
    return found.length === 1 ? found[0]! : null;
  };

  if (listedShares) for (const index of tables.keys()) {
    const exact = onlyUnit((unit) => capitals[index]!.some((capital) => Math.abs((capital * unit) / USUAL_PAR / listedShares - 1) <= SAME_COUNT)
      || counts[index]!.some(({ eps, range: [low, high] }) => eps >= TELLING_EPS && low * unit <= listedShares && listedShares <= high * unit));
    if (exact) settle(index, exact, 'the listed share count gives its paid-up capital or earnings per share only so (U8)');
    else if (counts[index]!.length > 0 && counts[index]!.every(({ range }) => range[0] * asRead[index]! > MOST_SHRUNK * listedShares)) {
      const possible = onlyUnit((unit) => counts[index]!.every(({ range }) => range[0] * unit <= MOST_SHRUNK * listedShares && range[1] * unit >= FEWEST_SHARES));
      if (possible) settle(index, possible, 'profit over earnings per share is far more shares than are listed (U9)');
    }
  }

  const tooFew = (index: number) => tables[index]!.unitScale === 1 && counts[index]!.length > 0 && counts[index]!.every(({ range }) => range[1] < FEWEST_SHARES);
  const agrees = (capital: number, unit: number, ranges: Range[]) => ranges.some(([low, high]) => (capital * unit) / USUAL_PAR >= low && (capital * unit) / USUAL_PAR <= high);
  for (const [index, table] of tables.entries()) {
    if (settled.has(index) || !tooFew(index)) continue;
    if (tables.some((other, at) => other.basis === table.basis && asRead[at] === 1 && capitals[at]!.some((capital) => agrees(capital, 1, counts[index]!.map(({ range }) => range))))) {
      settle(index, 1_000, 'its profit over its earnings per share is fewer shares than any listed company has, and the paid-up capital agrees (U6)');
    }
  }

  // Before U10: two statements without a unit of their own agree with each other in the wrong one too.
  if (listedShares) for (const [index, table] of tables.entries()) {
    if (settled.has(index) || table.unitPrinted) continue;
    const near = (capital: number, unit: Unit) => {
      const growth = listedShares / ((capital * unit) / USUAL_PAR);
      return growth <= USUAL_GROWTH && growth >= 1 / USUAL_GROWTH;
    };
    const unit = onlyUnit((one) => capitals[index]!.some((capital) => near(capital, one)));
    if (!unit) continue;
    const why = 'no unit is printed, and only so is its paid-up capital near the listed share count (U11)';
    settle(index, unit, why);
    for (const [at, other] of tables.entries()) {
      if (!settled.has(at) && other.basis === table.basis && asRead[at] === asRead[index] && capitals[index]!.some((capital) => agrees(capital, 1, counts[at]!.map(({ range }) => range)))) settle(at, unit, `it gives the share count of a balance sheet of which ${why}`);
    }
  }

  for (const [index, table] of tables.entries()) {
    if (settled.has(index) || capitals[index]!.length === 0) continue;
    const ranges = tables.flatMap((other, at) => (other.basis === table.basis ? counts[at]!.filter(({ eps }) => eps >= TELLING_EPS).map(({ range: [low, high] }): Range => [low * other.unitScale, high * other.unitScale]) : []));
    const unit = onlyUnit((one) => capitals[index]!.some((capital) => agrees(capital, one, ranges)));
    if (unit) settle(index, unit, "its paid-up capital gives the income statement's share count only so (U10)");
  }

  // A unit settled for one statement can settle the next: income statement, cash flow, balance sheet.
  for (let pass = 0; pass < 2; pass++) {
    for (const { tables: [one, other], printed } of shared) {
      if (Math.abs(printed[0]) < TELLING_DIGITS || Math.abs(printed[0]) !== Math.abs(printed[1])) continue;
      if (settled.has(one) !== settled.has(other)) {
        const [known, unknown] = settled.has(one) ? [one, other] : [other, one];
        settle(unknown, tables[known]!.unitScale as Unit, `it prints a figure of the ${tables[known]!.statementType.replace('_', ' ')} digit for digit (U7)`);
        continue;
      }
      const [plain, scaled] = tables[one]!.unitScale === 1 ? [one, other] : [other, one];
      if (!settled.has(plain) && tables[plain]!.unitScale === 1 && tables[scaled]!.unitScale === 1_000) settle(plain, 1_000, `it prints a figure of the ${tables[scaled]!.statementType.replace('_', ' ')} digit for digit (U7)`);
    }
  }
}

/** The share counts the printed profit over earnings per share allows, column by column. */
function impliedShares(values: ReportedValue[], unit: number): Array<{ eps: number; range: Range }> {
  return values.filter((value) => value.key === 'eps_basic' && Math.abs(value.value) >= LEAST_EPS).flatMap((eps) => {
    const profit = values.find((value) => value.key === 'profit_after_tax' && value.periodEnd === eps.periodEnd && value.months === eps.months);
    const size = Math.abs(eps.value);
    const printed = Math.abs(profit?.value ?? 0) / unit;
    return printed ? [{ eps: size, range: [printed / (size + 0.005), printed / (size - 0.005)] as Range }] : [];
  });
}
