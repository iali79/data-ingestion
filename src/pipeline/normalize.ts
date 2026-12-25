import type { ConsolidationBasis, StatementType } from '../parser.js';
import type { BasisSignal } from './basis.js';
import type { Statement } from '../financials/definitions.js';
import { monthsSince } from '../financials/conventions.js';
import { linesAboveFigures, printedUnit, unitFromShareCapital } from './units.js';
import type { SelectedStatement } from './classify.js';
import type { PageTable, PageTables } from './tables.js';
import { rebuildFromText, SECTION_HEADING, settleCaptions, settlePrintedLines } from './fused.js';
import { normalizeLabel, placeRows, sameTotals } from './labels.js';

/**
 * Stage 5a -- a statement's table(s) as rows and dated value columns.
 *
 * From Docling's cell grid: the label column, the note column (dropped, rule V4), and the value
 * columns, each described by its printed header ("Nine months ended September 30, 2023") and, where
 * the header leaves something open, by the statement title ("For the year ended December 31,
 * 2023") -- rules C1-C7. Each body row keeps its label, its figures per column, the heading it sits
 * under, and whether its figures were read from a text layer or by OCR.
 */
export interface StatementColumn {
  /** Index into each row's `values`. */
  index: number;
  header: string;
  periodEnd: string | null;
  months: number | null;
  kept: boolean;
  reason?: string;
}

export interface StatementRow {
  /** Stable id within the statement, e.g. "p45.r12". */
  id: string;
  page: number;
  label: string;
  /** Raw printed text per value column ('' when the cell is empty). */
  cells: string[];
  /** Parsed figure per value column; null when the cell is empty or not a readable figure. */
  values: Array<number | null>;
  /** The printed note reference, if any. */
  note: string | null;
  /** Headings printed between the previous row and this one, in order ("ASSETS", "CURRENT ASSETS"). */
  headings: string[];
  ocr: boolean;
  /** Columns whose value the repair stage (rule R7) corrected: the first reading and the kind of misread. */
  repaired?: Record<number, { from: number | null; how: string }>;
}

export interface StatementTable {
  statementType: StatementType;
  basis: ConsolidationBasis;
  pages: number[];
  method: 'docling-pdf' | 'docling-ocr' | 'pdf-words' | 'ocr-words' | 'mixed';
  title: string;
  /** Rupees per printed unit; 1 when none is printed or proven, until `inheritUnits`. */
  unitScale: number;
  unitPrinted: boolean;
  /** No unit is printed and no other statement settles it: read as rupees, and not published (rule U5). */
  unitAssumed?: boolean;
  /** The heading prints a larger unit than the figures are in (rules U8-U10), so the filing's other headings are not believed either. */
  unitOverruled?: boolean;
  columns: StatementColumn[];
  rows: StatementRow[];
  problems: string[];
  /** What the page says about its basis (basis.ts), copied from the classification for the proof stage. */
  basisSignals?: BasisSignal[];
}

const KIND: Record<StatementType, Statement> = { income_statement: 'income', balance_sheet: 'balance', cash_flow: 'cash_flow' };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_DATE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:[a-z]{0,3}mber)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s*(\d{1,2})\b|\b(\d{1,2})\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:[a-z]{0,3}mber)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/iu;
/**
 * Header dates written short -- "30-Jun-23", "30 June 25", "30.06.2025" -- as "June 30, 2023", the
 * form the column rules read. A two-digit year is this century's. Only header and title text is
 * rewritten; figures never pass through here.
 */
const SHORT_MONTH_DATE = /\b(\d{1,2})[-\s./](jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?[-\s./,]*'?((?:19|20)\d{2}|\d{2})(?![\d,])/giu;
const NUMERIC_DATE = /\b(\d{1,2})[./-](\d{1,2})[./-]((?:19|20)\d{2})\b/gu;
/**
 * "Sep-30, 2024": the day joined to the month by a hyphen. Only with a four-digit year after it,
 * since "Jul-24" alone is as likely July 2024 as July 24.
 */
const HYPHEN_MONTH_DATE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)([a-z]*\.?)-(\d{1,2}),?\s*((?:19|20)\d{2})(?![\d,])/giu;
/** "March 31,2024", "SEPTEMBER 30 ,2024": the year glued to the day's comma, which the year pattern (no comma before) would not read. */
const GLUED_YEAR = /\b((?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*\d{1,2})\s*,((?:19|20)\d{2})(?![\d,])/giu;
/** "Sep, 30,2026", "June,30 2026": a comma between the month and its day. */
const COMMA_DAY = /\b((?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*)\.?\s*,\s*(\d{1,2})\s*,?\s*((?:19|20)\d{2})(?![\d,])/giu;
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * What the columns are dated against: the task's period (null when it was impossible, see
 * period.ts), whether the filing is annual when that cannot be read from the period, and the
 * financial year-end's month-day ("-06-30") from the balance sheet or the task's hint.
 */
export interface FilingPeriod {
  periodEnded: string | null;
  yearEndMonthDay?: string | null;
  /** The task's own year-end (C13), known before the balance sheet has given one. */
  fiscalYearEnd?: string | null;
  annual?: boolean;
}

/**
 * A header whose only date is a month and a two-digit number ("September-25"): the number is the year.
 * Left alone when the text prints any four-digit year, a day range ("January 01 to March 31") or more
 * than one such month, where the number may be a day, unless the two can only be years.
 */
function monthShortYear(text: string): string {
  if (/(?<![\d,.])(?:19|20)\d{2}(?![\d,.])/u.test(text) || /\bto\b/iu.test(text)) return text;
  const matches = [...text.matchAll(MONTH_SHORT_YEAR)];
  // "June-26   June-25", a line heading two columns: the same month a year apart, both hyphenated.
  const paired = matches.length === 2 && matches.every((match) => /-\d\d$/u.test(match[0])) && matches[0]![1]!.toLowerCase() === matches[1]![1]!.toLowerCase() && Math.abs(Number(matches[0]![3]) - Number(matches[1]![3])) === 1;
  if (matches.length !== 1 && !paired) return text;
  return text.replace(MONTH_SHORT_YEAR, (_whole, month: string, rest: string, year: string) => `${month}${rest} 20${year}`);
}

/** "2 0 2 6": a year letter-spaced by the print, every digit alone between single spaces. */
const SPACED_YEAR = /(?<![\d,.])([12]) ([09]) (\d) (\d)(?![\d,.])/gu;
/**
 * "September-25", "Jun 25" with nothing after: a month and a two-digit number is a year only when the
 * number cannot be a period's last day (28 to 31 are; "Sep-30" stays a day). Banks print interim columns this way.
 */
const MONTH_SHORT_YEAR = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)([a-z]*)\.?[-\s/]((?:0\d|1\d|2[0-7]))(?![\d,:])/giu;

export function expandShortDates(text: string): string {
  const expanded = text
    .replace(SPACED_YEAR, (whole, a: string, b: string, c: string, d: string) => (`${a}${b}` === '20' || `${a}${b}` === '19' ? `${a}${b}${c}${d}` : whole))
    .replace(HYPHEN_MONTH_DATE, (_whole, month: string, rest: string, day: string, year: string) => `${month}${rest} ${day}, ${year}`)
    .replace(COMMA_DAY, (_whole, month: string, day: string, year: string) => `${month} ${day}, ${year}`)
    .replace(GLUED_YEAR, (_whole, monthDay: string, year: string) => `${monthDay}, ${year}`)
    .replace(SHORT_MONTH_DATE, (whole, day: string, month: string, year: string) => {
      const index = MONTHS.indexOf(month.toLowerCase().slice(0, 3));
      if (index < 0 || Number(day) < 1 || Number(day) > 31) return whole;
      return `${MONTH_NAMES[index]} ${Number(day)}, ${year.length === 2 ? `20${year}` : year}`;
    })
    .replace(NUMERIC_DATE, (whole, day: string, month: string, year: string) => {
      const index = Number(month) - 1;
      if (index < 0 || index > 11 || Number(day) < 1 || Number(day) > 31) return whole;
      return `${MONTH_NAMES[index]} ${Number(day)}, ${year}`;
    });
  return monthShortYear(expanded);
}

/**
 * A header that prints its period as a month range: "April - June 2026", "Jan-Jun", "July 2025 to
 * June 2026", "Jul-2025 to Sep-2025" (C10). Banks print their interim profit and loss this way, with no "months ended".
 */
const MONTH_NAME = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
const MONTH_RANGE = new RegExp(`\\b${MONTH_NAME}(?:\\s*[,-]?\\s*(?:19|20)\\d{2})?\\s*(?:-|–|—|\\bto\\b)\\s*${MONTH_NAME}(?![a-z])`, 'iu');
/**
 * C10 with days: "July 1 to September 30", "January 01 to March 31, 2025", "October 01 to 31st
 * March". The end day may precede its month ("to 30,September").
 */
