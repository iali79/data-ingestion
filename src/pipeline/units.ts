import { unitFromHeaders, unitFromText } from '../financials/conventions.js';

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
