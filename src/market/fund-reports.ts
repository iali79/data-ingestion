import type { MarketCheck } from './index.js';

/**
 * A fund company's monthly "Fund Manager Report": one PDF, a page a fund, in the layout the industry
 * body recommends. Each page prints what the fund holds as percentages of its total assets, usually
 * beside the month before.
 *
 * An asset allocation is delivered only when the column of the report's own month adds up to 100, and
 * the holdings and sectors under it only for a fund whose allocation did: they print no total of
 * their own, so they are held to being percentages that fit inside it.
 */
export type FundRowKind = 'allocation' | 'holding' | 'sector';

export interface FundReportRow {
  /** The fund's name as its page is titled. */
  fund: string;
  kind: FundRowKind;
  label: string;
  /** Percent of the fund's total assets. */
  percent: number;
}

interface Segment {
  text: string;
  start: number;
  end: number;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAME = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/giu;
const NUMBER = /^(?:\d{1,3}(?:\.\d{1,2})?\s?%|\d{1,3}\.\d{1,2}|-|nil)$/iu;

/** Cells of a line, split where the layout leaves a gap; a figure ending a cell stands as its own. */
function segments(line: string): Segment[] {
  return [...line.matchAll(/\S+(?: \S+)*/gu)].flatMap((match) => {
    const start = match.index;
    const trailing = /^(.*\S)\s+(\d{1,3}(?:\.\d{1,2})?\s?%)$/u.exec(match[0]);
    if (!trailing || NUMBER.test(match[0])) return [{ text: match[0], start, end: start + match[0].length }];
    const at = start + match[0].length - trailing[2]!.length;
    return [{ text: trailing[1]!, start, end: start + trailing[1]!.length }, { text: trailing[2]!, start: at, end: at + trailing[2]!.length }];
  });
}

const percentOf = (text: string): number => (/^(?:-|nil)$/iu.test(text) ? 0 : Number(text.replace(/[\s%]/gu, '')));
const middle = ({ start, end }: Segment) => (start + end) / 2;

/** "A S S E T A L L O C AT I O N": a heading set with spaces between its letters. */
const squeezed = (text: string) => text.replace(/\s+/gu, '').toLowerCase();

const HEADINGS: Array<[FundRowKind, RegExp]> = [
  ['allocation', /^(?:fund'?s?|portfolio)?asset(?:allocation|mix)(?:$|[(%*]|as)/u],
  ['holding', /^(?:top(?:ten|10|\d*)?.*holdings?|investeename|top(?:ten|10)(?:equity|stocks?|sukuk|tfcs?).*|details?oftop.*)/u],
  ['sector', /^(?:top.*)?sector(?:al|wise|-wise)?(?:allocation|breakdown|exposure)/u],
];

function headingOf(segment: Segment): FundRowKind | null {
  const text = squeezed(segment.text).replace(/[\u2018\u2019]/gu, "'");
  return HEADINGS.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}

interface BlockRow {
  /** The sub-fund the row is printed under, when a pension fund's table lists several. */
  part: string | null;
  start: number;
  label: string;
  cells: Segment[];
}

interface Block {
  kind: FundRowKind;
  rows: BlockRow[];
  headers: Segment[];
}

const SUB_FUND = /^(?:.*\bsub[- ]?fund|equity index tracker)$/iu;
/** What opens the next table, though it is not one of the headings read here. */
const NEXT_TABLE = /\b(?:returns?|performance|benchmark|ytd|mtd|yield|p\.a\.|quality|ratios?)\b/iu;

/** The rows printed under a heading, in its own part of the page: each a label and the figures straight after it. */
function readBlock(lines: Segment[][], at: number, heading: Segment, kind: FundRowKind, awaitMonths = kind === 'allocation'): Block {
  const block: Block = { kind, rows: [], headers: lines[at]!.filter((segment) => segment.start > heading.start) };
  let blank = 0;
  let part: string | null = null;
  let waiting: { figures: Segment[] } | null = null;
  for (let index = at + 1; index < lines.length && blank < 6; index += 1) {
    const line = lines[index]!;
    const mine = line.filter((segment) => segment.start >= heading.start - 12);
    if (mine.some((segment) => segment.start <= heading.start + 40 && (headingOf(segment) || (block.rows.length > 0 && NEXT_TABLE.test(segment.text))))) break;
    const under = kind === 'allocation' ? mine.find((segment) => SUB_FUND.test(segment.text)) : undefined;
    if (under) part = under.text;
    const found: BlockRow[] = [];
    for (let i = 0; i < mine.length; i += 1) {
      if (NUMBER.test(mine[i]!.text)) continue;
      const cells = mine.slice(i + 1);
      const end = cells.findIndex((segment) => !NUMBER.test(segment.text));
      const figures = end === -1 ? cells : cells.slice(0, end);
      if (figures.length > 0 && /\p{L}{2}/u.test(mine[i]!.text)) found.push({ part, start: mine[i]!.start, label: mine[i]!.text, cells: figures });
      i += figures.length;
      if (kind === 'allocation' && found.length > 0) break;
    }
    if (kind === 'allocation' && found.length === 0) {
      // A label and its figures set half a line apart: whichever came first waits for the other.
      const figures = mine.filter((segment) => NUMBER.test(segment.text) && underMonth(segment, block));
      const label = mine.find((segment) => !NUMBER.test(segment.text) && /^\p{L}/u.test(segment.text) && !underMonth(segment, block) && segment.end < Math.min(...monthsOver(block).map(({ at }) => at)));
      if (figures.length > 0 && !label) waiting = { figures };
      else if (label && waiting?.figures) {
        block.rows.push({ part, start: label.start, label: label.text, cells: waiting.figures });
        waiting = null;
        blank = 0;
        continue;
      }
    }
    if (found.length === 0) {
      if (block.rows.length === 0) block.headers.push(...mine);
      blank += 1;
      continue;
    }
    if (/^(?:grand |sub[- ]?)?total$/iu.test(found[0]!.label)) {
      if (part === null) break;
      continue;
    }
    // A figure of the next column over is no row of this table.
    const monthsBelow = awaitMonths && block.rows.length === 0 && monthsOver(block).length === 0 && lines.slice(index + 1, index + 7).some((below) => below.some((segment) => segment.start >= heading.start && segment.text.length <= 24 && segment.text.search(MONTH_NAME) >= 0));
    if (kind === 'allocation' && (monthsBelow || !fits(found[0]!, block))) {
      blank += 1;
      continue;
    }
    block.rows.push(...found);
    blank = 0;
  }
  // The months below were another table's: this one prints none.
  return awaitMonths && block.rows.length === 0 ? readBlock(lines, at, heading, kind, false) : block;
}

/** Whether something stands under one of the months printed over the table. */
const underMonth = (segment: Segment, block: Block) => monthsOver(block).some(({ at }) => Math.abs(middle(segment) - at) <= 14);

/** Whether a row's first figure stands where the figures above it do, or under a month before there are any. */
function fits(row: BlockRow, block: Block): boolean {
  const near = (at: number) => Math.abs(middle(row.cells[0]!) - at) <= 14;
  if (block.rows.length > 0) return block.rows.some((above) => above.cells.some((cell) => near(middle(cell))) || (above.start === row.start && above.cells.length === row.cells.length));
  const months = monthsOver(block);
  return months.length === 0 || months.some(({ at }) => near(at));
}

const monthsOver = (block: Block) =>
  block.headers.flatMap((segment) => [...segment.text.matchAll(MONTH_NAME)].map((match) => ({ month: MONTHS.indexOf(match[0].slice(0, 3).toLowerCase()), at: segment.start + match.index + match[0].length / 2 })));

/** Where the report's month is printed over the figures: nearest to it is the column to read. */
function monthColumn(block: Block, month: number): ((cells: Segment[]) => Segment | undefined) | null {
  const width = Math.max(...block.rows.map((row) => row.cells.length));
  if (width === 1) return (cells) => cells[0];
  // Only the months standing over the figures: the page beside the table prints others.
  const seen = monthsOver(block).filter(({ at }) => block.rows.some((row) => row.cells.some((cell) => Math.abs(middle(cell) - at) <= 14)));
  const closest = (cells: Segment[], x: number) => cells.reduce((best, cell) => (Math.abs(middle(cell) - x) < Math.abs(middle(best) - x) ? cell : best));
  // A full row is read by position: the figures of a line can stand out of true with the rest.
  const full = block.rows.filter((row) => row.cells.length === width).map((row) => row.cells);
  const nearest = (x: number) => {
    const places = full.map((cells) => cells.indexOf(closest(cells, x)));
    const place = [...new Set(places)].sort((a, b) => places.filter((other) => other === b).length - places.filter((other) => other === a).length)[0]!;
    return (cells: Segment[]) => (cells.length === width ? cells[place]! : closest(cells, x));
  };
  const own = seen.filter((header) => header.month === month);
  if (own.length === 1) return nearest(own[0]!.at);
  // The month's own heading was wrapped out of reach: of two columns, it is the one the other month is not over.
  const others = seen.filter((header) => header.month !== month);
  if (own.length > 1 || width !== 2 || others.length !== 1) return null;
  const other = nearest(others[0]!.at);
  return (cells) => cells.find((cell) => cell !== other(cells));
}

/** The date the whole report is of: the month its pages are headed with most often. */
export function reportMonth(text: string): { year: number; month: number } | null {
  const seen = new Map<string, number>();
  for (const page of text.split('\f')) {
    const head = page.split('\n').filter((line) => line.trim()).slice(0, 8).join('\n');
    for (const match of head.matchAll(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s+\d{1,2})?[\s,'\u2019\u2010-]{1,12}(20\d{2})\b/giu)) {
      const key = `${match[2]}-${MONTHS.indexOf(match[1]!.toLowerCase())}`;
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  const [best] = [...seen].sort((a, b) => b[1] - a[1]);
  if (!best) return null;
  const [year, month] = best[0].split('-').map(Number);
  return { year: year!, month: month! };
}

const NOT_A_TITLE = /managers?\W{0,2}s?\W? report|recommended format|objective|^(?:the|this) |performance|management company|overview|\.$/iu;

/** The fund a page is about: the first heading that names a fund, or the plan of it printed right under. */
function titleOf(lines: Segment[][]): string | null {
  const heads = lines.slice(0, 14).flatMap(([first]) => (first && first.start < 60 ? [first.text.replace(/\s+/gu, ' ').trim()] : []));
  const names = (text = '') => /\b(?:fund|plan|scheme|etf)\b/iu.test(text) && text.length <= 110 && /^\p{Lu}/u.test(text) && !NOT_A_TITLE.test(text) && !/\b(?:is|are|with|to)\b/u.test(text);
  const at = heads.findIndex((head) => names(head));
  if (at === -1) return null;
  const title = heads[at]!;
  const next = heads[at + 1] ?? '';
  if (/^(?:fund|plan)\b/iu.test(title) && at > 0) return `${heads[at - 1]} ${title}`;
  if (/[-\u2013]$/u.test(title)) return `${title} ${next}`;
  return names(next) && /\bplan\b/iu.test(next) && !/\bplan\b/iu.test(title) ? next : title;
}

/** What can stand among the holdings without being one: the class they are of, and the fund's own measures printed beside them. */
const NOT_A_HOLDING = /^(?:stocks? ?\/? ?)?(?:equit(?:y|ies)|sukuks?|tfcs?(?: ?\/ ?sukuks?)?)$|\b(?:ratio|beta|deviation|duration|benchmark|up ?to|fy ?\d\d|load|expenses?|fee)\b/iu;
const cleaned = (label: string) => label.replace(/^(?:[\s\u2022*\u2023\u25aa-]+|nil )+/iu, '').replace(/\s*[*\u00b9\u00b2]+$/u, '').trim();

export function parseFundReports(text: string): { asOf: string; rows: FundReportRow[]; checks: MarketCheck[] } {
  const period = reportMonth(text);
  if (!period) return { asOf: '1970-01-01', rows: [], checks: [{ id: 'report-month', ok: false, detail: 'no month is printed over the pages' }] };
  const asOf = new Date(Date.UTC(period.year, period.month + 1, 0)).toISOString().slice(0, 10);
  const rows: FundReportRow[] = [];
  const checks: MarketCheck[] = [];
  const done = new Set<string>();
  for (const [index, page] of text.split('\f').entries()) {
    const lines = page.split('\n').filter((line) => line.trim()).map(segments);
    const blocks = lines.flatMap((line, at) => line.flatMap((segment) => {
      const kind = headingOf(segment);
      return kind ? [readBlock(lines, at, segment, kind)] : [];
    })).filter((block) => block.rows.length > 0);
    const allocations = blocks.filter((block) => block.kind === 'allocation');
    if (allocations.length === 0) continue;
    const refuse = (detail: string) => checks.push({ id: `page-${index + 1}`, ok: false, advisory: true, detail });
    const fund = titleOf(lines);
    if (!fund) { refuse('no fund is named over the allocation'); continue; }
    const read = (block: Block, rows: BlockRow[], name: string) => {
      const column = monthColumn(block, period.month);
      return column && rows.flatMap(({ label, cells }) => {
        const cell = column(cells);
        const percent = cell ? percentOf(cell.text) : 0;
        return percent > 0 && cleaned(label) ? [{ fund: name, kind: block.kind, label: cleaned(label).slice(0, 120), percent }] : [];
      });
    };
    const parts = allocations.flatMap((block) => [...new Set(block.rows.map((row) => row.part))].map((part) => ({ name: part ? `${fund} - ${part}` : fund, read: read(block, block.rows.filter((row) => row.part === part), part ? `${fund} - ${part}` : fund) })));
    const whole = parts.flatMap(({ name, read: found }) => {
      const total = found && wholeAllocation(found);
      return total && !done.has(name) ? [{ name, total }] : [];
    });
    if (whole.length === 0) {
      const [first] = parts;
      refuse(done.has(first!.name) ? `${fund}: reported twice` : `${fund}: ${first!.read ? `the allocation makes ${first!.read.reduce((sum, row) => sum + row.percent, 0).toFixed(2)}%` : 'which column is this month\u2019s is not printed'}`);
      continue;
    }
    for (const { name, total } of whole) {
      if (done.has(name)) continue; // the same table, printed again as a chart's legend
      done.add(name);
      rows.push(...total);
    }
    // What a page lists of a pension fund's sub-funds does not say whose it is.
    if (whole.length === 1 && whole[0]!.name === fund) for (const kind of ['holding', 'sector'] as const) {
      const found = blocks.filter((block) => block.kind === kind).flatMap((block) => read(block, block.rows, fund) ?? []).filter((row) => !NOT_A_HOLDING.test(row.label));
      const unique = new Set(found.map((row) => row.label.toLowerCase()));
      if (unique.size === found.length && found.reduce((sum, row) => sum + row.percent, 0) <= 100.5) rows.push(...found);
    }
    checks.push({ id: `page-${index + 1}`, ok: true, detail: `${fund}: the allocation makes 100%` });
  }
  if (done.size === 0) checks.push({ id: 'allocations', ok: false, detail: 'no fund\u2019s allocation adds up to 100%' });
  return { asOf, rows, checks };
}

/** The rows from the first that make 100% together, each rounded to what is printed; lines under the table are left out. */
function wholeAllocation(rows: FundReportRow[]): FundReportRow[] | null {
  let sum = 0;
  for (const [index, row] of rows.entries()) {
    sum += row.percent;
    if (Math.abs(sum - 100) <= 0.1 && !(rows[index + 1] && Math.abs(sum + rows[index + 1]!.percent - 100) < Math.abs(sum - 100))) return rows.slice(0, index + 1);
    if (sum > 100.5) return null;
  }
  return Math.abs(sum - 100) <= 0.05 * rows.length + 0.01 ? rows : null;
}
