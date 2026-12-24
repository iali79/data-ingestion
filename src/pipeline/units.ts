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
/** Two statements printing the same small number is chance. */
const TELLING_DIGITS = 1_000;

/** A figure two statements of one filing both print: the profit a cash flow starts from, the closing cash. */
export interface SharedFigure {
  tables: [number, number];
  printed: [number, number];
}

/**
 * Rules U6 and U7: a heading of plain "Rupees" over figures in thousands. The figures' own sizes
 * give it away: profit over earnings per share is a share count no listed company has (U6), and
 * two statements printing the same digits for one figure are in one unit (U7). Rule U8 is the
 * reverse, a heading of thousands over figures in full rupees, which only the listed share count shows.
 */
export function settleUnits(tables: StatementTable[], values: ReportedValue[], shared: SharedFigure[], listedShares: number | null = null): void {
  if (listedShares) overruleThousands(tables, values, shared, listedShares);
  const inThousands = (index: number, why: string) => {
    const table = tables[index]!;
    table.problems.push(`the page prints x${table.unitScale}, but ${why}: read as x1000`);
    table.unitScale = 1_000;
  };
  const counts = tables.map((table, index) => (table.unitScale === 1 ? impliedShares(values.filter((value) => value.cell?.table === index)) : []));
  const tooFew = (index: number) => counts[index]!.length > 0 && counts[index]!.every(([, high]) => high < FEWEST_SHARES);
  for (const [index, table] of tables.entries()) {
    if (!tooFew(index)) continue;
    const capital = values.filter((value) => value.key === 'share_capital' && value.basis === table.basis && tables[value.cell!.table]!.unitScale === 1);
    if (counts[index]!.some(([low, high]) => capital.some(({ value }) => value / USUAL_PAR >= low && value / USUAL_PAR <= high))) inThousands(index, 'its profit over its earnings per share is fewer shares than any listed company has, and the paid-up capital agrees (U6)');
  }
  // A unit settled for one statement can settle the next: income statement, cash flow, balance sheet.
  for (let pass = 0; pass < 2; pass++) {
    for (const { tables: pair, printed } of shared) {
      if (Math.abs(printed[0]) < TELLING_DIGITS || Math.abs(printed[0]) !== Math.abs(printed[1])) continue;
      const [plain, scaled] = tables[pair[0]]!.unitScale === 1 ? pair : [pair[1], pair[0]];
      if (tables[plain]!.unitScale === 1 && tables[scaled]!.unitScale === 1_000) inThousands(plain, `it prints a figure of the ${tables[scaled]!.statementType.replace('_', ' ')} digit for digit (U7)`);
    }
  }
}

/**
 * Rule U8: the paid-up capital, read as printed and at Rs 10 a share, is the listed share count to
 * the last share, so the balance sheet is in rupees whatever its heading says. The statements that
 * print one of its figures digit for digit follow it.
 */
function overruleThousands(tables: StatementTable[], values: ReportedValue[], shared: SharedFigure[], listedShares: number): void {
  const settled = new Set<number>();
  for (const { key, value, cell } of values) {
    if (key === 'share_capital' && cell && tables[cell.table]!.unitScale === 1_000 && Math.round(value / 1_000 / USUAL_PAR) === listedShares) settled.add(cell.table);
  }
  // Balance sheet to cash flow by the closing cash, cash flow to income statement by the profit.
  for (let pass = 0; pass < 2 && settled.size > 0; pass++) {
    for (const { tables: [one, other], printed } of shared) {
      if (Math.abs(printed[0]) < TELLING_DIGITS || Math.abs(printed[0]) !== Math.abs(printed[1])) continue;
      if (settled.has(one) && tables[other]!.unitScale === 1_000) settled.add(other);
      if (settled.has(other) && tables[one]!.unitScale === 1_000) settled.add(one);
    }
  }
  for (const index of settled) {
    tables[index]!.problems.push('the page prints x1000, but the paid-up capital as printed is the listed share count: read as rupees (U8)');
    tables[index]!.unitScale = 1;
    tables[index]!.unitOverruled = true;
  }
}

/** The share counts profit over earnings per share allows, column by column. */
function impliedShares(values: ReportedValue[]): Array<[low: number, high: number]> {
  return values.filter((value) => value.key === 'eps_basic' && Math.abs(value.value) >= LEAST_EPS).flatMap((eps): Array<[number, number]> => {
    const profit = values.find((value) => value.key === 'profit_after_tax' && value.periodEnd === eps.periodEnd && value.months === eps.months);
    return profit?.value ? [[Math.abs(profit.value) / (Math.abs(eps.value) + 0.005), Math.abs(profit.value) / (Math.abs(eps.value) - 0.005)]] : [];
  });
}