const DAY_RANGE = new RegExp(
  `\\b${MONTH_NAME}\\s*(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?\\s*(?:,?\\s*(?:19|20)\\d{2})?\\s*(?:-|–|—|\\bto\\b)\\s*(?:(\\d{1,2})(?:st|nd|rd|th)?\\s*,?\\s*${MONTH_NAME}|${MONTH_NAME}(?:\\s*(\\d{1,2})(?!\\d))?)(?![a-z])`,
  'iu',
);
/** A month and year with no day: "September 2024", "Sep, 2024", "Sep-2026". */
const MONTH_YEAR = new RegExp(`\\b${MONTH_NAME}\\s*[,-]?\\s*(?:19|20)\\d{2}(?![\\d,])`, 'iu');
const MONTH_BEFORE_YEAR = new RegExp(`\\b${MONTH_NAME}(?=\\s*[,-]?\\s*(?:19|20)\\d{2}(?![\\d,]))`, 'iu');
/** "Period ended": the year to date, with no length of its own (C12). */
const PERIOD_ENDED = /\bperiod\s+ended\b/iu;
const PERIOD_PHRASE = /\b(three|3)[-\s]months?\b|\bquarter\b|\b(six|6)[-\s]months?\b|\bhalf[-\s]?year|\b(nine|9)[-\s]months?\b|\b(twelve|12)[-\s]months?\b|\byear\s+ended\b/iu;
const NOTE_REF = /^\d{1,2}(?:\.\d{1,2}){0,2}(?:\s*[&,]\s*\d{1,2}(?:\.\d{1,2}){0,2})*$/u;
/** What OCR makes of a dash leader beside a figure: "1,427,959 —eeeee SS", "a 664,548", "~~ 116,807,873". No bracket, digit or real word; a dash before a figure can be its minus sign and is not one. */
const LEADER = '[\\s—–\\-_~|=:;.\'"ensacoENSCAO]{1,14}';
const BESIDE_LEADER = new RegExp(`^(?:[a-z~_|=]{1,3}\\s)?\\s*(\\(?\\d{1,3}(?:,\\d{3})+\\)?)(?:\\s${LEADER})?$`, 'u');
const FIGURE = /^\(?-?\d{1,3}(?:,\d{3})*(?:\.\d+)?\)?$|^\(?-?\d+(?:\.\d+)?\)?$/u;
const DASH = /^[-–—]+$/u;
const PERIOD_WINDOW_DAYS = 540;
const CONTINGENCIES = /^contingenc(?:y|ies) (?:and|&) commitments?$/iu;
/** Section headings printed in capitals, which a table model can fuse onto the row below them. */
const FUSED_HEADING =
  /^((?:NON[- ]?CURRENT |CURRENT )?(?:ASSETS|LIABILITIES)|EQUITY AND LIABILITIES|SHARE CAPITAL AND RESERVES|CAPITAL AND RESERVES|EQUITY|CASH FLOWS? (?:FROM|USED IN) (?:OPERATING|INVESTING|FINANCING) ACTIVITIES)\s+([A-Z][a-z].*)$/u;

/**
 * Builds one statement from the tables on its pages. On a page shared with another statement
 * (side by side), only the tables under this statement's title are used.
 *
 * `layoutText` gives a native page's `pdftotext -layout` text (null for a scanned page): rows the
 * table model fused or shifted are rebuilt from it (rule R4c, fused.ts).
 */
