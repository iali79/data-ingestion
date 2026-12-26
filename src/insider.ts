/**
 * Insider transactions from PSX "Disclosure of Interest" notices.
 *
 * Under PSX Regulation 5.6.4 a company tells the exchange within a day when a director, the CEO, an
 * executive, their spouse or a substantial shareholder deals in its shares. The notice is a letter
 * with one table, written by each company in its own layout (all seen in 2025-2026):
 *
 *   Name of Relevant Person(s) | Form of Share Certificate | Market | Date | Nature | No. of Shares | Rate | Cumulative ...
 *
 * with the name wrapping over several lines and the "(Director)" description under it, the date split
 * across lines ("03-09-" / "2025", "2026-" / "02-26"), the nature written Buy, BUY, Purchase, Sale or
 * Sell, and the quantity sometimes a line above the nature. A third of the notices are text PDFs; the
 * rest are scans that come through OCR as the same shapes of text, so this reads text, not pixels.
 *
 * Rows are found by their anchor, the nature word, and each takes the lines nearest to it. The
 * numbers are read to the right of the nature column, the date and the person to its left. A row is
 * kept only when it has a person, a plausible date, a nature and a positive quantity; anything else
 * is dropped, never guessed. The ingest side checks every row again against the notice's publish date.
 */

import type { OcrPolicy } from './extraction.js';
import { CELL } from './ruled.js';

/** A disclosure is a letter with one table, sometimes behind a covering letter. */
export const DISCLOSURE_PAGES = { mode: 'cells', pages: 4 } as const satisfies OcrPolicy;

export interface InsiderTransactionCandidate {
  /** Day of the trade, ISO. */
  date: string;
  person: string;
  /** "Director", "CEO", "Executive", "Substantial Shareholder", as written in the parentheses. */
  designation: string | null;
  nature: 'buy' | 'sell' | 'other';
  quantity: number;
  rate: number | null;
  /** Ready, Future, NDM ... as written. */
  market: string | null;
  /** Shares the person holds after the trade, and the percentage of the company. */
  cumulativeShares: number | null;
  cumulativePercent: number | null;
  confidence: number;
  sourceText: string;
}

