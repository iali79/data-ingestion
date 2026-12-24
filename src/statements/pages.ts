import type { ExtractedDocument, ExtractedPage } from '../extraction.js';
import type { ConsolidationBasis, StatementType } from '../parser.js';

/**
 * Finds the face-of-statement pages in a filing: the statement of profit or loss, of financial
 * position and of cash flows, per consolidation basis. Only these pages go to the model -- a
 * 114-page annual report becomes three or four pages of input.
 *
 * Matching is on the page's heading block (its first lines), where PSX filings print the
 * statement title, e.g. "Condensed Interim Statement of Profit or Loss". Pages whose heading is a
 * multi-year summary, the notes, or the statement of changes in equity are never candidates:
 * they reuse statement wording against a different table shape.
 */
export interface StatementPage {
  statementType: StatementType;
  basis: ConsolidationBasis;
  /** One page, or two when a balance sheet continues onto the next page. */
  pages: ExtractedPage[];
  /**
   * When two statements are printed side by side, the character columns of this one in the
   * layout text ([start, end)); `cropped` applies it. Absent for a full-width statement.
   */
  columns?: [number, number];
}

/** The statement's own text: its page(s), cut to its column when printed side by side. */
export function cropped(statement: StatementPage): Array<{ pageNumber: number; text: string }> {
  return statement.pages.map((page) => ({
    pageNumber: page.pageNumber,
    text: statement.columns
      ? page.text.split('\n').map((line) => line.slice(statement.columns![0], statement.columns![1])).join('\n')
      : page.text,
  }));
}

export const HEADING_LINES = 14;

export const TITLES: Array<[StatementType, RegExp]> = [
  [
    'income_statement',
    // OGDC heads one filing "Statement of Financial Profit or Loss".
    // "&" for "and" ("PROFIT & LOSS ACCOUNT"); "profit or loss statement" is the same title reordered.
    /^(statement\s+of\s+(?:condensed\s+interim\s+|financial\s+)?profit\s+(?:or|and|&)\s+loss|profit\s+(?:or|and|&)\s+loss\s+(?:account|statement)|income\s+statement|statement\s+of\s+income)\b/iu,
  ],
  // Two title words run together ("FINANCIALPOSITION", "Cashflows") are still the title.
  ['balance_sheet', /^(statement\s+of\s+financial\s*position|balance\s*sheet)\b/iu],
  ['cash_flow', /^(statement\s+of\s+cash\s*flows?|cash\s*flows?\s+statement)\b/iu],
];

/** Words that may precede a title: "Unconsolidated Condensed Interim Statement of ...". */
export const TITLE_PREFIX = /^(?:(?:un-?consolidated|consolidated|separate|stand-?alone|company\s+only|group|condensed|interim)\s+)*/iu;

/** "Condensed Interim Consolidated Profit or Loss" (POL, BIPL, CENI): a title only behind such a word; alone, a caption. */
const SHORT_PROFIT_TITLE = /^profit\s+(?:or|and|&)\s+loss\b/iu;

/** Every word a statement's heading uses for its basis; "group" is the consolidated one, "company only" the unconsolidated one. */
export const BASIS_WORD = /\b(un-?consolidated|separate|stand-?alone|company\s+only|consolidated|group)\b/iu;

/**
 * Pages that reuse statement wording against a different table: multi-year summaries and
 * analyses. Checked across the whole heading block -- such a page may carry a statement title as
 * a sub-heading ("Horizontal Analysis / Statement of Financial Position").
 */
export const SUMMARY_PAGE =
  /\bfinancial\s+(?:highlights|summary)\b|\byears?\s+at\s+a\s+glance\b|\b(?:six|6|ten|10)[\s-]years?'?\b|\bhorizontal\s+analysis\b|\bvertical\s+analysis\b|\bkey\s+(?:financial\s+)?(?:data|indicators)\b|\bdupont\b|\bvalue\s+added\b|\bgraphical\s+(?:presentation|representation)\b/iu;

/** Titles that are not read but still mark a column edge when printed beside one that is. */
// "statement of changes" alone: the title wraps before "in equity", and still marks a column edge.
export const OTHER_TITLE = /^(statement\s+of\s+(?:other\s+)?comprehensive\s+income|statement\s+of\s+changes(?:\s+in\s+equity)?|notes\s+to\s+the)\b/iu;

/** Annual reports print two statements side by side; their headings share a line, split by a wide gap. */
const COLUMN_GAP = /\s{3,}/u;

/** A statement page is a table: many lines ending in figures. */
const FIGURE_LINE = /(?:\(?\d{1,3}(?:,\d{3})+\)?|\(?\d+\.\d+\)?|\s-\s*$)\s*$/u;
export const MIN_FIGURE_LINES = 6;