export function buildStatementTable(
  statement: SelectedStatement,
  pages: PageTables[],
  filing: FilingPeriod,
  layoutText: (page: number) => string | null = () => null,
): StatementTable {
  const kind = KIND[statement.statementType];
  const problems: string[] = [];
  const pieces: Array<{ page: PageTables; table: PageTable }> = [];
  for (const pageNumber of statement.pages) {
    const page = pages.find((item) => item.pageNumber === pageNumber);
    if (!page) continue;
    pieces.push(...tablesFor(statement, page).map((table) => ({ page, table })));
  }
  const pageTexts = statement.pages.flatMap((pageNumber) => pages.find((item) => item.pageNumber === pageNumber)?.texts ?? []);
  const titleExtra: string[] = [];
  let title = titleAbove(statement, pages, pieces);
  const methods = new Set(pieces.map((piece) => piece.page.method));
  const base: StatementTable = {
    statementType: statement.statementType,
    basis: statement.basis,
    pages: statement.pages,
    method: methods.size > 1 ? 'mixed' : ([...methods][0] ?? 'docling-pdf'),
    title,
    unitScale: 1,
    unitPrinted: false,
    columns: [],
    rows: [],
    problems,
    ...(statement.signals ? { basisSignals: statement.signals } : {}),
  };
  if (pieces.length === 0) {
    problems.push('no table found on the statement pages');
    return base;
  }

  // Each piece: a grid; its value columns; its rows. Pieces must agree on the number of value
  // columns to be one statement (a balance sheet split over two pages, or into two tables).
  const grids = pieces.map(({ page, table }) => ({ page, grid: toGrid(table) }));
  const layouts = grids.map(({ grid }) => columnLayout(grid));
  const valueCount = layouts[0]!.values.length;
  if (valueCount === 0) {
    problems.push('the table has no value columns');
    return base;
  }
  const headerTexts = Array.from({ length: valueCount }, () => '');
  const rows: StatementRow[] = [];
  let pending: string[] = [];
  for (const [index, { page, grid }] of grids.entries()) {
    const layout = layouts[index]!;
    if (layout.values.length !== valueCount) {
      problems.push(`table on p.${page.pageNumber} has ${layout.values.length} value columns, expected ${valueCount}; skipped`);
      continue;
    }
    let own = grid.valueHeaders(layout.values);
    if (!own.some((text) => YEAR.test(text))) {
      const above = headersAbove(page, pieces[index]!.table, valueCount);
      if (above) {
        own = own.map((text, position) => `${above.headers[position]} ${text}`.trim());
        problems.push(`column headers on p.${page.pageNumber} read from the ${above.source} printed above the table`);
      }
    }
    for (const [position, text] of own.entries()) {
      // A later table whose header prints another year for the column (a note's table on the
      // statement's page: "Sep, 2024 | Jun, 2024" under "Jul-Sep 2024 | Jul-Sep 2023") does not
      // date it: the year read last would win and shift the comparative a year.
      const printed: string[] = headerTexts[position]!.match(YEARS) ?? [];
      const conflicting = printed.length > 0 && (text.match(YEARS) ?? []).some((year) => !printed.includes(year));
      if (text && !conflicting && !headerTexts[position]!.includes(text)) headerTexts[position] = `${headerTexts[position]} ${text}`.trim();
    }
    // The label column's header cell is often the first heading ("ASSETS", "CASH FLOWS FROM
    // OPERATING ACTIVITIES").
    const labelHeader = grid.header(layout.label);
    // A dating line printed inside the table ("For the Year Ended December 31, 2025") belongs to
    // the title, not to the rows.
    const dating = /(?:for\s+the|as\s+(?:at|on))\s.*$/iu.exec(labelHeader)?.[0];
    if (dating && !titleExtra.includes(dating)) titleExtra.push(dating);
    const heading = labelHeader.replace(/(?:for\s+the|as\s+(?:at|on))\s.*$/iu, '').trim();
    if (heading && !/^note$/iu.test(heading)) pending.push(heading);
    for (const text of grid.leading(layout.label)) {
      const line = DATING_LINE.test(text) ? /(?:for\s+the|as\s+(?:at|on))\s.*$/iu.exec(text)?.[0] : undefined;
      if (line && !titleExtra.includes(clean(line))) titleExtra.push(clean(line));
      const rest = clean(line ? text.slice(0, text.length - line.length) : text);
      if (rest) pending.push(rest);
    }
    // Row ids are unique within the statement: a second table on the same page (the other half of
    // a side-by-side balance sheet, a statement Docling split in two) numbers its rows under its
    // own prefix, or the halves' rows would share ids and each other's checks.
    const before = grids.slice(0, index).filter((item) => item.page.pageNumber === page.pageNumber).length;
    const prefix = before ? `p${page.pageNumber}.t${before}` : `p${page.pageNumber}`;
    for (let r = grid.bodyStart; r < grid.rows; r++) {
      let label = clean(grid.cell(r, layout.label));
      let cells = layout.values.map((col) => clean(grid.cell(r, col)));
      // The sheet's grand total on the line of "Contingencies and commitments", which has no figure but
      // a dash of its own ("- 801,882,396", FPRM): an uncaptioned total under that heading.
      if (CONTINGENCIES.test(label) && cells.some((cell) => /\d,\d{3}/u.test(cell))) {
        pending.push(label);
        label = '';
        cells = cells.map((cell) => cell.replace(/^[-–—:.]+\s+(?=[\d(])/u, '').replace(/(?<=\d) (?=,\d{3})/gu, ''));
      }
      // "Total" alone names no side (FSWL): an uncaptioned total.
      if (kind === 'balance' && /^(?:grand )?total$/iu.test(label)) label = '';
      const note = layout.note === null ? null : clean(grid.cell(r, layout.note)) || null;
      const values = cells.map(parseFigure);
      // No figure anywhere on the row ("ASSETS   (Un-audited)   (Audited)"): a heading.
      if (values.every((value) => value === null) && cells.every((cell) => !/\d/u.test(cell))) {
        if (label) pending.push(label);
        continue;
      }
      // A heading fused onto the first row under it ("SHARE CAPITAL AND RESERVES Share capital").
      const fused = FUSED_HEADING.exec(label);
      if (fused && fused[2]) {
        pending.push(fused[1]!);
        label = fused[2];
      }
      rows.push({
        id: `${prefix}.r${r}`,
        page: page.pageNumber,
        label,
        cells,
        values,
        note: note && NOTE_REF.test(note.replace(/\s+/gu, ' ')) ? note : null,
        headings: pending,
        ocr: page.method === 'docling-ocr' || page.method === 'ocr-words',
      });
      pending = [];
    }
  }

  for (const row of rows) if (pages.find((page) => page.pageNumber === row.page)?.method === 'pdf-words') captionFromAbove(row, layoutText(row.page) ?? '');

  // R4c first: where the text layer settles a fused row, R4b and R4 have nothing to guess.
  const fromText = rebuildFromText(rows, layoutText);
  rows.splice(0, rows.length, ...fromText.rows);
  problems.push(...fromText.problems);
  for (const row of fromText.rebuilt) {
    const fused = FUSED_HEADING.exec(row.label);
    if (fused && fused[2]) {
      row.headings = [...row.headings, fused[1]!];
      row.label = fused[2];
    }
  }
  rows.splice(0, rows.length, ...settlePrintedLines(rows, fromText.rebuilt, layoutText));
  splitFusedRows(rows, (row) => row.ocr && layoutText(row.page) === null);
  mergeSplitRows(rows, fromText.rebuilt);
  const settled = settleCaptions(rows, layoutText);
  if (settled.length > 0) problems.push(`${settled.length} row(s) given the caption printed on their line (R10): ${settled.map((row) => row.label || '(no caption)').join('; ').slice(0, 200)}`);
  problems.push(...settleSlippedTotals(statement.statementType, rows));
  if (titleExtra.length > 0) title = `${title} ${titleExtra.join(' ')}`.trim();
  if (!monthDay(expandShortDates(title))) title = `${title} ${printedDatingLine(statement, layoutText) ?? ''}`.trim();
  // The unit ("Rupees in '000") is printed in the header, the title block, or a body cell of the
  // first row, depending on how the table was drawn.
  const cellTexts = grids.flatMap(({ grid }) => Array.from({ length: Math.min(grid.rows, 4) }, (_, r) => Array.from({ length: grid.cols }, (_, c) => grid.cell(r, c))).flat());
  // A bare "(Rupees)" counts only above the figures: on the page's text layer, else in the text over the first table.
  const firstTop = pieces[0]!.table.bbox[1];
  const firstPage = pieces[0]!.page;
  const layout = layoutText(firstPage.pageNumber);
  const above = layout ? linesAboveFigures(layout) : firstPage.texts.filter((text) => text.bbox[1] < firstTop).map((text) => text.text);
  const printed = printedUnit(headerTexts, title, [...pageTexts.map((text) => text.text), ...cellTexts], above);
  const proven = unitFromShareCapital(rows);
  if (proven && printed && proven !== printed) problems.push(`the page prints x${printed}, but its share capital line proves x${proven}`);
  const unitScale = proven ?? printed;
  const columns = describeColumns(headerTexts, title, kind, filing);
  return { ...base, title, unitScale: unitScale ?? 1, unitPrinted: unitScale !== null, columns, rows };
}

/**
 * Rule R13: figures printed a little below their caption ("Advance income tax" over 13,439,242, SNGP)
 * read as a heading and an uncaptioned total. A total never stands right under a heading, so the line
 * above is its caption, unless that line is a section's heading: grand totals do follow "CONTINGENCIES
 * AND COMMITMENTS". The text layer must print that line without a figure: figures the grid could not
 * place also leave a caption bare, and the total under it is not theirs.
 */
function captionFromAbove(row: StatementRow, layout: string): void {
  const above = row.headings.at(-1);
  if (row.label || !above || SECTION_HEADING.test(above.trim()) || /activities|contingenc|represented|adjustments|changes in|:$/iu.test(above)) return;
  const printed = layout.split('\n').map((line) => line.trim().split(/\s{2,}/u)).filter((cells) => cells.includes(above));
  if (printed.length !== 1 || /^[\d(-]/u.test(printed[0]![printed[0]!.indexOf(above) + 1] ?? '')) return;
  row.label = above;
  row.headings = row.headings.slice(0, -1);
}

/**
 * Rule R8: "Total assets" or "Total liabilities" beside the current items' subtotal, with the total
 * itself uncaptioned on the next row (a caption set a little above its figures: GGL's assets, OGDC's
 * liabilities). Moved down only where the arithmetic settles it in every column: the uncaptioned
 * row is this row plus the uncaptioned non-current subtotal above. A subtotal under another heading
 * is not it: total liabilities plus equity is the grand total below them. Left alone, the current
 * subtotal went out as the company's total.
 */
export function settleSlippedTotals(kind: SelectedStatement['statementType'], rows: StatementRow[]): string[] {
  return kind === 'balance_sheet' ? [...['assets', 'liabilities'].flatMap((side) => settleSlippedTotal(side, rows)), ...settleSlippedEquity(rows), ...settleGrandTotal(rows)] : [];
}

/**
 * Rule R8 for equity: AHL sets "Total equity" beside the unappropriated profits, whose own caption is
 * the figureless line above it. The uncaptioned next row is the total when it is this row plus one
 * earlier line in every column.
 */
function settleSlippedEquity(rows: StatementRow[]): string[] {
  const at = rows.findIndex((row) => normalizeLabel(row.label) === 'total equity');
  const [captioned, next] = [rows[at], rows[at + 1]];
  if (!captioned || !next || next.label || next.page !== captioned.page) return [];
  const adds = (other: StatementRow) => captioned.values.every((value, index) => value !== null && !!other.values[index] && next.values[index] != null && Math.abs(value + other.values[index]! - next.values[index]!) <= 1);
  if (!rows.slice(0, at).some(adds)) return [];
  next.label = captioned.label;
  captioned.label = captioned.headings.at(-1) ?? '';
  captioned.headings = captioned.headings.slice(0, -1);
  return ['"Total equity" was printed beside its last part; moved to the total below it (R8)'];
}

/**
 * Rule R16: total assets tell which line closes the claims side when its caption does not. DADX's
 * "Total equity and liabilities" is read beside the current liabilities' subtotal, with the grand
 * total uncaptioned on the next row; PINL captions the grand total "Total liabilities".
 */
function settleGrandTotal(rows: StatementRow[]): string[] {
  const find = (caption: RegExp) => rows.findIndex((row) => caption.test(normalizeLabel(row.label)));
  const assets = rows[find(/^total assets$/u)];
  if (!assets) return [];
  const at = find(/^total equity and liabilities$/u);
  const [captioned, next] = [rows[at], rows[at + 1]];
  if (captioned && next && !next.label && next.page === captioned.page && sameTotals(next, assets) && !sameTotals(captioned, assets)) {
    next.label = captioned.label;
    captioned.label = '';
    return ['"Total equity and liabilities" was printed beside a subtotal; moved to the total below it (R16)'];
  }
  const misnamed = rows[find(/^total liabilities$/u)];
  if (at < 0 && misnamed && sameTotals(misnamed, assets)) {
    misnamed.label = '';
    return ['"Total liabilities" is the total of equity and liabilities: it equals total assets (R16)'];
  }
  return [];
}

function settleSlippedTotal(side: string, rows: StatementRow[]): string[] {
  const at = rows.findIndex((row) => row.label.trim().toLowerCase().replace(/\s+/gu, ' ') === `total ${side}`);
  const [captioned, next] = [rows[at], rows[at + 1]];
  if (!captioned || !next || next.label || next.page !== captioned.page) return [];
  const adds = (other: StatementRow) =>
    captioned.values.some((value) => value) &&
    captioned.values.every((value, index) => value !== null && other.values[index] != null && next.values[index] != null && Math.abs(value + other.values[index]! - next.values[index]!) <= 1);
  const placed = placeRows(rows);
  const nonCurrent = (row: StatementRow) => (placed.get(row.id)?.under ?? `non_current_${side}`) === `non_current_${side}`;
  if (!rows.slice(0, at).some((row) => !row.label && nonCurrent(row) && adds(row))) return [];
  next.label = captioned.label;
  captioned.label = '';
  return [`"Total ${side}" was printed beside the current ${side} subtotal; moved to the total below it (R8)`];
}

/**
 * Rule R4b: printed lines that the table model fused into one row, each cell holding every line's
 * figures ("Lease rentals paid Net cash used in financing activities" | "(29,656) (2,767,428)"),
 * split from the row itself, where rule R4c could not read the lines from a text layer:
 *
 * - on any page, two lines when every value cell holds exactly two figures (or dashes) and the
 *   second caption starts a total ("Net cash ...", "Net increase ...", "Cash and cash equivalents
 *   ...", "Total ...");
 * - on a page read by OCR with no text layer (a scanned page), k lines (two to four) when every
 *   value cell holds exactly k figures and the caption has exactly k - 1 places where a new
 *   caption can start: a word with a capital letter after a word that neither connects ("of",
 *   "and", "from", ...) nor ends in a comma, dash or slash. "Stores, spares and loose tools
 *   Contract costs" splits once; "Property, Plant and Equipment Long term deposits" has two such
 *   places and is left alone, as is a caption with fewer places than lines (an uncaptioned total
 *   among them).
 *
 * The figures keep the order the table model read them in, top line first. That order is only as
 * good as the table model's: on ASHT-261320 p.27 it filed the 2024 column's figures a row out of
 * place, and the split gave "Contract costs" the next line's 2024 figure. So the rows still have to
 * pass the arithmetic checks, and V6 withholds what no relation confirms (as it did there).
 */
function splitFusedRows(rows: StatementRow[], scanned: (row: StatementRow) => boolean): void {
  const second = /^(.+?)\s+((?:net\s+(?:cash|increase|decrease|\(?(?:increase|decrease)\)?|foreign)|cash\s+and\s+cash\s+equivalents|total)\b.*)$/iu;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const parts = row.cells.map((cell) => cell.split(/\s+/u).filter(Boolean));
    const k = parts[0]?.length ?? 0;
    if (k < 2 || !parts.every((tokens) => tokens.length === k && tokens.every((token) => parseFigure(token) !== null))) continue;
    const total = k === 2 ? second.exec(row.label) : null;
    // "TOTAL ASSETS | 8,648,689 18,812,831": the subtotal above it, which has no caption, and the grand total.
    const grand = k === 2 && /^total (?:assets|(?:equity|capital) and liabilities)\b/iu.test(row.label) && parts.every(([upper, lower]) => parseFigure(lower!)! > parseFigure(upper!)!);
    const captions = grand ? ['', row.label] : total ? [total[1]!, total[2]!] : scanned(row) && k <= 4 ? captionsOf(row.label, k) : null;
    if (!captions) continue;
    const split = captions.map((label, j): StatementRow => {
      const cells = parts.map((tokens) => tokens[j]!);
      return j === 0 ? { ...row, label, cells, values: cells.map(parseFigure) } : { ...row, id: `${row.id}${String.fromCharCode(97 + j)}`, label, cells, values: cells.map(parseFigure), note: null, headings: [] };
    });
    rows.splice(i, 1, ...split);
    i += split.length - 1;
  }
}

const CONNECTING = /^(?:of|and|the|in|at|for|from|to|on|by|with|due|&|-|\/|less|including|excluding)$/iu;

/** A caption cut into exactly `k` captions where new ones can start (rule R4b); null when that is not exactly k - 1 places. */
function captionsOf(label: string, k: number): string[] | null {
  const list = label.split(/\s+/u).filter(Boolean);
  const starts: number[] = [];
  for (let i = 1; i < list.length; i++) {
    const previous = list[i - 1]!;
    if (/^\(?[A-Z][a-z]/u.test(list[i]!) && !CONNECTING.test(previous) && !/[,\-/&]$/u.test(previous)) starts.push(i);
  }
  if (starts.length !== k - 1) return null;
  const bounds = [0, ...starts, list.length];
  return bounds.slice(0, -1).map((from, j) => list.slice(from, bounds[j + 1]).join(' '));
}

/**
 * Rule R4 for table grids: one printed line that the table model split into two rows, each with
 * part of the label and part of the figures ("NET" + "FOREIGN EXCHANGE DIFFERENCES"). Merged only
 * when the two rows' figure cells do not overlap and together fill every column, and the first
 * label is a fragment (at most two words, or ending in a connecting word). The merged row still
 * has to pass the arithmetic checks. Rows rule R4c rebuilt from it are left alone.
 */
function mergeSplitRows(rows: StatementRow[], printed: Set<StatementRow>): void {
  for (let i = 0; i + 1 < rows.length; i++) {
    const [first, second] = [rows[i]!, rows[i + 1]!];
    if (first.page !== second.page || second.headings.length > 0) continue;
    // Rows rebuilt from the text layer (R4c) are printed lines as printed: never merged.
    if (printed.has(first) || printed.has(second)) continue;
    const words = first.label.split(/\s+/u);
    const fragment = words.length <= 2 || /\b(?:of|the|and|in|at|for|from|to|on|by)$/iu.test(first.label);
    const complementary = first.cells.every((cell, index) => (cell === '') !== (second.cells[index] === ''));
    if (!complementary || !fragment || !first.label || !second.label) continue;
    first.label = `${first.label} ${second.label}`.trim();
    first.cells = first.cells.map((cell, index) => cell || second.cells[index]!);
    first.values = first.cells.map(parseFigure);
    first.note = first.note ?? second.note;
    rows.splice(i + 1, 1);
  }
}

/**
 * The statement's title block: the headings and lines printed above its table, in the same
 * horizontal band -- not whatever else shares the page (the end of an auditor's report on the
 * other half of a spread).
 */
function titleAbove(statement: SelectedStatement, pages: PageTables[], pieces: Array<{ page: PageTables; table: PageTable }>): string {
  const first = pieces[0];
  const kinds = new Set(['section_header', 'title', 'text', 'page_header']);
  if (!first) {
    const page = pages.find((item) => item.pageNumber === statement.pages[0]);
    return (page?.texts ?? []).filter((text) => kinds.has(text.label)).slice(0, 6).map((text) => text.text).join(' ');
  }
  const [left, top, right] = first.table.bbox;
  return first.page.texts
    .filter((text) => kinds.has(text.label) && text.bbox[1] < top && text.bbox[2] > left && text.bbox[0] < right)
    .slice(-6)
    .map((text) => text.text)
    .join(' ');
}

/**
 * Rule C20: a title the table model returned without its dating line ("AS AT JUNE 30, 2026" left out of
 * the page's texts) takes it from the text layer: the lines above the first figures, in the statement's
 * own half of a spread. Only when they date the statement one way.
 */
function printedDatingLine(statement: SelectedStatement, layoutText: (page: number) => string | null): string | null {
  const [from, to] = statement.columns ?? [0, Number.POSITIVE_INFINITY];
  const found = linesAboveFigures(layoutText(statement.pages[0]!) ?? '')
    .map((line) => clean(line.slice(from, to)))
    .filter((line) => DATING_LINE.test(expandShortDates(line)) && monthDay(expandShortDates(line)));
  return new Set(found.map((line) => monthDay(expandShortDates(line)))).size === 1 ? found[0]! : null;
}

/**
 * Rule C11: column headers the table model left outside the grid, read from what the page prints
 * directly above the table, only when no value column's own header prints a year:
 *
 * - a header-only table just above it with one column per value column ("Nine Months Ended" |
 *   "Quarter Ended" over "March 31, 2026 | March 31, 2025 | ..."), read column by column;
 * - otherwise the text lines above it. A line printing one year (or one date, or one length) per
 *   value column gives them to the columns left to right, as a header row reads. A line printing
 *   one of them, set over some of the columns ("Six months ended December 31," spanning two
 *   years), gives it to the columns it spans, measured against the lowest line that prints each
 *   column's year as a separate piece of text. A line printing fewer lengths than columns ("Nine
 *   months ended  Three months ended" over four) gives each to an equal run of columns, only when
 *   the dates below repeat with every run. Anything else is ignored.
 *
 * Every column must get exactly one year and at most one date and one length, or nothing is
 * used. The statement's title and dating line, which start left of the value columns, are not
 * column headers.
 */
function headersAbove(page: PageTables, table: PageTable, count: number): { headers: string[]; source: string } | null {
  if (count < 2) return null;
  const [left, top, right] = table.bbox;
  const fromTable = headerTableAbove(page, table, count);
  if (fromTable) return { headers: fromTable, source: 'header table' };
  const texts = page.texts.filter((text) => text.bbox[1] < top && text.bbox[3] <= top + 8 && text.bbox[2] > left && text.bbox[0] < right);
  const units = texts.map((text) => ({ text, units: datingUnits(text.text) }));
  // Anchors: the lowest line printing exactly one year per column, each as its own piece of text.
  const singles = units.filter((item) => item.units.year.length === 1).sort((a, b) => b.text.bbox[1] - a.text.bbox[1]);
  let anchors: number[] | null = null;
  for (const item of singles) {
    const line = singles.filter((other) => other.text.bbox[1] < item.text.bbox[3] && other.text.bbox[3] > item.text.bbox[1]);
    if (line.length === count) {
      anchors = line.map((other) => (other.text.bbox[0] + other.text.bbox[2]) / 2).sort((a, b) => a - b);
      break;
    }
  }
  const spacing = anchors ? Math.min(...anchors.slice(1).map((x, i) => x - anchors![i]!)) : 0;
  if (anchors && spacing <= 0) return null;
  // Header text for the value columns starts no further left than one column before the first.
  const limit = anchors ? anchors[0]! - spacing : left + (right - left) * 0.4;
  // "Note  30-Jun-25  30-Jun-24 ..." read as one line: a header row, though it starts at the note column.
  const dateRow = (item: (typeof units)[number]) => /^notes?\s/iu.test(item.text.text) && item.units.year.length === count;
  const dateRows = new Set(units.filter(dateRow).map((item) => item.text));
  // Lines above a line that runs from the left into the value columns (the title) are not
  // headers. The note column's "Note", just left of the values, is not such a line.
  const ceiling = Math.max(
    -Infinity,
    ...texts.filter((text) => !dateRows.has(text) && text.bbox[0] < limit && text.bbox[2] > limit + spacing / 2 && !HEADER_WORDS.test(text.text.trim())).map((text) => text.bbox[3]),
    ...page.tables.filter((other) => other !== table && other.bbox[3] <= top && other.bbox[2] > left && other.bbox[0] < right).map((other) => other.bbox[3]),
  );
  const parts = Array.from({ length: count }, () => ({ year: [] as string[], date: [] as string[], phrase: [] as string[], order: [] as string[] }));
  const band = units.filter(({ text }) => (text.bbox[0] >= limit || dateRows.has(text)) && text.bbox[1] >= ceiling).sort((a, b) => a.text.bbox[1] - b.text.bbox[1] || a.text.bbox[0] - b.text.bbox[0]);
  for (const { text, units: found } of band) {
    const tolerance = spacing / 4;
    const covered = anchors ? anchors.map((x, i) => ({ x, i })).filter(({ x }) => x >= text.bbox[0] - tolerance && x <= text.bbox[2] + tolerance).map(({ i }) => i) : [];
    for (const kind of ['phrase', 'date', 'year'] as const) {
      const list = found[kind];
      let targets: number[][] = [];
      if (list.length === count) targets = list.map((_, i) => [i]);
      else if (list.length === 1 && covered.length > 0) targets = [covered];
      else if (list.length > 1 && list.length === covered.length) targets = covered.map((i) => [i]);
      targets.forEach((columns, i) => {
        for (const column of columns) {
          parts[column]![kind].push(list[i]!);
          parts[column]!.order.push(list[i]!);
        }
      });
    }
  }
  const dated = parts.map((part) => [...part.year, ...part.date].join(' '));
  for (const { units: { phrase } } of band) {
    const run = count / phrase.length;
    if (phrase.length < 2 || run < 2 || !Number.isInteger(run) || parts.some((part) => part.phrase.length > 0)) continue;
    if (new Set(dated.slice(0, run)).size !== run || !dated.every((date, i) => date !== '' && date === dated[i % run])) continue;
    parts.forEach((part, i) => {
      part.phrase.push(phrase[Math.floor(i / run)]!);
      part.order.unshift(phrase[Math.floor(i / run)]!);
    });
  }
  if (!parts.every((part) => part.year.length === 1 && new Set(part.date).size <= 1 && new Set(part.phrase).size <= 1)) return null;
  return { headers: parts.map((part) => [...new Set(part.order)].join(' ')), source: 'lines' };
}

/** A line's years, dates (a month range counts as one) and printed lengths, in reading order. */
function datingUnits(raw: string): { year: string[]; date: string[]; phrase: string[] } {
  let text = expandShortDates(raw);
  const dates: Array<{ at: number; text: string }> = [];
  // Ranges first, so "July 1 to September 30" is one date, not two; a month before a year
  // ("September 2024") is a date, and its year stays a year.
  for (const source of [DAY_RANGE.source, MONTH_RANGE.source, MONTH_DATE.source, MONTH_BEFORE_YEAR.source]) {
    for (const match of [...text.matchAll(new RegExp(source, 'giu'))]) {
      dates.push({ at: match.index, text: match[0].trim() });
      text = text.slice(0, match.index) + ' '.repeat(match[0].length) + text.slice(match.index + match[0].length);
    }
  }
  return {
    year: [...text.matchAll(YEARS)].map((match) => match[0]),
    date: dates.sort((a, b) => a.at - b.at).map((item) => item.text),
    phrase: [...text.matchAll(new RegExp(PERIOD_PHRASE.source, 'giu'))].map((match) => match[0]),
  };
}

/**
 * C11's header table: a table of header wording alone (dates, years, lengths, audit notes, the
 * unit), at most a couple of lines tall, ending where the statement's table starts and inside its
 * width, with one column per value column.
 */
function headerTableAbove(page: PageTables, table: PageTable, count: number): string[] | null {
  const [left, top, right] = table.bbox;
  const candidates = page.tables.filter((other) =>
    other !== table && other.rows < 3 && other.cols === count && other.bbox[3] <= top + 8 && other.bbox[3] >= top - 30 && other.bbox[0] >= left - 4 && other.bbox[2] <= right + 4);
  if (candidates.length !== 1) return null;
  const header = candidates[0]!;
  if (!header.cells.every((cell) => !cell.text.trim() || isHeaderOnly(cell.text))) return null;
  const grid = toGrid({ ...header, cells: header.cells.map((cell) => ({ ...cell, columnHeader: true })) });
  const texts = grid.valueHeaders(Array.from({ length: count }, (_, col) => col));
  return texts.every((text) => YEAR.test(text)) ? texts : null;
}

function isHeaderOnly(raw: string): boolean {
  const text = expandShortDates(raw.trim()).replace(new RegExp(`(?:for\\s+the\\s+)?(?:${PERIOD_PHRASE.source})(?:\\s+period)?(?:\\s+ended)?`, 'giu'), ' ').replace(/\s+/gu, ' ').trim();
  return !text || HEADER_WORDS.test(text) || HEADER_SEQUENCE.test(text);
}

/** The tables of a page that belong to this statement: all of them, or on a shared page those under its title. */
function tablesFor(statement: SelectedStatement, page: PageTables): PageTable[] {
  const usable = page.tables.filter((table) => table.rows >= 3 && table.cols >= 2).map(undoubleCells).flatMap(splitSideBySide);
  if (!statement.columns || usable.length <= 1) return usable;
  // Side by side: the statement's share of the page width, from the layout-text columns.
  const [start, end] = statement.columns;
  const left = start === 0 ? 0 : page.width / 2;
  const right = end >= 10_000 ? page.width : page.width / 2;
  return usable.filter((table) => {
    const centre = (table.bbox[0] + table.bbox[2]) / 2;
    return centre >= left && centre <= right;
  });
}

/** A cell's text printed twice in a row: "Profit before taxation Profit before taxation", "(965,823) (965,823)". */
function repeatedHalf(text: string): string | null {
  const words = clean(text).split(' ');
  if (words.length < 2 || words.length % 2 !== 0) return null;
  const half = words.length / 2;
  return words.slice(0, half).join(' ') === words.slice(half).join(' ') ? words.slice(0, half).join(' ') : null;
}

/**
 * Some filings' text layer holds every glyph twice, and Docling then reads each cell as its text
 * twice. Such a cell is collapsed only when the whole table does it, captions included: a caption
 * never repeats itself, whereas two figures that happen to be equal ("- -", two columns fused into
 * one cell) are a real reading that splitFusedRows handles.
 */
export function undoubleCells(table: PageTable): PageTable {
  const filled = table.cells.filter((cell) => clean(cell.text) !== '');
  const doubled = filled.filter((cell) => repeatedHalf(cell.text) !== null);
  const captions = doubled.filter((cell) => /[a-z]{3}/iu.test(cell.text));
  const allCaptions = filled.filter((cell) => /[a-z]{3}/iu.test(cell.text));
  if (filled.length < 6 || captions.length < 3 || captions.length < allCaptions.length * 0.9 || doubled.length < filled.length * 0.8) return table;
  return { ...table, cells: table.cells.map((cell) => { const once = repeatedHalf(cell.text); return once === null ? cell : { ...cell, text: once }; }) };
}

/**
 * A balance sheet printed in two halves side by side (EQUITY & LIABILITIES | Note | 2023 | 2022 ||
 * ASSETS | Note | 2023 | 2022) that the table model read as one table: two label columns, each
 * followed by its own figures. Split at the second label column into two tables, the assets half
 * first, as a balance sheet reads top to bottom. Anything else is returned as it is.
 */
export function splitSideBySide(table: PageTable): PageTable[] {
  const texts = new Array<number>(table.cols).fill(0);
  const figures = new Array<number>(table.cols).fill(0);
  for (const cell of table.cells) {
    const text = clean(cell.text);
    if (!text || cell.columnHeader) continue;
    if (parseFigure(text) !== null) figures[cell.col] = (figures[cell.col] ?? 0) + 1;
    else if (!NOTE_REF.test(text) && /[a-z]{3}/iu.test(text)) texts[cell.col] = (texts[cell.col] ?? 0) + 1;
  }
  const labelColumns = texts.map((count, col) => ({ count, col })).filter(({ count }) => count >= Math.max(3, table.rows * 0.25)).map(({ col }) => col);
  if (labelColumns.length !== 2) return [table];
  const [first, split] = labelColumns as [number, number];
  const between = figures.slice(first + 1, split).filter((count) => count >= 3).length;
  const after = figures.slice(split + 1).filter((count) => count >= 3).length;
  if (between === 0 || between !== after) return [table];
  const width = table.bbox[2] - table.bbox[0];
  const at = table.bbox[0] + (width * split) / table.cols;
  const left: PageTable = { bbox: [table.bbox[0], table.bbox[1], at, table.bbox[3]], rows: table.rows, cols: split, cells: table.cells.filter((cell) => cell.col < split).map((cell) => ({ ...cell, colSpan: Math.min(cell.colSpan, split - cell.col) })) };
  const right: PageTable = { bbox: [at, table.bbox[1], table.bbox[2], table.bbox[3]], rows: table.rows, cols: table.cols - split, cells: table.cells.filter((cell) => cell.col >= split).map((cell) => ({ ...cell, col: cell.col - split })) };
  const words = (half: PageTable) => half.cells.map((cell) => cell.text.toLowerCase()).join(' ');
  const assetsFirst = /\bassets\b/u.test(words(right)) && !/\bliabilit/u.test(words(right)) && /\bliabilit|\bequity\b/u.test(words(left));
  return assetsFirst ? [right, left] : [left, right];
}

export interface Grid {
  rows: number;
  cols: number;
  bodyStart: number;
  cell(row: number, col: number): string;
  header(col: number): string;
  /**
   * Header text per value column. A header cell spanning several value columns that prints one
   * year per column ("2024 2024 --- Rupees in '000 ---") gives its years, in order, to the columns
   * under it that print no year of their own.
   */
  valueHeaders(cols: number[]): string[];
  /** Non-header text above the body in a column, in reading order: headings beside the column headers. */
  leading(col: number): string[];
}

/** A dense view of Docling's cells; header rows are the leading rows made only of column headers. */
export function toGrid(table: PageTable): Grid {
  const matrix: string[][] = Array.from({ length: table.rows }, () => Array.from({ length: table.cols }, () => ''));
  const headerCells: Array<{ col: number; colSpan: number; row: number; text: string }> = [];
  const headerRow = new Array<boolean>(table.rows).fill(true);
  const filled = new Array<boolean>(table.rows).fill(false);
  const headerCount = new Array<number>(table.rows).fill(0);
  // Non-header text in a row, by column: a heading beside the column headers ("ASSETS | Note | 2018").
  const other: Array<Array<{ col: number; text: string }>> = Array.from({ length: table.rows }, () => []);
  for (const cell of table.cells) {
    if (cell.row >= table.rows || cell.col >= table.cols) continue;
    matrix[cell.row]![cell.col] = cell.text;
    if (cell.text.trim()) filled[cell.row] = true;
    // A cell the table model did not flag can still be header wording ("Note", "'000'-----"); and
    // a flagged cell holding a grouped figure ("515,544,318") is the first body row, not a header.
    if ((cell.columnHeader && !GROUPED_FIGURE.test(cell.text.trim())) || HEADER_WORDS.test(cell.text.trim()) || HEADER_WORDS.test(expandShortDates(cell.text.trim())) || HEADER_SEQUENCE.test(expandShortDates(cell.text.trim()))) {
      headerCells.push({ col: cell.col, colSpan: cell.colSpan, row: cell.row, text: expandShortDates(cell.text) });
      headerCount[cell.row]!++;
    } else if (cell.text.trim()) other[cell.row]!.push({ col: cell.col, text: cell.text.trim() });
  }
  // A row is a header row when all its text is header wording, or when it carries column headers
  // and only one other cell, a heading with no digits (OCR'd tables rarely flag that cell).
  for (let r = 0; r < table.rows; r++) {
    const rest = other[r]!;
    // The one other cell may be the statement's title and dating line ("BALANCE SHEET AS AT
    // DECEMBER 31, 2023") that the table model put in the label column's header cell.
    headerRow[r] = rest.length === 0 || (headerCount[r]! > 0 && rest.length === 1 && (!/\d/u.test(rest[0]!.text) || DATING_LINE.test(rest[0]!.text) || UNIT_CELL.test(rest[0]!.text)));
  }
  // The statement's title in a row of its own above the row of dates (GCWL).
  if (headerCount[0] === 0 && other[0]?.length === 1 && !/\d/u.test(other[0][0]!.text) && headerRow[1] && headerCount[1]! > 1) headerRow[0] = true;
  let bodyStart = 0;
  while (bodyStart < table.rows && (headerRow[bodyStart] || !filled[bodyStart])) bodyStart++;
  const leading = (col: number): string[] =>
    other.slice(0, bodyStart).flatMap((cells) => cells.filter((cell) => cell.col === col).map((cell) => cell.text));
  const header = (col: number): string =>
    headerCells
      .filter((cell) => cell.row < bodyStart && cell.col <= col && col < cell.col + Math.max(1, cell.colSpan))
      .sort((a, b) => a.row - b.row)
      .map((cell) => cell.text.trim())
      .filter(Boolean)
      .join(' ');
  const valueHeaders = (cols: number[]): string[] => {
    const own = cols.map((col) =>
      headerCells
        .filter((cell) => cell.row < bodyStart && cell.col === col && Math.max(1, cell.colSpan) === 1)
        .sort((a, b) => a.row - b.row)
        .map((cell) => cell.text.trim())
        .filter(Boolean)
        .join(' '),
    );
    const extra = cols.map(() => [] as string[]);
    for (const cell of headerCells.filter((item) => item.row < bodyStart).sort((a, b) => a.row - b.row)) {
      const spanned = cols.map((col, index) => ({ col, index })).filter(({ col }) => cell.col <= col && col < cell.col + Math.max(1, cell.colSpan));
      if (spanned.length === 0 || (spanned.length === 1 && Math.max(1, cell.colSpan) === 1 && spanned[0]!.col === cell.col)) continue;
      const years = [...cell.text.matchAll(/(?<![\d,.])((?:19|20)\d{2})(?![\d,.])/gu)].map((match) => match[1]!);
      const rest = cell.text.replace(/(?<![\d,.])(?:19|20)\d{2}(?![\d,.])/gu, ' ').replace(/\s+/gu, ' ').trim();
      const lacking = spanned.filter(({ index }) => !YEAR.test(own[index]!) && !extra[index]!.some((text) => YEAR.test(text)));
      if (years.length > 0 && years.length === lacking.length) {
        lacking.forEach(({ index }, position) => extra[index]!.push(years[position]!));
        for (const { index } of spanned) if (rest) extra[index]!.push(rest);
      } else for (const { index } of spanned) extra[index]!.push(cell.text.trim());
    }
    const texts = cols.map((_, index) => [...extra[index]!.filter((text) => !YEAR.test(text)), own[index]!, ...extra[index]!.filter((text) => YEAR.test(text))].filter(Boolean).join(' ').trim());
    // A table model can put every year in one column's cell ("March 31, March 2025 2024" / "31,").
    // When some column has no year and the header prints exactly one year per column, the years
    // are the columns' in reading order.
    const yearsOf = (text: string) => [...text.matchAll(/(?<![\d,.])((?:19|20)\d{2})(?![\d,.])/gu)].map((match) => match[1]!);
    if (texts.some((text) => !YEAR.test(text))) {
      const all = texts.flatMap(yearsOf);
      if (all.length === cols.length) return texts.map((text, index) => `${text.replace(/(?<![\d,.])(?:19|20)\d{2}(?![\d,.])/gu, ' ').replace(/\s+/gu, ' ').trim()} ${all[index]}`.trim());
    }
    return texts;
  };
  return { rows: table.rows, cols: table.cols, bodyStart, cell: (row, col) => matrix[row]?.[col] ?? '', header, leading, valueHeaders };
}

/** "(Rupees in '000')" beside the years, unflagged (CRTM): the years would be read as the first line's figures. */
const UNIT_CELL = /^\W*(?:rupees|rs|pkr)\W+in\W+(?:0{3}|thousands?|millions?)\W*$/iu;
const YEAR = /(?<![\d,.])(?:19|20)\d{2}(?![\d,.])/u;
const GROUPED_FIGURE = /^\(?-?\d{1,3}(?:,\d{3})+(?:\.\d+)?\)?$/u;
const YEARS = /(?<![\d,.])(?:19|20)\d{2}(?![\d,.])/gu;
/** Header wording: note, unit, audit status, dates and years -- never a caption or a figure. */
const HEADER_WORDS =
  /^(?:(?:for\s+the|as\s+(?:at|on))\s.*|notes?|\(?(?:un-?)?audited\)?|\(?restated\)?|[-–—_ ]*(?:rupees|rs\.?|pkr)?[^a-z\d]*(?:in\s+)?['‘’`]?\s*000['‘’`]?[-–—_ ]*|[-–—_ ]*(?:rupees|rs\.?)(?:\s+in\s+(?:thousands?|millions?))?[-–—_ ]*|(?:(?:19|20)\d{2}\s*)+|[a-z]+\s+\d{1,2},?(?:\s+(?:19|20)\d{2})?)$/iu;

/** A statement's dating line, ending in its year: "... FOR THE QUARTER ENDED SEP 30, 2024", "... AS AT DECEMBER 31, 2023". */
const DATING_LINE = /\b(?:for\s+the\b.*\bended|as\s+(?:at|on))\b.*(?:19|20)\d{2}\W*$/iu;
/**
 * A header cell made only of header words around a date: "(Audited) June 30, 2025 Rupees",
 * "Unaudited December 31, 2023 Note Rupees", "March 31, 2023 Rupees". Without this a header row
 * whose date cells also print the currency was read as a body row, and its dates were lost.
 */
const HEADER_TOKEN = `(?:\\(?\\s*(?:notes?|(?:un-?)?audited|restated|rupees|rs\\.?|pkr)\\s*\\)?|${MONTH_NAME}\\s+\\d{1,2},?\\s+(?:19|20)\\d{2}|${MONTH_NAME}(?:,?\\s+|-)(?:19|20)\\d{2}|(?:19|20)\\d{2}|to\\b)`;
const HEADER_SEQUENCE = new RegExp(`^(?:${HEADER_TOKEN}[\\s,]*)+$`, 'iu');

/** Which grid column holds labels, which the note references, which values. */
export function columnLayout(grid: Grid): { label: number; note: number | null; values: number[] } {
  // The table model can return a table with no columns at all.
  if (grid.cols === 0) return { label: 0, note: null, values: [] };
  const stats = Array.from({ length: grid.cols }, (_, col) => {
    let figures = 0;
    let notes = 0;
    let text = 0;
    for (let r = grid.bodyStart; r < grid.rows; r++) {
      const cell = clean(grid.cell(r, col));
      if (!cell) continue;
      if (NOTE_REF.test(cell) && !cell.includes(',')) notes++;
      else if (parseFigure(cell) !== null) figures++;
      else text++;
    }
    return { col, figures, notes, text, header: grid.header(col) };
  });
  const label = stats.reduce((best, item) => (item.text > best.text ? item : best), stats[0]!).col;
  const note =
    stats.find((item) => item.col !== label && (/^note\b/iu.test(item.header) || (item.notes > 0 && item.figures <= item.notes / 3)))?.col ?? null;
  const values = stats.filter((item) => item.col !== label && item.col !== note && item.figures > 0 && item.figures >= item.text).map((item) => item.col);
  return { label, note, values };
}

/**
 * Period of each value column (rules C1-C7): the year printed in its header; the month and day from
 * its header, else the title; the length from its header's phrase ("Nine months ended",
 * "Quarter ended"), else the title's ("For the year ended"), else the months since the financial
 * year-end (C7). Columns that cannot be dated, or that duplicate another, are not kept.
 */
export function describeColumns(
  headers: string[],
  title: string,
  kind: Statement,
  filing: FilingPeriod,
): StatementColumn[] {
  title = expandShortDates(title);
  headers = headers.map(expandShortDates);
  headers = undatedPair(headers, title, kind, filing) ?? yearlessPair(headers, title, kind, filing) ?? headers;
  const titleDate = monthDay(title);
  const titlePhrase = PERIOD_PHRASE.exec(title);
  const titleMonths = titlePhrase && /year\s+ended/iu.test(titlePhrase[0]) && !/quarter|months|half/iu.test(title) ? 12 : null;
  const titleLength = titlePeriodLength(title);
  // C9: when any header prints its own period phrase, the others' lengths are not guessed from
  // the title or the year-end: a half-year filing that also prints the quarter would otherwise
  // date the quarter's columns as six months.
  const phrased = headers.some((header) => periodPhrases(header).size > 0 || monthRange(header) !== null);
  const columns: StatementColumn[] = headers.map((header, index) => {
    const years = [...header.matchAll(/(?<![\d,.])((?:19|20)\d{2})(?![\d,.])/gu)].map((match) => match[1]!);
    const year = years.at(-1) ?? null;
    // C8: an annual filing's column that prints only its year ends at the financial year-end.
    const annualFiling = filing.annual ?? /^\d{4}$/u.test(filing.periodEnded ?? '');
    // The note column's word glued onto a date ("NoteSeptember 30") is not part of the period.
    const dating = header.replace(/\b(?:Note|NOTE|note)s?(?=[A-Z]|\s|$)/gu, ' ');
    const range = monthRange(dating);
    // A range ends at its end date; a header printing a month and year but no day ("September
    // 2024" beside "June 2024") ends on that month's last day, or the title's day in the title's
    // month. Before this every such column took the title's date, so a comparative "June 2024"
    // read as the title's September and C6 dropped both.
    const date =
      (range && year ? range.end ?? monthEnd(year, range.endMonth) : null) ??
      monthDay(dating) ??
      (year ? monthYearDate(dating, year, titleDate) : null) ??
      titleDate ??
      (annualFiling ? filing.yearEndMonthDay ?? filing.fiscalYearEnd ?? null : null);
    const phrases = headerLengths(header);
    const sinceYearEnd = date && filing.yearEndMonthDay ? monthsSince(filing.yearEndMonthDay, date) : null;
    // C9: a header naming two lengths ("Year Ended Quarter": Docling merged the "Half Year Ended"
    // and "Quarter Ended" spans and lost a word) has no length it can be trusted for.
    const months =
      kind === 'balance'
        ? 0
        : phrases.size === 1
          ? Number.isNaN([...phrases][0]) ? null : [...phrases][0]!
          : // C12: "Period ended" prints no length, and means the year to date: the months since the year-end.
            phrases.size === 0 && PERIOD_ENDED.test(dating)
            ? sinceYearEnd
            : phrases.size > 1 || phrased
            ? null
            : titleMonths ?? fromTitleOrYearEnd(titleLength, sinceYearEnd);
    if (!year || !date) return { index, header, periodEnd: null, months, kept: false, reason: 'column period not printed' };
    const periodEnd = `${year}${date}`;
    const reason = columnProblem(periodEnd, months, kind, filing.periodEnded)
    return { index, header, periodEnd, months, kept: !reason, ...(reason ? { reason } : {}) };
  });
  if (kind === 'balance') settleInterimComparative(columns, title, filing);
  else dropMisdatedInterim(columns, filing);
  // C17: a statement reports no date after its own. A comparative headed "June 30, 2026" in the March
  // 2026 accounts (SFL, MFL) is the previous June misprinted, and would be stored as next year's.
  // Only beside a column that carries the filing's own date: PSX's own record of the period can be wrong.
  if (filing.periodEnded && columns.some((column) => column.kept && column.periodEnd === filing.periodEnded))
    for (const column of columns.filter((item) => item.kept && item.periodEnd! > filing.periodEnded!)) Object.assign(column, { kept: false, reason: 'dated after the statement itself' });
  dropSwappedYears(columns);
  const seen = new Map<string, number>();
  for (const column of columns) if (column.kept) seen.set(`${column.periodEnd}|${column.months}`, (seen.get(`${column.periodEnd}|${column.months}`) ?? 0) + 1);
  for (const column of columns) {
    if (column.kept && (seen.get(`${column.periodEnd}|${column.months}`) ?? 0) > 1) {
      column.kept = false;
      column.reason = 'two columns describe the same period';
    }
  }
  return columns;
}

/**
 * C23: two value columns whose headers lost every date (a scan's shaded heading row) are the filing's own
 * year and the one before, latest first, when the title dates the statement in the filing's year. An
 * interim balance sheet compares with a year-end the title does not print, so it is left undated.
 */
function undatedPair(headers: string[], title: string, kind: Statement, filing: FilingPeriod): string[] | null {
  const annual = filing.annual ?? /^\d{4}$/u.test(filing.periodEnded ?? '');
  if (headers.length !== 2 || headers.some((header) => /\d/u.test(header.replace(/\b000\b/gu, ''))) || (kind === 'balance' && !annual)) return null;
  const years = new Set(title.match(YEARS));
  const [year] = years;
  if (years.size !== 1 || !monthDay(title) || year !== filing.periodEnded?.slice(0, 4)) return null;
  return headers.map((header, index) => `${header} ${Number(year) - index}`.trim());
}

/**
 * C24: a balance sheet's two columns headed "September 30," and "December 31," with the years left off
 * the page. The first carries the day the title prints in full; a balance sheet compares with the
 * year-end before it, so the second is the latest such day before that date.
 */
function yearlessPair(headers: string[], title: string, kind: Statement, filing: FilingPeriod): string[] | null {
  if (kind !== 'balance' || headers.length !== 2 || headers.some((header) => YEAR.test(header))) return null;
  const years = new Set(title.match(YEARS));
  const [year] = years;
  const [own, other] = headers.map(monthDay);
  if (years.size !== 1 || !own || !other || own === other || own !== monthDay(title) || `${year}${own}` !== filing.periodEnded) return null;
  return [`${headers[0]} ${year}`, `${headers[1]} ${other < own ? year : Number(year) - 1}`];
}

/**
 * C18: an interim balance sheet compares with the last year-end, never with the same day a year
 * earlier. A comparative that reads so took the title's day because its own was printed out of the
 * header's reach ("30 September" and "31 December" on a line above the years), or was misprinted by
 * the filer. It takes the one other month-end the title area prints; with none, or several, it is
 * not kept: it would store December's balances as September's.
 */
function settleInterimComparative(columns: StatementColumn[], title: string, filing: FilingPeriod): void {
  // With no usable period and no word on the report's type (C14), whether it is interim is not known.
  if (filing.annual ?? !/^\d{4}-/u.test(filing.periodEnded ?? '')) return;
  const dated = columns.filter((column) => column.kept);
  const own = dated.map((column) => column.periodEnd!).sort().at(-1);
  if (!own || own.slice(4) === filing.fiscalYearEnd) return;
  const day = own.slice(4);
  const others = new Set(
    [...title.matchAll(new RegExp(MONTH_DATE.source, 'giu'))]
      .map((match) => monthDay(match[0]))
      .filter((found): found is string => found !== null && found !== day && found === monthEnd('2001', Number(found.slice(1, 3)))),
  );
  for (const column of dated) {
    if (column.periodEnd === own || column.periodEnd!.slice(4) !== day) continue;
    const yearEnd = `${column.periodEnd!.slice(0, 4)}${[...others][0]}`;
    if (others.size === 1 && monthDay(column.header) === null && yearEnd < own) column.periodEnd = yearEnd;
    else Object.assign(column, { kept: false, reason: 'an interim balance sheet compares with the last year-end, not this day a year earlier' });
  }
}

/**
 * C19: an interim profit statement or cash flow compares with the same period a year earlier, so all
 * its columns end on one day of the year. A column ending on another took its date from elsewhere on
 * the page (NATF: the quarter to September 2025 dated June 2026, the balance sheet's comparative
 * beside it on the spread) or was misprinted (FTSM: nine months to March 2023 headed "December 31,
 * 2022"), and would replace that period's own figures. The filing's period names the day where any
 * column ends on it, else the latest column does: PSX's own record of the period can be wrong.
 */
function dropMisdatedInterim(columns: StatementColumn[], filing: FilingPeriod): void {
  if (filing.annual ?? !/^\d{4}-/u.test(filing.periodEnded ?? '')) return;
  const dated = columns.filter((column) => column.kept);
  const dayOf = (date: string) => date.slice(4).replace('-02-29', '-02-28');
  const listed = filing.periodEnded && dayOf(filing.periodEnded);
  const latest = dated.map((column) => column.periodEnd!).sort().at(-1);
  const own = dated.some((column) => dayOf(column.periodEnd!) === listed) ? listed : latest && dayOf(latest);
  for (const column of dated) if (dayOf(column.periodEnd!) !== own) Object.assign(column, { kept: false, reason: 'an interim statement compares with the same day a year earlier' });
}

/**
 * C22: PSX filers print the latest period first. OCR can return the two years of one heading in the
 * other order (JSML: "2025 2026" over the quarter, beside nine months read the right way round),
 * which would store each year's figures as the other's.
 */
function dropSwappedYears(columns: StatementColumn[]): void {
  const dated = columns.filter((column) => column.kept);
  for (const months of new Set(dated.map((column) => column.months))) {
    const group = dated.filter((column) => column.months === months);
    if (!group.some((column, index) => index > 0 && column.periodEnd! > group[index - 1]!.periodEnd! && column.periodEnd!.slice(4) === group[index - 1]!.periodEnd!.slice(4))) continue;
    for (const column of group) Object.assign(column, { kept: false, reason: 'the years read oldest first, against the order filings print them in' });
  }
}

/**
 * The one length a statement's title prints ("For the half year ended" 6), or null when it prints
 * none or several. A title's "quarter" names the filing's quarter, not a length: a cash flow "for
 * the third quarter ended September 30" covers nine months. Only the first quarter is three months
 * whichever statement prints it.
 */
export function titlePeriodLength(title: string): number | null {
  const lengths = periodPhrases(title.replace(/\b(?:(first|1st)\s+)?quarter\b/giu, (_whole, first?: string) => (first ? 'three months' : ' ')));
  return lengths.size === 1 ? [...lengths][0]! : null;
}

/**
 * The lengths a column header prints: its phrases ("Nine months ended") and, C10, its month range
 * ("JAN-MAR": three months). A range that is no whole period and a phrase that disagrees with it
 * make the column's length unknown.
 */
export function headerLengths(header: string): Set<number> {
  const dating = header.replace(/\b(?:Note|NOTE|note)s?(?=[A-Z]|\s|$)/gu, ' ');
  const lengths = periodPhrases(dating);
  const range = monthRange(dating);
  if (range) lengths.add(range.months ?? Number.NaN);
  return lengths;
}

/** The period lengths a header's phrases name: "Nine months ended" {9}, "Year Ended Quarter" {12, 3}. */
export function periodPhrases(header: string): Set<number> {
  return new Set([...header.matchAll(new RegExp(PERIOD_PHRASE.source, 'giu'))].map((match) => phraseMonths(match[0])));
}

/**
 * C10: "April - June" is three months ending in June; "July to June" twelve. A range printing its
 * days ("July 1 to September 30") must run from the first of a month to the last of one, or its
 * length is unknown (null): "July 15 to September 30" is no 3, 6, 9 or 12 months.
 */
function monthRange(header: string): { months: number | null; endMonth: number; end: string | null } | null {
  const days = DAY_RANGE.exec(header);
  if (days) {
    const start = MONTHS.indexOf(days[1]!.toLowerCase().slice(0, 3));
    const end = MONTHS.indexOf((days[4] ?? days[5])!.toLowerCase().slice(0, 3));
    const endDay = days[3] ?? days[6];
    if (start >= 0 && end >= 0) {
      const year = YEAR.exec(header.slice(days.index))?.[0] ?? '2001';
      const last = monthEnd(year, end + 1);
      const aligned = Number(days[2]) === 1 && (!endDay || Number(endDay) === Number(last.slice(4)));
      return { months: aligned ? ((end - start + 12) % 12) + 1 : null, endMonth: end + 1, end: endDay ? `-${String(end + 1).padStart(2, '0')}-${String(Number(endDay)).padStart(2, '0')}` : null };
    }
  }
  const match = MONTH_RANGE.exec(header);
  if (!match) return null;
  const start = MONTHS.indexOf(match[1]!.toLowerCase());
  const end = MONTHS.indexOf(match[2]!.toLowerCase());
  if (start < 0 || end < 0) return null;
  return { months: ((end - start + 12) % 12) + 1, endMonth: end + 1, end: null };
}

/** A header's month and year with no day ("September 2024"): the title's day in the title's month, else the month's last day. */
function monthYearDate(header: string, year: string, titleDate: string | null): string | null {
  const match = MONTH_YEAR.exec(header);
  if (!match) return null;
  const month = MONTHS.indexOf(match[1]!.toLowerCase().slice(0, 3)) + 1;
  if (month < 1) return null;
  return titleDate && Number(titleDate.slice(1, 3)) === month ? titleDate : monthEnd(year, month);
}

/**
 * An interim column's length when its header prints none: the title's one printed length ("For
 * the half year ended") or the months since the financial year-end (C7). When both are known and
 * disagree, neither is trusted.
 */
function fromTitleOrYearEnd(title: number | null, sinceYearEnd: number | null): number | null {
  if (title !== null && sinceYearEnd !== null && title !== sinceYearEnd) return null;
  return title ?? sinceYearEnd;
}

const YEAR_END_LINE = /\b(?:years?\s+ended|as\s+(?:at|on|of))\b(.{0,40})/giu;
const MIN_YEAR_END_PRINTS = 5;

/**
 * C21: the financial year-end an annual report prints throughout ("for the year ended June 30, 2026" on
 * every page of notes), for a balance sheet headed with years alone (DGKC). Only dates of the report's
 * own year count, and nine in ten of them must agree: a report also names its subsidiaries' year-ends.
 */
export function printedYearEnd(texts: string[], year: string | null): string | null {
  const counts = new Map<string, number>();
  for (const match of texts.join('\n').matchAll(YEAR_END_LINE)) {
    const date = expandShortDates(match[1]!);
    const day = monthDay(date);
    if (year && day && YEAR.exec(date)?.[0] === year) counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const [day, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
  return count >= MIN_YEAR_END_PRINTS && count >= total * 0.9 ? day : null;
}

/** The last day of a month as the column rules write a date, "-06-30". */
function monthEnd(year: string, month: number): string {
  const day = new Date(Date.UTC(Number(year), month, 0)).getUTCDate();
  return `-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function phraseMonths(phrase: string): number {
  const text = phrase.toLowerCase();
  return /three|3|quarter/u.test(text) ? 3 : /six|6|half/u.test(text) ? 6 : /nine|9/u.test(text) ? 9 : 12;
}

function monthDay(text: string): string | null {
  const match = MONTH_DATE.exec(text);
  if (!match) return null;
  const month = MONTHS.indexOf((match[1] ?? match[4] ?? '').toLowerCase().slice(0, 3)) + 1;
  const day = Number(match[2] ?? match[3]);
  if (month < 1 || day < 1 || day > 31) return null;
  return `-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function columnProblem(periodEnd: string, months: number | null, kind: Statement, filingPeriod: string | null): string | null {
  const date = Date.parse(`${periodEnd}T00:00:00Z`);
  if (Number.isNaN(date) || new Date(date).toISOString().slice(0, 10) !== periodEnd) return 'not a date';
  if (kind !== 'balance' && (months === null || ![3, 6, 9, 12].includes(months))) return 'no period length';
  // No window when the task's period was set aside as impossible (period.ts): the printed dates alone date the columns.
  const reference = filingPeriod === null ? Number.NaN : /^\d{4}$/u.test(filingPeriod) ? Date.parse(`${filingPeriod}-06-30T00:00:00Z`) : Date.parse(`${filingPeriod}T00:00:00Z`);
  if (!Number.isNaN(reference) && Math.abs(date - reference) > PERIOD_WINDOW_DAYS * 86_400_000) return 'too far from the filing period';
  return null;
}

/**
 * A printed figure as a number: brackets are negative, a dash or "Nil" is nil (rules V2, V3). OCR
 * residue around a figure (a stray bar, a footnote mark, a trailing comma or full stop) is trimmed,
 * and a semicolon, or a full stop in a figure of four groups, is read as the comma it was printed as. A bracket OCR lost on
 * either side still makes the figure negative: "(1,234" and "1,234)" are both -1,234, since nothing
 * positive is printed with one. The typographic minus sign (U+2212) is a minus. Anything else
 * unreadable is null -- a figure is never guessed.
 */
export function parseFigure(input: string): number | null {
  // A unit header the table model glued to the first body figure: "51.33 -------------- (Rupees)", "1.18 (Rupees)".
  const raw = input.replace(/(?<=\d\)?)\s+(?:[-–—_]{3,}.*|\(rupees\)[-–—_\s]*)$/iu, '');
  if (fusedFigures(raw)) return null;
  const beside = BESIDE_LEADER.exec(raw.trim());
  if (beside && /[a-z~]/iu.test(raw)) return parseFigure(beside[1]!);
  let text = raw.replace(/\s+/gu, '').replace(/−/gu, '-').replace(/^[|\[\]'‘’"“”_=—§]+(?=[\d(])/u, '').replace(/[|\[\]'‘’"“”_*†‡]+$/u, '').replace(/[.,:]+$/u, '');
  if (DASH.test(text) || /^nil$/iu.test(text)) return 0;
  if (text === '') return null;
  text = text.replace(/(\d);(\d{3})/gu, '$1,$2');
  // Three separators put it past a billion as printed, where no statement prints thousandths.
  if (/^[(-]*\d{1,3}(?:[.,]\d{3}){3,}\)?$/u.test(text)) text = text.replace(/\./gu, ',');
  if (!FIGURE.test(text)) return null;
  const negative = text.startsWith('(') || text.startsWith('-') || text.endsWith(')');
  const value = Number(text.replace(/[(),-]/gu, ''));
  if (!Number.isFinite(value)) return null;
  return negative ? -value : value;
}

/**
 * Two printed figures in one cell, "8 45,533,482", "- 1,289", "3 6,279": Docling fused two lines,
 * or a digit fell out of a group. Stripping the space would invent a number (845,533,482), so the
 * cell is unreadable; the repair stage (R7a) tries each figure against the arithmetic, and the
 * re-read takes the line from the text layer. A bracket or sign standing apart ("( 18,320,291 )")
 * is not a second figure.
 */
function fusedFigures(raw: string): boolean {
  const parts = raw.trim().replace(/\u2212/gu, '-').split(/\s+/u);
  if (parts.length < 2) return false;
  const last = parts.at(-1)!;
  // "6,3 24": digits set apart by a blank are not one figure either.
  if (parts.some((part, index) => index > 0 && /^\d/u.test(part) && /\d$/u.test(parts[index - 1]!))) return true;
  const first = parts.slice(0, -1).join('');
  if (!/^\(?-?\d{1,3}(?:,\d{3})+(?:\.\d+)?\)?$/u.test(last)) return false;
  return DASH.test(first) || /\d/u.test(first) && FIGURE.test(first);
}

function clean(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}