/** A notice titled as a disclosure of interest. Only these are read for transactions. */
export function isInsiderDisclosureTitle(title: string): boolean {
  return /disclosure\s+of\s+interest|relevant\s+persons?\s+holding|insider\s+(?:trad|trans)|5\.6\.[14]\b/iu.test(title);
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function iso(year: number, month: number, day: number): string | null {
  const y = year < 100 ? 2000 + year : year;
  if (y < 2000 || y > 2100 || month < 0 || month > 11 || day < 1) return null;
  const d = new Date(Date.UTC(y, month, day));
  return d.getUTCMonth() === month && d.getUTCDate() === day ? d.toISOString().slice(0, 10) : null;
}

/** Dates as the notices write them: 2026-02-26, 29-01-2026, 06-Feb-26, 04-JUNE-26, 4/9/2025, and the typo 0409-2025. */
export function readDate(raw: string): string | null {
  // One stray space beside a separator ("21 -05-2025", "21- 05-2025") is still one date. Only inside a
  // whole day-month-year with matching separators: a row number and the date after it ("1.   09-05-2024")
  // must stay two things, or the date is lost (IBFL's notices were, in the 2026-11-06 replay).
  const text = raw.replace(/\b(\d{1,2}) ?([-/.]) ?(\d{1,2}) ?\2 ?(\d{4}|\d{2})\b/gu, '$1$2$3$2$4');
  let m = /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/u.exec(text);
  if (m) return iso(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = /\b(\d{1,2})[-/.\s]([A-Za-z]{3,9})[-/.\s,]*(\d{2,4})\b/u.exec(text);
  if (m) {
    const month = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase());
    if (month >= 0) return iso(Number(m[3]), month, Number(m[1]));
  }
  // "Feb 28, 2025", "February 28 2025".
  m = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})\b/u.exec(text);
  if (m) {
    const month = MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase());
    if (month >= 0) return iso(Number(m[3]), month, Number(m[2]));
  }
  m = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/u.exec(text);
  if (m) return iso(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  // "0409-2025": the separator between day and month lost.
  m = /\b(\d{2})(\d{2})[-/.](20\d{2})\b/u.exec(text);
  if (m) return iso(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  return null;
}

const NATURE = /\b(buy|bought|purchase[ds]?|acquired|acquisition|sell|sold|sale|disposal|disposed|gift(?:ed)?|transfer(?:red)?|inherit(?:ance|ed))\b/iu;

function natureOf(word: string): 'buy' | 'sell' | 'other' {
  const w = word.toLowerCase();
  if (/^(buy|buyer|bought|purchase|purchased|purchases|acquired|acquisition)$/u.test(w)) return 'buy';
  if (/^(sell|seller|sold|sale|disposal|disposed)$/u.test(w)) return 'sell';
  return 'other';
}

/** Words that sit in the form and market columns, so they are not part of a name. OCR reads CDC as coc, c0c, cbc or odc. */
const COLUMN_WORDS = /^(?:cdc|coc|c0c|cbc|odc|cds|ccd|physical|scrip|scrips|ready|future|futures|ndm|deal|odd|lot|negotiated|through|cc|market|block|off-market|\*)$/iu;

interface Row {
  line: number;
  nature: string;
  natureAt: number;
}

const END = /^\s*(?:we\s+(?:further\s+|hereby\s+|also\s+)?confirm|you\s+may|yours|thanks|thank\s+you|sincerely|notes?\s*:?|cc\s*:|company\s+secretary|regards|please|very\s+truly|\*\s)/iu;

const HEADER_WORD = /\b(?:certificates?|description|market|nature|rate|price|percentage|cumulative|shareholding|name\s+of|relevant|persons?|form\s+of|date|details?\s+of|trade|shares?)\b/iu;

/** A line of column titles: two or more different title words and no date. A name that happens to be "Person" is one word. */
function isHeaderLine(line: string): boolean {
  if (readDate(line) !== null) return false;
  const hits = new Set([...line.matchAll(new RegExp(HEADER_WORD.source, 'giu'))].map((m) => m[0].toLowerCase().replace(/\s+/gu, ' ')));
  return hits.size >= 2 || (hits.size === 1 && /^\s*\S+(?:\s+\S+)?\s*$/u.test(line) && /\b(?:certificate|nature|rate|market|date)s?\b/iu.test(line));
}

const NUM = /-?\d[\d,]*(?:\.\d+)?%?/gu;

function toNumber(raw: string): number | null {
  // "33,03": OCR reads the decimal point as a comma. Thousands are grouped by three.
  const n = Number(raw.replace(/^(\d+),(\d{1,2})$/u, '$1.$2').replace(/[,%]/gu, ''));
  return Number.isFinite(n) ? n : null;
}

/** Numeric tokens of `line` that start at or after `from`, with their column. */
const DATE_ANYWHERE = /\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b|\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b|\b\d{1,2}[-/.\s][A-Za-z]{3,9}[-/.\s,]*\d{2,4}\b|\b[A-Za-z]{3,9}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+20\d{2}\b/gu;

/** `line` with every date blanked out (same width), so its digits are not read as figures. */
function maskDates(line: string): string {
  return line.replace(DATE_ANYWHERE, (m) => ' '.repeat(m.length));
}

function numbersFrom(line: string, from: number): Array<{ at: number; raw: string; value: number }> {
  const out: Array<{ at: number; raw: string; value: number }> = [];
  for (const m of maskDates(line).matchAll(NUM)) {
    if (m.index === undefined || m.index < from) continue;
    const value = toNumber(m[0]);
    if (value !== null) out.push({ at: m.index, raw: m[0], value });
  }
  return out;
}

/**
 * A line of OCR'd table, made readable for the row finder. PSX's own e-form (the "PUCARS" notice,
 * filed as a GIF; about half of all disclosures since 2024) prints a ruled table whose cells are so
 * tight that OCR runs the date into the nature ("2026-09-08BUY") and reads the rules as `[`, `|`
 * and `]`. Rules become spaces of the same width, so the columns the row reader measures by stay
 * where they are, and a nature word glued to the figure before it gets the space it lost.
 */
export function readableTableLine(line: string): string {
  return line
    .replace(/[|[\]{}]/gu, ' ')
    .replace(/(\d)(?=(?:buy|bought|purchased?|sell|sold|sale)\b)/giu, '$1 ');
}

export function parseInsiderDisclosure(text: string, options: { publishedAt?: Date; ocr?: boolean } = {}): InsiderTransactionCandidate[] {
  const lines = text.split(/\r?\n|\f/u);
  const letter = lines.filter((line) => !line.startsWith(CELL)).join('\n');
  // A ruled table's own cells are certain about which figure is which; the letter's spacing is not.
  const { trades, unread } = parseCells(lines.filter((line) => line.startsWith(CELL)).map((line) => line.split(CELL).slice(1, -1).map((cell) => cell.trim())), letter);
  const ruled = trades.filter((t) => plausible(t, options.publishedAt));
  // A row whose count could not be read in its own cell must not be read from the page's spacing instead.
  if (ruled.length > 0 || unread) return ruled;
  const spaced = parseSpacedTable(letter, options);
  if (spaced.length > 0) return spaced;
  return [parseListed(letter) ?? parseSentence(letter)].filter((t) => t !== null).filter((t) => plausible(t, options.publishedAt));
}

type Column = 'person' | 'form' | 'market' | 'date' | 'nature' | 'quantity' | 'rate' | 'holding' | 'percent';

/** What a column title names, or null for a serial number, a remark or an amount. */
function columnOf(title: string): Column | null {
  const t = title.replace(/\s+/gu, ' ');
  if (/percent|%/iu.test(t)) return 'percent';
  if (/cumulative|holding(?!\s+(?:period|company))|balance|after/iu.test(t)) return 'holding';
  if (/amount|consideration|period/iu.test(t)) return null;
  if (/\brate\b|price/iu.test(t)) return 'rate';
  if (/nature|buy\s*\/\s*sell/iu.test(t)) return 'nature';
  if (/\bdate/iu.test(t)) return 'date';
  if (/\bform\b|certificate\s*\(?s?|physical/iu.test(t) && !/^no/iu.test(t)) return 'form';
  if (/market/iu.test(t)) return 'market';
  if (/quantity|(?:no\.?|number|nos\.?)\s*(?:of|0f)?\s*shares?|^shares?(?:\s*\(s\))?$|shares?\s+(?:traded|purchased|sold|bought)/iu.test(t)) return 'quantity';
  if (/name|person|description|designation|^(?:buyer|seller)$/iu.test(t)) return 'person';
  return null;
}

/** A figure standing alone in its cell: "17,700", "Rs. 53.49", "42.30 (Average Price per Share)", "0,10" for 0.10. */
function cellFigure(cell: string, decimal: boolean): number | null {
  const text = cell.replace(/\([^)]*\)?/gu, ' ').replace(/\b(?:rs|pkr|avg|average|per\s+share|shares?)\b\.?|[=|/*'’\-–—]+(?=\s|$)|^[=|*'’]+/giu, ' ').replace(/(\d)\s+(?=[.,]\d)|([.,])\s+(?=\d)/gu, '$1$2').trim();
  if (!/^\d[\d,.]*%?$/u.test(text)) return null;
  const plain = text.replace(/%$/u, '').replace(/[.,]$/u, '');
  if (decimal) {
    // The last mark is the decimal point whichever way it was printed or read, unless it groups thousands.
    const m = /^([\d.,]*?)[.,](\d{1,2}|\d{4,6})$/u.exec(plain);
    if (m) return Number(`${m[1]!.replace(/[.,]/gu, '') || '0'}.${m[2]}`);
    return /^\d{1,3}(?:,\d{3})*(?:\.\d+)?$|^\d+(?:\.\d+)?$/u.test(plain) ? Number(plain.replace(/,/gu, '')) : null;
  }
  const whole = plain.replace(/\.0+$/u, '');
  // Whole shares: digits, or groups of them. "1.5" or "12,34" is not a count that was read whole.
  if (!/^\d+$|^\d{1,3}(?:[.,]\d{2,3})*[.,]\d{3}$/u.test(whole)) return null;
  return Number(whole.replace(/[.,]/gu, ''));
}

/**
 * The trades in a ruled table. A row counts only when it has a date, a nature and a whole number of
 * shares in the columns titled so. Without readable titles the order every letter uses decides, and
 * then only for rows whose figures fit it.
 */
function parseCells(printedRows: string[][], letter: string): { trades: InsiderTransactionCandidate[]; unread: boolean } {
  let unread = false;
  let columns: Array<Column | null> | null = null;
  let width = 0;
  let titled: string | null = null;
  let last: { person: string; designation: string | null } | null = null;
  const out: InsiderTransactionCandidate[] = [];
  /** Which printed table each trade came from. */
  const tables: number[] = [];
  let table = 0;
  const stated = personInLetter(letter);
  for (const printed of printedRows) {
    // A margin or an untitled column makes a row wider than its titles: it sits where its date and nature do.
    const cells: string[] =
      Array.from({ length: columns ? Math.max(0, printed.length - width) + 1 : 0 }, (_, shift) => printed.slice(shift, shift + width)).find(
        (part) => readCellDate(part[columns!.indexOf('date')] ?? '') !== null && (titled !== null || NATURE.test(part[columns!.indexOf('nature')] ?? '')),
      ) ?? printed;
    const titles = cells.map(columnOf);
    if (!cells.some((cell) => readCellDate(cell) !== null)) {
      // Titles can stand in two rows ("Details of Transactions" over its own columns): the fuller one counts.
      if (titles.filter(Boolean).length >= 3 && titles.includes('quantity')) {
        table += 1;
        // The second column of share counts is the holding after the trade.
        const counts = titles.indexOf('quantity');
        [columns, width] = [titles.map((title, i) => (title === 'quantity' && i > counts && !titles.includes('holding') ? 'holding' : title)), cells.length];
        // "Buyer", "Date of Purchase": a table all of one kind says so in a title instead of a column.
        titled = titles.includes('nature') ? null : (cells.map((cell) => /\b(?:(buyer)|(seller)|(purchase|sale)s?)\b/iu.exec(cell)).find(Boolean)?.[0] ?? null);
      }
      continue;
    }
    const fitted = columns && cells.length === width ? columns : null;
    const at = (column: Column) => (fitted ? cells[fitted.indexOf(column)] ?? '' : '');
    const natureCell = (fitted && NATURE.exec(at('nature'))) || cells.map((cell) => (cell.length < 60 ? NATURE.exec(cell) : null)).find(Boolean) || (/^(rights?)\b/iu.exec(at('nature'))) || null;
    const date = readCellDate(at('date')) ?? cells.map(readCellDate).find((d) => d !== null) ?? null;
    const nature = natureCell?.[1] ?? titled;
    if (!nature || !date) continue;

    let quantity: number | null;
    let rate: number | null;
    let holding: number | null = null;
    let percent: number | null = null;
    let confidence = 0.95;
    if (fitted?.includes('quantity')) {
      quantity = cellFigure(at('quantity'), false);
      rate = cellFigure(at('rate'), true);
      holding = cellFigure(at('holding'), false);
      percent = cellFigure(at('percent'), true);
    } else {
      confidence = 0.8;
      // The first thing printed in a row, when it is a figure, is its serial number.
      const serial = cells.findIndex(Boolean);
      const figures = cells.filter((cell, i) => i > serial && readCellDate(cell) === null && cellFigure(cell, true) !== null);
      const [first, second] = figures;
      if (first === undefined) continue;
      // "Price | No. of shares": the first figure has a decimal point and the second does not.
      const swapped = /[.,]\d{1,2}$|\.\d{4}$/u.test(first) && second !== undefined && cellFigure(second, false) !== null && !/[.]\d/u.test(second);
      quantity = cellFigure(swapped ? second! : first, false);
      rate = swapped ? cellFigure(first, true) : second !== undefined ? cellFigure(second, true) : null;
      if (figures.length >= 4) [holding, percent] = [cellFigure(figures[2]!, false), cellFigure(figures[3]!, true)];
    }
    if (quantity === null || quantity <= 0) {
      unread ||= fitted?.includes('quantity') === true && /\d/u.test(at('quantity'));
      continue;
    }
    if (rate === quantity) rate = null;

    const nameCell = fitted?.includes('person') ? at('person') : (cells.find((cell) => !/electronic|physical|broker|through|market/iu.test(cell) && readCellDate(cell) === null && !NATURE.test(cell) && cleanName(tidyName(splitPerson(bracketRole(cell.replace(/^\d+[.)]?\s*/u, ''))).person))) ?? '');
    const split = splitPerson(bracketRole(nameCell.replace(/[{\[]|\bf(?=(?:Executive|Director|Substantial|Non|Independent|Spouse|Chief)\b)/gu, '(').replace(/[}\]]/gu, ')').replace(/^\d+[.)]?\s*/u, '').replace(/^\(+(?=[A-Z])/u, '')), true);
    const tidy = tidyName(split.person);
    let who: { person: string; designation: string | null } | null = null;
    if (cleanName(tidy)) who = { person: tidy, designation: split.designation };
    else if (nameCell.replace(/[^A-Za-z]/gu, '').length < 4) {
      // Several trades by one person print the name once; a table without a name column is about the person the letter names.
      who = last ?? stated;
      confidence = Math.min(confidence, 0.8);
    }
    if (!who) continue;
    last = who;
    const marketCell = fitted?.includes('market') ? at('market') : cells.join(' ');
    tables.push(table);
    out.push({
      date,
      ...who,
      nature: natureOf(nature),
      quantity,
      rate: rate !== null && rate > 0 ? rate : null,
      market: /\b(Ready|Futures?|NDM|Deal|Negotiated|Odd\s*lot|Block)\b/iu.exec(marketCell)?.[1]!.replace(/\s+/gu, ' ') ?? null,
      cumulativeShares: holding,
      cumulativePercent: percent !== null && percent <= 100 ? percent : null,
      confidence,
      sourceText: cells.filter(Boolean).join(' | ').slice(0, 300),
    });
  }
  // A filing can hold the same table twice, the letter's and its form's. A trade repeated inside one table is
  // another trade: the form prints the final holding on every row, so nothing else tells them apart.
  const key = (t: InsiderTransactionCandidate) => JSON.stringify([t.person, t.date, t.nature, t.quantity, t.rate]);
  const repeated = (t: InsiderTransactionCandidate, i: number) => out.some((other, k) => k < i && tables[k]! < tables[i]! && key(other) === key(t));
  return { trades: out.filter((t, i) => !repeated(t, i)), unread };
}

/** "Shahid Anwar - CEO" as "Shahid Anwar (CEO)", and the honorific's stop read as a comma put right. */
function bracketRole(name: string): string {
  return name
    // The form's narrow capitals come back with their first stroke as a letter of its own: "vWaqas", "jJamshed", "zZeshan".
    .replace(/(?<![A-Za-z])(?:v(?=W)|([a-z])(?=[A-Z][a-z]))/gu, (stray, letter, at: number, all: string) => (letter && all[at + 1]!.toLowerCase() !== letter ? stray : ''))
    .replace(/\b(Mrs?|Ms|Dr),/gu, '$1.').replace(/[—–]/gu, '-').replace(/^([^(]+?)\s*(?:[-–—,;:]\s*|\s)((?:Non[- ])?(?:Alternate|Executive|Independent|Chief|CEO|Director|Substantial|Spouse|Sponsor|Company Secretary)\b[^()]*)\)?$/u, '$1 ($2)');
}

/** A date alone in its cell, also with its marks lost ("20240701") or its line broken ("2026-07- 14"). */
function readCellDate(cell: string): string | null {
  if (cell.length > 40) return null;
  const text = cell.replace(/\s*([-/])\s*/gu, '$1').replace(/,(?=\d)/gu, ', ').replace(/^(\d{4})(\d{2})-?(\d{2})$/u, '$1-$2-$3').replace(/^(\d{4}-\d{2})(\d{2})$/u, '$1-$2');
  // A narrow column breaks the year ("21.12.202 6").
  const joined = text.replace(/\s+/gu, '');
  return /\d/u.test(text) ? readDate(/^\d{1,2}[-/.]\d{1,2}[-/.]20\d{2}$/u.test(joined) ? joined : text) : null;
}

/** "... inform you that Syed Hyder Ali, Director of ... has bought": the one person a letter is about. */
function personInLetter(letter: string): { person: string; designation: string | null } | null {
  const text = letter.replace(/\s+/gu, ' ');
  const NAME = String.raw`((?:M\/s\.?|Mrs?\.?|Ms\.?|Dr\.?|[A-Z])[A-Za-z.()&'’ ]{3,70}?)`;
  const ROLE = String.raw`((?:an?\s+|the\s+|our\s+)?(?:[A-Za-z&-]+\s+){0,4}(?:Director|CEO|Officer|Executive|Shareholder|Chairman|Secretary|Sponsor|Advisor|Manager|Administrator|employee))`;
  const m =
    new RegExp(String.raw`(?:inform(?:ed)?(?:\s+you)?|notify(?:\s+you)?|advised?)\s+that\s+${NAME}\s*[,\-–—(]+\s*${ROLE}\b[^.]{0,160}?\b(?:has|have|had)\b`, 'u').exec(text) ??
    new RegExp(String.raw`(?:executed|received|notified)\s+by\s+${NAME}\s*[,\-–—(]+\s*${ROLE}\b`, 'u').exec(text) ??
    /()total\s+shareholding\s+of\s+((?:M\/s\.?|Mrs?\.?|Ms\.?|Dr\.?|[A-Z])[A-Za-z.()&'’ ]{3,70}?)\s+in\s+the\s+company/iu.exec(text)?.slice(1) ??
    null;
  if (Array.isArray(m) && m.length === 2) {
    const person = tidyName(m[1]!.trim());
    return cleanName(person) ? { person, designation: null } : null;
  }
  if (!m) return null;
  const person = tidyName(m[1]!.trim());
  return cleanName(person) ? { person, designation: m[2]!.replace(/^(?:an?|the)\s+/iu, '').trim() } : null;
}

const LISTED = {
  date: /^\W*(?:trade\s+|transaction\s+)?date(?:\s+of\s+(?:trade|transaction))?\s*:?\s+(.+)$/iu,
  quantity: /^\W*(?:number|no\.?|quantity)(?:\s*of\s*shares?)?\s*:?\s+([\d,]+)(?:\s+(?:ordinary\s+)?shares)?\s*$/iu,
  rate: /^\W*(?:purchase\s+|sale\s+)?(?:price|rate)(?:\s+per\s+share)?\s*:?\s+(.+)$/iu,
  nature: /^\W*nature\s+of\s+(?:the\s+)?transaction\s*:?\s+(.+)$/iu,
} as const;

/** One trade written as a list ("Number of Shares: 280,000", "Trade Date: August 25, 2022"), about the person the letter names. */
function parseListed(letter: string): InsiderTransactionCandidate | null {
  const lines = letter.split('\n').map((line) => line.replace(/[|\u25aa]/gu, ' ').replace(/\s+/gu, ' ').trim());
  const found = (key: keyof typeof LISTED) => lines.map((line) => LISTED[key].exec(line)?.[1]).filter((v) => v !== undefined);
  const [dates, quantities, rates, natures] = [found('date').map(readCellDate).filter((d) => d !== null), found('quantity'), found('rate'), found('nature')];
  const who = personInLetter(letter);
  const nature = natures.map((n) => NATURE.exec(n)?.[1]).find(Boolean);
  const quantity = quantities[0] === undefined ? null : cellFigure(quantities[0], false);
  // A form attached behind the letter repeats the list; a list that says two different things is not read.
  if (!who || !nature || !quantity || new Set(dates).size !== 1 || new Set(quantities).size !== 1) return null;
  const rate = rates[0] === undefined ? null : cellFigure(rates[0], true);
  return { date: dates[0]!, ...who, nature: natureOf(nature), quantity, rate: rate || null, market: null, cumulativeShares: null, cumulativePercent: null, confidence: 0.85, sourceText: lines.filter((line) => Object.values(LISTED).some((key) => key.test(line))).join(' | ').slice(0, 300) };
}

/** One trade told in a sentence: "IGI Investments (Private) Limited has purchased 55,000 shares of ... on October 03, 2019 at the rate of Rs. 5,000 per share". */
function parseSentence(letter: string): InsiderTransactionCandidate | null {
  const text = letter.replace(/\s+/gu, ' ');
  const m = /that\s+([A-Z][A-Za-z.()&'’ ]{3,70}?)(?:\s*[,–-]\s*[^.]{3,80}?)?\s+(?:has|have)\s+(purchased|bought|acquired|sold|disposed)\s+(?:of\s+)?([\d,]+)\s+(?:ordinary\s+)?shares\b[^.]{0,120}?\bon\s+([A-Z][a-z]+ \d{1,2}, ?20\d{2}|\d{1,2}[-/. ][A-Za-z\d]{1,9}[-/. ]20\d{2})[^.]{0,40}?(?:rate|price)\s+of\s+(?:Rs\.?|PKR)\s*([\d,.]*\d)/iu.exec(text);
  if (!m) return null;
  const split = splitPerson(bracketRole(m[1]!), true);
  const person = tidyName(split.person);
  const [quantity, date, rate] = [cellFigure(m[3]!, false), readCellDate(m[4]!), cellFigure(m[5]!, true)];
  if (!cleanName(person) || !quantity || !date) return null;
  return { date, person, designation: split.designation, nature: natureOf(m[2]!), quantity, rate, market: null, cumulativeShares: null, cumulativePercent: null, confidence: 0.8, sourceText: m[0].slice(0, 300) };
}

function parseSpacedTable(text: string, options: { publishedAt?: Date; ocr?: boolean }): InsiderTransactionCandidate[] {
  // Only OCR'd text: a text PDF's brackets are the company's own ("[formerly AGT Holdings]"), and
  // blanking them lost six HPL notices in the 2026-11-06 replay.
  const lines = text.split(/\r?\n|\f/u).map((line) => (options.ocr ? readableTableLine(line) : line));
  // The table starts at the header row naming the Nature column, and ends at the sign-off.
  let start = lines.findIndex((line) => /\bnature\b/iu.test(line));
  if (start < 0) start = 0;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (END.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  // The header can wrap over several lines: rows begin after the last line that is all header words.
  const region = lines.slice(start, end);

  const rows: Row[] = [];
  region.forEach((line, i) => {
    const m = NATURE.exec(line);
    if (!m || m.index === undefined) return;
    // Header or prose lines name a nature without any number beside it.
    const near = [region[i - 1], line, region[i + 1]].filter((l): l is string => l !== undefined);
    if (!near.some((l) => numbersFrom(l, 0).some((n) => n.raw.replace(/\D/gu, '').length >= 1 && n.value > 0))) return;
    if (/\bNature\b/u.test(line) && !/\d{2,}/u.test(line)) return;
    rows.push({ line: i, nature: m[1]!, natureAt: m.index });
  });
  if (rows.length === 0) return [];

  // Header lines (column titles, wrapped over several lines) end before the first row's own lines.
  let headerEnd = -1;
  for (let i = 0; i < rows[0]!.line; i += 1) {
    if (isHeaderLine(region[i]!)) headerEnd = i;
  }

  // Where a row's own lines sit around its figures. Letters wrap a long name either below the figures
  // (the figures are on the row's first line), above them (on its last) or both (centred). The first
  // row's lines above its figures and the last row's lines below tell which, and lines between two
  // rows then go to the row they belong to.
  const above = rows[0]!.line - (headerEnd + 1);
  const below = region.length - 1 - rows[rows.length - 1]!.line;
  const mode: 'first' | 'last' | 'centred' = above === 0 ? 'first' : below === 0 ? 'last' : 'centred';

  // Whether the table has columns for the holding after the trade. Without them the second figure of
  // a row is the rate even when it prints as a whole number (Systems Limited: "500,000  117  Ready").
  const hasCumulative = /cumulative|shareholding|holding|percentage|number\s+of\s+shares|%/iu.test(region.slice(0, rows[0]!.line).join(' '));

  const out: InsiderTransactionCandidate[] = [];
  rows.forEach((row, index) => {
    const prev = rows[index - 1]?.line ?? -1;
    const next = rows[index + 1]?.line ?? region.length;
    let top: number;
    let bottom: number;
    if (mode === 'first') {
      top = row.line;
      bottom = next - 1;
    } else if (mode === 'last') {
      top = index === 0 ? headerEnd + 1 : prev + 1;
      bottom = row.line;
    } else {
      top = index === 0 ? headerEnd + 1 : Math.floor((prev + row.line) / 2) + 1;
      bottom = index === rows.length - 1 ? region.length - 1 : Math.floor((row.line + next - 1) / 2);
    }
    // A name wraps over a few lines at most. Further out are the next row's lines or the letterhead's
    // addresses and telephone numbers printed under the table (Ibrahim Holdings' notice read none because of them).
    top = Math.max(top, row.line - BLOCK_REACH);
    bottom = Math.min(bottom, row.line + BLOCK_REACH);
    const block = region.slice(top, bottom + 1);
    const core = region[row.line]!;
    const parsed = readRow(core, block, row, hasCumulative);
    if (parsed) out.push(parsed);
  });
  // A table without a name column is about the one person the letter names.
  let last = personInLetter(text);
  const named: InsiderTransactionCandidate[] = [];
  for (const t of out) {
    if (t.person) {
      last = { person: t.person, designation: t.designation };
      named.push(t);
    } else if (last) {
      // A carried name is less certain than one printed beside the row.
      named.push({ ...t, person: last.person, designation: t.designation ?? last.designation, confidence: Math.min(t.confidence, 0.7) });
    }
  }
  return named.filter((t) => plausible(t, options.publishedAt));
}

/** Lines above or below a row's figures that can still belong to its name. */
const BLOCK_REACH = 6;

/** Columns left of the nature word a figure on a wrapped line may start at. */
const WRAPPED_REACH = 4;

function readRow(core: string, block: string[], row: Row, hasCumulative: boolean): InsiderTransactionCandidate | null {
  const nx = row.natureAt;
  // Numbers to the right of the nature column, in reading order across the whole block.
  const right: Array<{ at: number; raw: string; value: number }> = [];
  // On the row's own line the nature column is exact. A wrapped line's figures can sit a few columns
  // left of it, where a centred cell prints them (EFUG's "725  120.00" over "Buy").
  for (const line of block) {
    const reach = line === core ? 1 : WRAPPED_REACH;
    right.push(...numbersFrom(line, Math.max(0, nx - reach)).filter((n) => n.at >= nx - reach));
  }
  // Drop a "Page 1 of 1" style tail and a footnote marker; keep the first four figures.
  let figures = right.filter((n) => !/%$/u.test(n.raw) || right.indexOf(n) >= 3);
  if (figures.length === 0) {
    // Some letters put the date, quantity and rate before the nature ("11-03-2022  14000  8.00  Purchased ...").
    const beforeDate = core.slice(0, nx).replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b|\b20\d{2}-\d{2}-\d{2}\b/gu, ' ');
    figures = numbersFrom(beforeDate, 0).filter((n) => n.value > 0);
  }
  // Some tables put the number of shares before the nature column ("500  Buy  115.50  30.01.2024"): the
  // first figure after the nature is then the rate, with a decimal point, and the quantity is the whole
  // number just left of the nature.
  if (figures[0] && figures[0].raw.includes('.')) {
    const nearLeft = numbersFrom(core.slice(0, nx), Math.max(0, nx - 40)).filter((n) => Number.isInteger(n.value) && n.value > 0);
    const before = nearLeft[nearLeft.length - 1];
    if (before) figures = [before, ...figures];
  }
  const quantity = figures[0];
  if (!quantity || !Number.isInteger(quantity.value) || quantity.value <= 0) return null;
  const nature = natureOf(row.nature);
  // The rate has a decimal point; an integer rate is accepted when a fourth figure follows (cumulative shares)
  // or when the table has no cumulative columns for the second figure to be.
  let rateToken = figures[1] && (figures[1].raw.includes('.') || figures.length >= 4 || !hasCumulative) ? figures[1] : null;
  // No share trades near this price; a whole number this large beside the count is another count.
  if (rateToken && !rateToken.raw.includes('.') && rateToken.value > 100_000) return null;
  // The count printed twice is not a price.
  if (rateToken && rateToken.value === quantity.value) rateToken = null;
  const cumulative = figures.slice(rateToken ? 2 : 1);
  let cumShares = cumulative.find((n) => Number.isInteger(n.value) && n.value >= 0 && !n.raw.includes('.'));
  const cumPercent = [...cumulative].reverse().find((n) => n !== cumShares && n.value >= 0 && n.value <= 100);
  // A holding after a trade is never under a hundred shares, and after a purchase never under the shares
  // bought. A smaller whole number there is a row number ("1", "2") or a whole-rupee rate read as the holding.
  if (cumShares && !rateToken && nature === 'buy' && cumShares.value < quantity.value && cumShares.value <= 100_000) {
    rateToken = cumShares;
    cumShares = undefined;
  } else if (cumShares && (cumShares.value < 100 || (nature === 'buy' && cumShares.value < quantity.value))) {
    cumShares = undefined;
  }

  // Left of the nature column: person, designation, form, market, date.
  const leftOf = (line: string) => line.slice(0, Math.max(nx, 0));
  const lefts = block.map(leftOf);
  const coreLeft = leftOf(core);
  // The first data column in the core line (form, market or date) is where the name column ends.
  const cut = firstDataColumn(coreLeft);

  let date = readDate(coreLeft) ?? readDate(lefts.join(' ')) ?? readDate(core.slice(nx));
  let confidence = 0.9;
  if (!date) {
    // A date split over lines: join the numeric fragments in order ("2026-" + "02-26", "03-09-" + "2025").
    const fragments = lefts
      .flatMap((l) => l.split(/\s+/u))
      .filter((w) => (/^\d+(?:[-/.]\d*){1,2}$|^[-/.]\d+$|^\d{1,2}-[A-Za-z]{3,9}-?$/u.test(w) && !/^\d{1,3}\.$/u.test(w)) || /^\d{4}$/u.test(w));
    date = readDate(fragments.join(''));
    confidence = 0.75;
  }
  if (!date) return null;

  const nameText = lefts
    .map((line) => line.slice(0, cut > 0 ? cut : line.length))
    // A name has no digits, so no token with one is part of it: a quantity printed in the name column
    // ("Khalid Mumta Qazi   731   Buy", NICL) or half of a date split over lines ("20-Dec-", PPP).
    .map((s) => maskDates(s).replace(/^\s*\d{1,3}[.)]?\s*$/u, ' ').replace(/^\s*\d{1,3}[.)]?\s+(?=\S)/u, ' ').replace(/\S*\d\S*/gu, ' '))
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const split = splitPerson(nameText);
  // A row whose name is blank or garbled keeps its figures: the name is carried down from the row above (several trades by one person print the name once).
  const tidy = tidyName(split.person);
  const named = cleanName(tidy);
  const person = named ? tidy : '';
  if (named && tidy !== split.person) confidence = Math.min(confidence, 0.75);
  const designation = split.designation;

  const marketMatch = /\b(Ready|Futures?|NDM|Deal|Negotiated|Odd\s*lot|Block)\b/iu.exec(lefts.join(' '));
  return {
    date,
    person,
    designation,
    nature,
    quantity: quantity.value,
    rate: rateToken ? rateToken.value : null,
    market: marketMatch ? marketMatch[1]!.replace(/\s+/gu, ' ') : null,
    cumulativeShares: cumShares?.value ?? null,
    cumulativePercent: cumPercent?.value ?? null,
    confidence,
    sourceText: block.map((l) => l.trim()).filter(Boolean).join(' | ').slice(0, 300),
  };
}

/** Column where the form, market or date begins in a row's left half, or -1. */
function firstDataColumn(left: string): number {
  const marks: number[] = [];
  for (const m of left.matchAll(/\b(?:CDC|CDS|CCD|Physical|Ready|Futures?|NDM|Through|\d{1,2}[-/.]\S+|20\d{2}-\d{2}-\d{2})/giu)) {
    if (m.index !== undefined && m.index > 3) marks.push(m.index);
  }
  return marks.length > 0 ? Math.min(...marks) : -1;
}

const HEADER_WORDS = /^(?:buyer|seller|certificates?|certificate\(s\)|description|relevant|person\(s\)|date|nature|rate|price|market|transactions?|cumulative|shareholding|percentage|average|name:?)$/iu;
const DESIGNATION = /\b(?:director|ceo|chief|executive|chairman|chairperson|substantial|shareholder|sponsor|spouse|elected|independent|nominee|secretary|cfo|officer|employee|head|manager|management|senior|president|trustee|minor|associate)\b/iu;

/** Short words a real name has: honorifics, particles, initials with a stop. Anything else this short is scan debris. */
const NAME_PARTICLE = /^(?:mr|mrs|ms|m\/s|miss|dr|m|md|of|al|el|bin|bint|ur|ul|ud|un|hj|hafiz|sh|mst|ch|rao|sir|late|jr|sr|ii|iii|iv|ltd|co|pvt|inc|and)\.?$/iu;

/** A word of a printed name: capitalised or all capitals, with the stops, brackets and commas names carry. */
const NAME_WORD = /^\(?[A-Z][A-Za-z.'’\-/&()]*[.,)]*$|^[(&]$/u;
const NAME_LOWER = /^(?:of|bin|bint|and|al|ur|ul|ud|un|el|de|van|von|the|\(pvt\.?\)|pvt\.?|ltd\.?)$/iu;

/**
 * A name read from a scan or an awkward text layer, with the debris at its ends removed: stray one or
 * two letter fragments ("C c LSE Ventures") and tokens carrying symbols ("Yoi:• u Muhammad Sohail Khan").
 * Only the ends are trimmed; a name that is still broken in the middle fails `cleanName`.
 */
const EDGE_VOCABULARY = ['buyer', 'seller', 'certificates', 'certificate', 'description', 'relevant', 'date', 'nature', 'rate', 'market', 'transactions', 'transaction', 'cumulative', 'shareholding', 'percentage', 'name', 'thanking', 'thanks', 'you', 'yours', 'sincerely', 'regards', 'faithfully'];
/** A clipped column title or letter closing at the end of a name ("Certifi", "Tran", "Thanking You"). */
function isEdgeDebris(w: string): boolean {
  const t = w.toLowerCase().replace(/[^a-z]/gu, '');
  return t.length >= 3 && EDGE_VOCABULARY.some((v) => v.startsWith(t));
}

export function tidyName(name: string): string {
  const junk = (w: string) => /^(?:s\.?\s?no\.?|sr\.?|no\.?)$/iu.test(w) || isEdgeDebris(w) || /[^A-Za-z.'’&()\-,/]/u.test(w) || (w.replace(/[^A-Za-z]/gu, '').length <= 2 && !NAME_PARTICLE.test(w) && !/^[A-Za-z]\.$/u.test(w));
  const words = name.replace(/[{]/gu, '(').replace(/[}]/gu, ')').split(/\s+/u).filter(Boolean);
  while (words.length > 0 && junk(words[0]!)) words.shift();
  // A date's month word can run on from the next column ("Sheikh June").
  while (words.length > 0 && (junk(words[words.length - 1]!) || /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?$/iu.test(words[words.length - 1]!))) words.pop();
  // A role cut off mid-bracket ("(Executi ve") is not part of the name.
  return stripRoles(words.join(' ').replace(/\s*\([^)]*$/u, '').trim());
}

/** A role printed with the name ("Smith (Director)", "- Preference Substantial Shareholder") is the designation's, not the person's. */
function stripRoles(name: string): string {
  let out = name;
  for (let i = 0; i < 3; i += 1) {
    out = out
      .replace(/\s*\([^)]*(?:director|shareholder|sponsor|executive|ceo|management|officer)[^)]*\)?\s*$/iu, '')
      .replace(/\s*[-–]\s*(?:preference\s+)?(?:substantial\s*)?(?:shareholder)?\s*$/iu, '')
      .replace(/\s+(?:substantial\s+)?shareholder\s*$/iu, '')
      .replace(/^(?:substantial\s+)?shareholder\s+/iu, '')
      .trim();
  }
  return out;
}

/** A person or company name, not column titles or leftovers: 2 to 8 words, letters, no digits. */
export function cleanName(name: string): boolean {
  const words = name.split(/\s+/u).filter(Boolean);
  if (words.length < 2 && !/^[A-Z][a-z]{3,}$/u.test(name)) return false;
  if (words.length > 9 || /\d/u.test(name)) return false;
  if (words.some((w) => HEADER_WORDS.test(w))) return false;
  // A name that starts on a symbol is a cut-off fragment ("& Industries Ltd."), and one made only of
  // role words ("Substantial") is a designation that lost its person.
  if (/^[^A-Za-z]/u.test(name) || words.every((w) => DESIGNATION.test(w))) return false;
  // Scan debris: two or more stray one or two letter fragments ("... wa i Al-No").
  const stray = words.filter((w) => w.replace(/[^A-Za-z]/gu, '').length <= 2 && !NAME_PARTICLE.test(w) && !/^[A-Za-z]\.$/u.test(w)).length;
  if (stray >= 2) return false;
  // A name is made of capitalised words; lowercase fragments and symbol-laden tokens in it are scan noise.
  const bad = words.filter((w) => !NAME_WORD.test(w) && !NAME_LOWER.test(w)).length;
  if (bad / words.length > 0.2) return false;
  return /[A-Za-z]{3,}/u.test(name);
}

/** "Mahmood Ahmad (Director)" -> person and designation; wrapped designations are rejoined. */
export function splitPerson(raw: string, fromCell = false): { person: string; designation: string | null } {
  const cleaned = raw
    .split(/\s+/u)
    // A name's own cell holds nothing of the next column, and "CDC - Trustee ..." is a holder's name.
    .filter((word) => fromCell || !COLUMN_WORDS.test(word))
    .join(' ')
    .replace(/\s*\(\s*/gu, ' (')
    .replace(/\s*\)/gu, ')')
    .trim();
  // Only a parenthesis that reads as a role is a designation; "(Pvt.)" and "(Retd)" belong to the name.
  const groups = [...cleaned.matchAll(/\(([^()]{2,60})\)/gu)].filter((g) => DESIGNATION.test(g[1]!));
  const designation = groups.length > 0 ? groups.at(-1)![1]!.trim() : null;
  let person = cleaned;
  for (const g of groups) person = person.replace(g[0], ' ');
  person = person.replace(/[|_*]/gu, ' ').replace(/\s+\)/gu, ')').replace(/\s+/gu, ' ').trim();
  return { person, designation: designation && designation.length >= 3 ? designation : null };
}

const MAX_QUANTITY = 5e10;

function plausible(t: InsiderTransactionCandidate, publishedAt?: Date): boolean {
  if (t.quantity > MAX_QUANTITY) return false;
  if (t.rate !== null && (t.rate <= 0 || t.rate > 1e6)) return false;
  if (t.cumulativePercent !== null && t.cumulativePercent > 100) return false;
  if (publishedAt && !Number.isNaN(publishedAt.getTime())) {
    const day = Date.parse(`${t.date}T00:00:00Z`);
    // A trade is reported within days; allow six months for a late filing, never a future date.
    if (day > publishedAt.getTime() + 2 * 86_400_000) return false;
    if (day < publishedAt.getTime() - 180 * 86_400_000) return false;
  }
  return true;
}