export function findStatementPages(document: ExtractedDocument): StatementPage[] {
  const found: StatementPage[] = [];
  let bannerBasis: ConsolidationBasis = 'unknown';

  for (const [index, page] of document.pages.entries()) {
    const segments = headingSegments(page.text);
    const banner = segments
      .map((segment) => /^(un-?consolidated|separate|consolidated)\s+(?:condensed\s+interim\s+)?financial\s+statements\b/iu.exec(segment))
      .find(Boolean);
    if (banner) bannerBasis = basisFrom(banner[1]);
    if (SUMMARY_PAGE.test(segments.join('\n'))) continue;
    if (figureLines(page.text) < MIN_FIGURE_LINES) continue;

    const titles = titlesOn(segments);
    const offsets = titleOffsets(page.text);
    for (const [position, { type, basis: titleBasis }] of titles.entries()) {
      const basis = titleBasis ?? bannerBasis;
      const columns = sideBySideColumns(offsets, type);
      const pages = [page];
      // A balance sheet split over two pages: assets on one, equity and liabilities on the next.
      const next = document.pages[index + 1];
      if (
        type === 'balance_sheet' &&
        titles.length === 1 &&
        next &&
        !/\bequity\s+and\s+liabilities\b|\btotal\s+liabilities\b/iu.test(page.text) &&
        figureLines(next.text) >= MIN_FIGURE_LINES &&
        titlesOn(headingSegments(next.text)).length === 0
      ) {
        pages.push(next);
      }
      // The same statement found twice for one basis: the first is the statement itself (they
      // precede the notes), so later repeats are ignored.
      if (found.some((item) => item.statementType === type && item.basis === basis)) continue;
      void position;
      found.push({ statementType: type, basis, pages, ...(columns ? { columns } : {}) });
    }
  }
  return found;
}

/** The statement a heading line names, the basis word before its name, and what follows the name. */
export function statementTitle(line: string): { type: StatementType; basis: ConsolidationBasis | null; tail: string } | null {
  const prefix = TITLE_PREFIX.exec(line)?.[0] ?? '';
  const rest = line.slice(prefix.length);
  const patterns: typeof TITLES = prefix ? [...TITLES, ['income_statement', SHORT_PROFIT_TITLE]] : TITLES;
  for (const [type, title] of patterns) {
    const found = title.exec(rest);
    if (!found) continue;
    // "Statement of Comprehensive Income" alone restates profit for the year; skip it.
    if (type === 'income_statement' && /comprehensive/iu.test(rest) && !/profit/iu.test(rest)) return null;
    const word = BASIS_WORD.exec(prefix)?.[1];
    return { type, basis: word ? basisFrom(word) : null, tail: rest.slice(found[0].length) };
  }
  return null;
}

function titlesOn(segments: string[]): Array<{ type: StatementType; basis: ConsolidationBasis | null }> {
  const titles: Array<{ type: StatementType; basis: ConsolidationBasis | null }> = [];
  for (const segment of segments) {
    const title = statementTitle(segment);
    if (title && !titles.some((item) => item.type === title.type)) titles.push({ type: title.type, basis: title.basis });
  }
  return titles;
}

/**
 * Two titles printed side by side, each wrapped over the same lines ("Condensed Interim | Condensed
 * Interim", "Statement of | Statement of", "Financial Position | Profit or Loss"), put on one line at
 * their own columns; read line by line, only the left one is a title. Any other text is unchanged.
 */
export function unwrapSideBySideTitles(text: string): string {
  const lines = text.split('\n');
  const heads = lines.flatMap((line, index) => (line.trim() ? [index] : [])).slice(0, HEADING_LINES).map((index) => ({ index, cells: [...lines[index]!.matchAll(/\S+(?:\s\S+)*/gu)] }));
  const from = heads.findIndex(({ cells }) => cells.length === 2 && cells[1]!.index - cells[0]!.index >= 40);
  if (from < 0) return text;
  const start = heads[from]!.cells[1]!.index;
  const block: typeof heads = [];
  for (const head of heads.slice(from)) {
    if (head.cells.length !== 2 || Math.abs(head.cells[1]!.index - start) > 2) break;
    block.push(head);
    const joined = [0, 1].map((side) => block.map(({ cells }) => cells[side]![0].trim()).join(' '));
    const line = `${joined[0]!.padEnd(start)}${joined[1]!}`;
    if (block.length < 2 || joined[0]!.length > start - 4 || new Set(titleOffsets(line).map((item) => item.type)).size < 2) continue;
    return lines.map((old, index) => (index === block[0]!.index ? line : block.some((item) => item.index === index) ? '' : old)).join('\n');
  }
  return text;
}

/** Two titles of a spread stand within this many heading lines of each other when one of them wraps. */
const SPREAD_TITLE_LINES = 3;
const SPREAD_TITLE_GAP = 40;

/**
 * Where each statement title starts on the heading lines that carry two titles side by side. When no
 * line carries two, titles of different statements a line or two apart in separate halves of the page
 * are side by side as well (NATF: the wrapped "... Statement of Profit or Loss and" starts a line above
 * the balance sheet's title). Read as one statement, the page dated profit with the balance sheet's columns.
 */
export function titleOffsets(text: string): Array<{ type: StatementType; start: number; lineTitles: number }> {
  const offsets: Array<{ type: StatementType; start: number; lineTitles: number }> = [];
  const lines = text.split('\n').filter((line) => line.trim().length > 0).slice(0, HEADING_LINES);
  const alone: Array<{ type: StatementType; start: number; end: number; line: number }> = [];
  for (const [index, line] of lines.entries()) {
    const found: Array<{ type: StatementType; start: number; end: number }> = [];
    const cell = /\S+(?:\s\S+)*/gu;
    for (let match = cell.exec(line); match; match = cell.exec(line)) {
      // Matched on the text with ligatures expanded ("Proﬁt"); `start` stays a layout column.
      const text = match[0].replace(/\s+/gu, ' ').normalize('NFKC');
      for (const part of text.split(COLUMN_GAP)) {
        const prefix = TITLE_PREFIX.exec(part)?.[0] ?? '';
        const rest = part.slice(prefix.length);
        const type = TITLES.find(([, title]) => title.test(rest))?.[0];
        if (type) found.push({ type, start: match.index, end: match.index + match[0].length });
        else if (OTHER_TITLE.test(rest)) found.push({ type: 'other' as StatementType, start: match.index, end: match.index + match[0].length });
      }
    }
    if (found.length >= 2) offsets.push(...found.map(({ type, start }) => ({ type, start, lineTitles: found.length })));
    alone.push(...found.map((item) => ({ ...item, line: index })));
  }
  if (offsets.length > 0) return offsets;
  const apart = (a: (typeof alone)[number], b: (typeof alone)[number]) =>
    a.type !== b.type && Math.abs(a.line - b.line) < SPREAD_TITLE_LINES && (a.end <= b.start || b.end <= a.start) && Math.abs(a.start - b.start) >= SPREAD_TITLE_GAP;
  const spread = alone.filter((item) => alone.some((other) => apart(item, other)));
  return spread.map(({ type, start }) => ({ type, start, lineTitles: spread.length }));
}

/** For a statement printed beside another: [its title's start (or 0), the next title's start (or end)). */
export function sideBySideColumns(offsets: Array<{ type: StatementType; start: number }>, type: StatementType): [number, number] | undefined {
  const mine = offsets.find((item) => item.type === type);
  if (!mine) return undefined;
  const starts = [...new Set(offsets.map((item) => item.start))].sort((a, b) => a - b);
  const index = starts.indexOf(mine.start);
  const start = index === 0 ? 0 : Math.max(0, mine.start - 2);
  const end = index + 1 < starts.length ? starts[index + 1]! - 2 : 10_000;
  return [start, end];
}

/** The heading block's lines, each split into side-by-side column headings. */
export function headingSegments(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .slice(0, HEADING_LINES)
    .flatMap((line) => line.trim().split(COLUMN_GAP))
    .map((segment) => segment.replace(/\s+/gu, ' ').trim())
    .filter((segment) => segment.length > 0);
}

/** True when a statement type is missing -- the signal to OCR near-empty (scanned) pages. */
export function statementsIncomplete(document: ExtractedDocument): boolean {
  const types = new Set(findStatementPages(document).map((item) => item.statementType));
  return !(types.has('income_statement') && types.has('balance_sheet'));
}

/**
 * Page text as the model sees it: runs of layout spaces become " | " so columns stay distinct
 * (a note number and a value would otherwise read as one run of digits), blank lines dropped.
 */
export function compactPageText(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/gu, ' | ').replace(/^\s*\|\s*/u, '').trim())
    .filter((line) => line.length > 0 && line !== '|')
    .join('\n');
}

/** A dotted date ("30.06.2025") ends in digits and decimals like a figure does; it is a period heading, not a table row. */
const DOTTED_DATE = /\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\s*$/u;
export function isTableRow(line: string): boolean {
  return FIGURE_LINE.test(line.trimEnd()) && !DOTTED_DATE.test(line);
}

/**
 * The page's title block: its non-blank lines above the first table row. What a heading says about
 * the page (entity, title, basis, a sub-entity's name) is read here and nowhere lower: a row's
 * caption ("Loan to an Associated Company", a column header "Group") is part of the table, not of
 * the heading, even when it falls inside the first HEADING_LINES lines.
 */
export function titleBlock(text: string): string {
  const lines = text.split('\n').filter((line) => line.trim().length > 0).slice(0, HEADING_LINES);
  const firstRow = lines.findIndex(isTableRow);
  return (firstRow < 0 ? lines : lines.slice(0, firstRow)).join('\n');
}

export function figureLines(text: string): number {
  return text.split('\n').filter((line) => FIGURE_LINE.test(line.trimEnd())).length;
}

export function basisFrom(word: string | undefined): ConsolidationBasis {
  if (!word) return 'unknown';
  return /^(un-?consolidated|separate|stand-?alone|company only)$/iu.test(word.replace(/\s+/gu, ' ')) ? 'unconsolidated' : 'consolidated';
}
