import type { PageTable, PageText, TableCell } from './tables.js';

/**
 * A statement table read from a native page's word boxes (`pdftotext -bbox`), in the shape the table
 * model returns, so stage 5 reads it like any other grid. Used where the table model's reading of a
 * native page is unusable (rule T2): a font whose glyphs it decodes as "MT80MT114..." codes, or a
 * grid with no label and value columns while the text layer prints the figures plainly.
 *
 * Pure (words in, tables out) so it can also serve as an independent second reading of a page.
 *
 * - Lines: words sharing a baseline, within a fraction of the font height.
 * - Value columns: figures are printed right-aligned, so a column is a cluster of figures' right
 *   edges (a closing bracket hangs past the digits by about half a character) found on many lines.
 * - Note column: small references ("5", "10.1") left of the value columns, set apart from the
 *   caption by a gap, at one horizontal position.
 * - Header: the lines just above the first figure line that print only dates, years, units and
 *   column words over the note and value columns; a header block after figure lines starts a new
 *   table (a second statement on the page).
 * - Section rows: lines with a caption and no figure. A caption wrapped onto a second line is joined
 *   to the line that carries its figures when the text shows the break: the continuation starts in
 *   lower case, or the first part ends in a connecting word.
 *
 * Nothing is guessed: two figures on one line falling to the same column, columns closer than the
 * alignment tolerance, or a figure that lines up with no column leave cells (or the page) empty.
 */
export interface Word {
  text: string;
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
}

export interface WordsPage {
  width: number;
  height: number;
  words: Word[];
}

export interface WordsGrid {
  tables: PageTable[];
  /** Lines outside the tables (title block, footnotes), for the statement title and unit. */
  texts: PageText[];
}

/** Pages of `pdftotext -bbox` or `-bbox-layout` output, in order. */
export function parseBboxPages(xml: string): WordsPage[] {
  const pages: WordsPage[] = [];
  for (const chunk of xml.split(/<page\s/u).slice(1)) {
    const size = /^[^>]*?width="([\d.]+)"[^>]*?height="([\d.]+)"/u.exec(chunk);
    const words: Word[] = [];
    for (const match of chunk.matchAll(/<word\s+xMin="([-\d.]+)"\s+yMin="([-\d.]+)"\s+xMax="([-\d.]+)"\s+yMax="([-\d.]+)"\s*>([^<]*)<\/word>/gu)) {
      const raw = decodeEntities(match[5]!);
      const text = raw.trim();
      if (!text) continue;
      let xMin = Number(match[1]);
      let xMax = Number(match[3]);
      const yMin = Number(match[2]);
      const yMax = Number(match[4]);
      // A word carrying tab leaders ("assets\t\t") has a box that runs over the leader to the
      // next column; its printed part is taken as half the font height per character.
      const printed = text.length * (yMax - yMin) * 0.5;
      if (/\s$/u.test(raw)) xMax = Math.min(xMax, xMin + printed);
      else if (/^\s/u.test(raw)) xMin = Math.max(xMin, xMax - printed);
      words.push({ text, xMin, yMin, xMax, yMax });
    }
    pages.push({ width: Number(size?.[1] ?? 0), height: Number(size?.[2] ?? 0), words });
  }
  return pages;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/gu, '&')
    // A font that maps quotes and dashes to C1 control codes (Windows-1252 positions) prints
    // "Rupees in \u0091000" for "Rupees in ‘000"; no C1 code is ever printed text.
    .replace(/[\u0080-\u009f]/gu, (code) => C1[code.charCodeAt(0) - 0x80] ?? ' ')
    // Typeset ligatures ("Proﬁt") as their letters, as a table model reads them: the label rules
    // match words letter by letter.
    .replace(/[\ufb00-\ufb06]/gu, (ligature) => ligature.normalize('NFKC'));
}

const C1 = ['€', ' ', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', ' ', 'Ž', ' ', ' ', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', ' ', 'ž', 'Ÿ'];

const FIGURE = /^\(?-?\d{1,3}(?:,\d{3})+(?:\.\d+)?\)?$|^\(?-?\d+(?:\.\d+)?\)?$/u;
/** A nil mark; a longer run of dashes is a rule under a total, not a figure. */
const DASH = /^(?:[-–—]{1,3}|nil)$/iu;
const YEAR = /^(?:19|20)\d{2}$/u;
const NOTE = /^\d{1,2}(?:\.\d{1,2}){0,2}$/u;
const MONTH = /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?$/iu;
/** Words a column header prints besides dates and years. */
const HEADER_WORD =
  /^[-–—_=(]*(?:notes?|rupees|rs\.?|pkr|in|['‘’`]?0{3}['‘’`]?|thousands?|millions?|(?:un-?)?audited|(?:un-?)?reviewed|restated|quarters?|months?|period|half|years?|ended|three|six|nine|twelve|for|the|to|as|at|on|of|and|&|particulars|amounts?|figures|current|prior|previous|corresponding|cumulative|upto|up)[-–—_=),]*$/iu;
const CONNECTOR = /(?:\b(?:of|and|the|in|at|for|from|to|on|by|with|or|less|including|excluding|before|after)|[,&/-])$/iu;

interface Token {
  text: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

interface Line {
  tokens: Token[];
  yMin: number;
  yMax: number;
}

type Kind = 'figure' | 'dash' | 'text';

function kindOf(text: string): Kind {
  const plain = text.replace(/−/gu, '-');
  if (DASH.test(plain)) return 'dash';
  if (FIGURE.test(plain)) return 'figure';
  return 'text';
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** Words on one baseline, left to right, with bracket fragments ("(", "1,234", ")") joined to their figure. */
function toLines(words: Word[], fontHeight: number): Line[] {
  const tolerance = Math.max(1, fontHeight * 0.3);
  const sorted = [...words].sort((a, b) => a.yMax - b.yMax || a.xMin - b.xMin);
  const groups: Word[][] = [];
  for (const word of sorted) {
    const last = groups.at(-1);
    if (last && Math.abs(word.yMax - median(last.map((item) => item.yMax))) <= tolerance) last.push(word);
    else groups.push([word]);
  }
  return groups.map((group) => {
    const ordered = [...group].sort((a, b) => a.xMin - b.xMin);
    const tokens: Token[] = [];
    for (const word of ordered) {
      const previous = tokens.at(-1);
      const gap = previous ? word.xMin - previous.xMax : Infinity;
      const close = gap < fontHeight * 0.5;
      if (previous && close && ((previous.text === '(' && /^-?\d/u.test(word.text)) || (word.text === ')' && /\d$/u.test(previous.text)))) {
        previous.text += word.text;
        previous.xMax = word.xMax;
        continue;
      }
      tokens.push({ text: word.text, xMin: word.xMin, xMax: word.xMax, yMin: word.yMin, yMax: word.yMax });
    }
    return { tokens, yMin: Math.min(...group.map((item) => item.yMin)), yMax: Math.max(...group.map((item) => item.yMax)) };
  });
}

interface Column {
  /** Typical right edge of its figures, brackets discounted. */
  edge: number;
  left: number;
  right: number;
}

/** A figure's right edge with a closing bracket discounted, so "(1,234)" lines up with "5,678". */
function edgeOf(token: Token, charWidth: number): number {
  return token.text.endsWith(')') ? token.xMax - charWidth * 0.6 : token.xMax;
}

/** A header line's text with its dates, years and units taken out: digits left over are figures. */
function headerResidue(text: string): string {
  return text
    .replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*\d{1,2}(?:st|nd|rd|th)?\b,?/giu, ' ')
    .replace(/\b\d{1,2}(?:st|nd|rd|th)?[\s.\-/]*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/giu, ' ')
    .replace(/\b\d{1,2}[./-]\d{1,2}[./-](?:19|20)\d{2}\b/gu, ' ')
    .replace(/(?<![\d,.])(?:19|20)\d{2}(?![\d,.])/gu, ' ')
    .replace(/\b\d{1,2}\s*months?\b/giu, ' ')
    // A day printed on its own line under its month ("ended March" / "31, 2025"); no figure ends in a comma.
    .replace(/(?<![\d,.])\d{1,2},(?!\d)/gu, ' ')
    .replace(/['‘’`]?\b0{3}\b['‘’`]?/gu, ' ');
}

export function wordsGrid(page: WordsPage): WordsGrid {
  const empty: WordsGrid = { tables: [], texts: [] };
  if (page.words.length === 0) return empty;
  const fontHeight = median(page.words.map((word) => word.yMax - word.yMin));
  if (!(fontHeight > 0)) return empty;
  // Two text layers printed over one another (a page template under another period's figures):
  // which words belong together cannot be told from position.
  if (overprinted(page.words)) return empty;
  const lines = toLines(page.words, fontHeight);
  const figureTokens = lines.flatMap((line) => line.tokens.filter((token) => kindOf(token.text) === 'figure'));
  const charWidth = median(figureTokens.map((token) => (token.xMax - token.xMin) / token.text.length));
  if (!(charWidth > 0)) return empty;
  const tolerance = Math.max(1.5, charWidth);

  // Column discovery: right edges of figures that are not years or note references, clustered.
  const candidates = lines.flatMap((line) =>
    line.tokens.filter((token) => kindOf(token.text) === 'figure' && !YEAR.test(token.text) && !(NOTE.test(token.text) && !token.text.includes('.') && Number(token.text) < 100)),
  );
  const edges = candidates.map((token) => ({ edge: edgeOf(token, charWidth), token })).sort((a, b) => a.edge - b.edge);
  const clusters: Array<typeof edges> = [];
  for (const item of edges) {
    const last = clusters.at(-1);
    if (last && item.edge - last.at(-1)!.edge <= tolerance) last.push(item);
    else clusters.push([item]);
  }
  const largest = Math.max(0, ...clusters.map((cluster) => cluster.length));
  const aligned = clusters
    .filter((cluster) => cluster.length >= Math.max(3, largest * 0.25))
    // A column of figures, not of note references: most of its members print a group or a decimal.
    .filter((cluster) => cluster.filter(({ token }) => /,|\./u.test(token.text) || token.text.replace(/\D/gu, '').length >= 3).length * 2 >= cluster.length);
  // A cluster wider than twice the alignment tolerance is two columns run together.
  if (aligned.some((cluster) => cluster.at(-1)!.edge - cluster[0]!.edge > tolerance * 2)) return empty;
  const columns: Column[] = aligned.map((cluster) => ({
    edge: median(cluster.map((item) => item.edge)),
    left: Math.min(...cluster.map((item) => item.token.xMin)),
    right: Math.max(...cluster.map((item) => item.token.xMax)),
  }));
  // Columns whose figures overlap cannot be told apart.
  if (columns.some((column, index) => index > 0 && column.left < columns[index - 1]!.edge - tolerance)) return empty;
  if (columns.length < 2) return empty;
  const valueLeft = Math.min(...columns.map((column) => column.left));

  const columnOf = (token: Token): number | null => {
    const kind = kindOf(token.text);
    if (kind === 'figure') {
      const edge = edgeOf(token, charWidth);
      const hits = columns.map((column, index) => ({ column, index })).filter(({ column }) => Math.abs(column.edge - edge) <= tolerance);
      return hits.length === 1 ? hits[0]!.index : null;
    }
    if (kind === 'dash') {
      const centre = (token.xMin + token.xMax) / 2;
      const hits = columns.map((column, index) => ({ column, index })).filter(({ column }) => centre >= column.left - tolerance && centre <= column.edge + tolerance);
      return hits.length === 1 ? hits[0]!.index : null;
    }
    return null;
  };

  // Note references: small numbers left of the value columns, the last thing before the figures,
  // at one horizontal position. The position is found from references set well apart from their
  // caption; a reference after a long caption sits closer to it.
  const reference = /^\d{1,2}(?:\.\d{1,2}){0,2}(?:\s*[&,]\s*\d{1,2}(?:\.\d{1,2}){0,2})*$/u;
  const noteCandidates: Array<{ token: Token; gap: number }> = [];
  for (const line of lines) {
    line.tokens.forEach((token, index) => {
      const previous = line.tokens[index - 1];
      const next = line.tokens[index + 1];
      if (!previous || token.xMax > valueLeft || !reference.test(token.text)) return;
      if (next && next.xMin < valueLeft - tolerance) return;
      noteCandidates.push({ token, gap: token.xMin - previous.xMax });
    });
  }
  const apart = noteCandidates.filter(({ gap }) => gap >= charWidth * 3).map(({ token }) => (token.xMin + token.xMax) / 2);
  let note: { left: number; right: number } | null = null;
  const notes = new Set<Token>();
  if (apart.length >= 2) {
    const centre = median(apart);
    for (const { token, gap } of noteCandidates) if (gap >= charWidth && Math.abs((token.xMin + token.xMax) / 2 - centre) <= charWidth * 2) notes.add(token);
    const members = [...notes];
    if (members.length >= 2) note = { left: Math.min(...members.map((token) => token.xMin)), right: Math.max(...members.map((token) => token.xMax)) };
    else notes.clear();
  }
  const isNote = (token: Token): boolean => notes.has(token);
  const labelRight = note ? note.left - charWidth : valueLeft - tolerance;

  // Each line split into caption, note and value cells.
  interface Parsed {
    line: Line;
    label: Token[];
    note: Token | null;
    values: Array<Token | null>;
    /** Words over the columns that are neither figures nor notes. */
    rest: Token[];
  }
  const parse = (line: Line): Parsed => {
    const parsed: Parsed = { line, label: [], note: null, values: columns.map(() => null), rest: [] };
    const taken = columns.map(() => [] as Token[]);
    for (const [index, token] of line.tokens.entries()) {
      if (isNote(token)) {
        parsed.note = token;
        continue;
      }
      const column = columnOf(token);
      if (column !== null) {
        taken[column]!.push(token);
        continue;
      }
      const kind = kindOf(token.text);
      if (token.xMax <= labelRight + tolerance) {
        // A figure inside a caption ("57,500,000 ordinary shares") is caption; one standing apart
        // left of the columns (an inner column of sub-items) is a figure with no column.
        const next = line.tokens[index + 1];
        const previous = line.tokens[index - 1];
        const inCaption = kind !== 'figure' || (next !== undefined && next.xMax <= labelRight + tolerance && kindOf(next.text) === 'text') || (previous !== undefined && token.xMin - previous.xMax < charWidth * 2 && kindOf(previous.text) === 'text');
        if (inCaption) parsed.label.push(token);
      } else if (kind !== 'figure') parsed.rest.push(token);
    }
    // Two figures falling to one column: which is the column's is not known, so neither is.
    taken.forEach((tokens, column) => {
      if (tokens.length === 1) parsed.values[column] = tokens[0]!;
    });
    return parsed;
  };
  const parsed = lines.map(parse);
  const hasValues = (item: Parsed) => item.values.some((value) => value !== null);
  // Captions printed between value columns on figure lines: two statements side by side (equity
  // and liabilities | assets), whose figures would be joined to the wrong captions.
  const inner = parsed.filter((item) => {
    const placed = item.values.filter((value): value is Token => value !== null);
    return placed.length > 0 && item.rest.some((token) => /[a-z]{3}/iu.test(token.text) && placed.some((value) => value.xMax < token.xMin));
  });
  if (inner.length >= 2) return empty;
  const textOf = (tokens: Token[]) => tokens.map((token) => token.text).join(' ');

  // Phrases: words of a line closer together than a wide space.
  const phrasesOf = (tokens: Token[]): Token[][] => {
    const phrases: Token[][] = [];
    for (const token of tokens) {
      const current = phrases.at(-1);
      if (current && token.xMin - current.at(-1)!.xMax < charWidth * 1.5) current.push(token);
      else phrases.push([token]);
    }
    return phrases;
  };

  // A header line: something over the note or value columns, and no digits there but dates, years
  // and units. Its caption part, if any, is the label column's header ("ASSETS | Note | 2024").
  const isHeader = (item: Parsed): boolean => {
    const over = item.line.tokens.filter((token) => token.xMax > labelRight + tolerance || isNote(token) || token.xMin >= labelRight);
    if (over.length === 0) return false;
    // A title line runs on from the caption column into the columns ("For the year ended June 30,
    // 2024"); a header leaves a gap between a caption and the column words.
    if (phrasesOf(item.line.tokens).some((phrase) => phrase.some((token) => over.includes(token)) && phrase.some((token) => !over.includes(token)))) return false;
    const left = item.line.tokens.filter((token) => !over.includes(token));
    if (/\d/u.test(headerResidue(textOf(left)))) return false;
    const overText = textOf(over);
    if (/\d/u.test(headerResidue(overText))) return false;
    return over.every((token) => HEADER_WORD.test(token.text) || MONTH.test(token.text) || YEAR.test(token.text) || /^[-–—_=.'‘’`()]+$/u.test(token.text) || /^\d{1,2}(?:st|nd|rd|th)?,?$/u.test(token.text))
      && over.some((token) => YEAR.test(token.text) || MONTH.test(token.text) || HEADER_WORD.test(token.text));
  };

  const pitch = median(lines.slice(1).map((line, index) => line.yMax - lines[index]!.yMax).filter((gap) => gap > 0));
  const tables: Array<{ header: Parsed[]; body: Parsed[] }> = [];
  const used = new Set<Parsed>();
  let index = 0;
  while (index < parsed.length) {
    const first = parsed.findIndex((item, at) => at >= index && hasValues(item) && !isHeader(item));
    if (first < 0) break;
    // Upward from the first figure line: section captions, then the header block, then the title.
    const body: Parsed[] = [];
    const header: Parsed[] = [];
    const captionOnly = (item: Parsed) => !hasValues(item) && !isHeader(item) && item.label.length > 0 && item.rest.length === 0;
    let at = first - 1;
    while (at >= index && captionOnly(parsed[at]!) && parsed[at + 1]!.line.yMax - parsed[at]!.line.yMax <= pitch * 2.5) body.unshift(parsed[at--]!);
    while (at >= index) {
      const item = parsed[at]!;
      if (isHeader(item)) header.unshift(item);
      // A heading printed between two header lines ("(Un-audited) (Audited)" / "ASSETS" / "Note
      // Rupees") is the label column's header of the line below it, as a table model reads it.
      else if (header.length > 0 && at > index && captionOnly(item) && isHeader(parsed[at - 1]!)) {
        const below = header[0]!;
        header[0] = { ...below, line: { ...below.line, tokens: [...item.line.tokens, ...below.line.tokens].sort((a, b) => a.xMin - b.xMin) } };
      } else break;
      at--;
    }
    if (header.length === 0) {
      // No header block above the captions: they are the title, not rows.
      body.length = 0;
    }
    // Downward: every line up to the last figure line before the next header block.
    let last = first;
    let cursor = first;
    while (cursor < parsed.length) {
      const item = parsed[cursor]!;
      if (isHeader(item) && cursor > first) break;
      if (hasValues(item)) last = cursor;
      cursor++;
    }
    body.push(...parsed.slice(first, last + 1));
    tables.push({ header, body });
    for (const item of [...header, ...body]) used.add(item);
    index = last + 1;
  }

  const out: PageTable[] = [];
  for (const { header, body } of tables) {
    const present = columns.map((_, column) => body.some((item) => item.values[column] !== null && kindOf(item.values[column]!.text) === 'figure'));
    const kept = columns.map((_, column) => column).filter((column) => present[column]);
    if (kept.length < 2) continue;
    const hasNote = body.some((item) => item.note !== null);
    const firstValue = hasNote ? 2 : 1;
    const cols = firstValue + kept.length;
    const cells: TableCell[] = [];
    const cell = (row: number, col: number, text: string, extra: Partial<TableCell> = {}): TableCell => ({ row, col, rowSpan: 1, colSpan: 1, text, columnHeader: false, rowHeader: false, rowSection: false, ...extra });

    // Header bands: each kept column owns the space halfway to its neighbours.
    const bands = kept.map((column, position) => {
      const own = columns[column]!;
      const previous = position > 0 ? columns[kept[position - 1]!]! : null;
      const next = position + 1 < kept.length ? columns[kept[position + 1]!]! : null;
      return { from: previous ? (previous.right + own.left) / 2 : labelRight, to: next ? (own.right + next.left) / 2 : page.width };
    });
    const span = (from: number, to: number) => {
      const width = to - from;
      return bands.map((band, position) => ({ position, overlap: Math.min(to, band.to) - Math.max(from, band.from), width: columns[kept[position]!]!.right - columns[kept[position]!]!.left })).filter(({ overlap, width: columnWidth }) => overlap > 0 && overlap >= 0.5 * Math.min(width, columnWidth)).map(({ position }) => position);
    };
    header.forEach((item, row) => {
      const label: string[] = [];
      for (const phrase of phrasesOf(item.line.tokens)) {
        const from = phrase[0]!.xMin;
        const to = phrase.at(-1)!.xMax;
        const text = textOf(phrase);
        if (hasNote && note && phrase.length === 1 && (/^notes?$/iu.test(text) || (from < note.right + charWidth * 2 && to > note.left - charWidth * 2 && to <= valueLeft))) {
          cells.push(cell(row, 1, text, { columnHeader: true }));
          continue;
        }
        if (to <= labelRight + tolerance) {
          label.push(text);
          continue;
        }
        const positions = span(from, to);
        if (positions.length === 0) continue;
        // Dates printed close together over neighbouring columns ("September 30, December 31,") are
        // one date per column, not one heading over both: split where each date starts, when that
        // gives one date per column. A heading without dates ("Nine months ended") spans.
        const parts = positions.length > 1 ? datesOf(phrase) : null;
        if (parts && parts.length === positions.length) {
          parts.forEach((tokens, index) => cells.push(cell(row, firstValue + positions[index]!, textOf(tokens), { columnHeader: true })));
          continue;
        }
        cells.push(cell(row, firstValue + positions[0]!, text, { columnHeader: true, colSpan: positions.at(-1)! - positions[0]! + 1 }));
      }
      if (label.length) cells.push(cell(row, 0, label.join(' ')));
    });
    // A column whose own header lines print two different years is headed twice over: its period
    // is not known, so the table is not read.
    const ownYears = kept.map((_, position) => new Set(cells.filter((item) => item.columnHeader && item.col === firstValue + position && item.colSpan === 1).flatMap((item) => [...item.text.matchAll(/(?<![\d,.])(?:19|20)\d{2}(?![\d,.])/gu)].map((match) => match[0]))));
    if (ownYears.some((years) => years.size > 1)) continue;

    // Body: captions wrapped onto a line of their own joined to the line with the figures.
    const rows: Array<{ label: string; note: string; values: string[] }> = [];
    for (let at = 0; at < body.length; at++) {
      const item = body[at]!;
      const values = kept.map((column) => item.values[column]?.text ?? '');
      const figures = values.some(Boolean);
      // A line without figures is all caption, however far right it runs; a figure over the
      // columns that no column could take is not caption.
      const caption = textOf(figures ? item.label : item.line.tokens.filter((token) => token !== item.note && !(kindOf(token.text) === 'figure' && token.xMax > labelRight + tolerance)));
      if (!figures) {
        const next = body[at + 1];
        const close = (other: Parsed) => Math.abs(other.line.yMax - item.line.yMax) <= fontHeight * 1.8;
        const nextCaption = next ? textOf(next.label) : '';
        if (next && hasValues(next) && close(next) && caption && nextCaption && (/^[a-z]/u.test(nextCaption) || CONNECTOR.test(caption))) {
          body[at + 1] = { ...next, label: [...item.label, ...next.label] };
          continue;
        }
        const previous = rows.at(-1);
        const before = body[at - 1];
        if (previous && before && hasValues(before) && close(before) && /^[a-z]/u.test(caption) && previous.label && !(next && hasValues(next) && close(next))) {
          previous.label = `${previous.label} ${caption}`;
          continue;
        }
      }
      rows.push({ label: caption, note: item.note?.text ?? '', values });
    }
    const top = header.length ? header : body;
    rows.forEach((row, at) => {
      const r = header.length + at;
      const section = row.values.every((value) => !value);
      if (row.label) cells.push(cell(r, 0, row.label, section ? { rowSection: true } : { rowHeader: true }));
      if (hasNote && row.note) cells.push(cell(r, 1, row.note));
      row.values.forEach((value, position) => {
        if (value) cells.push(cell(r, firstValue + position, value));
      });
    });
    const all = [...header, ...body].flatMap((item) => item.line.tokens);
    const lastLine = body.at(-1)!.line;
    out.push({
      bbox: [round(Math.min(...all.map((token) => token.xMin))), round(Math.min(...top.map((item) => item.line.yMin))), round(Math.max(...all.map((token) => token.xMax))), round(lastLine.yMax)],
      rows: header.length + rows.length,
      cols,
      cells,
    });
  }
  if (out.length === 0) return empty;
  const texts: PageText[] = parsed
    .filter((item) => !used.has(item))
    .map((item) => ({
      label: 'text',
      text: textOf(item.line.tokens),
      bbox: [round(Math.min(...item.line.tokens.map((token) => token.xMin))), round(item.line.yMin), round(Math.max(...item.line.tokens.map((token) => token.xMax))), round(item.line.yMax)],
    }));
  return { tables: out, texts };
}

/**
 * Words whose boxes cover half of one another: more than a stray accent. Closely set lines overlap
 * by a third, since a box is as tall as the font, not the letters; a signature's rule is no word.
 */
function overprinted(words: Word[]): boolean {
  const sorted = words.filter((word) => /[\p{L}\p{N}]/u.test(word.text)).sort((a, b) => a.yMin - b.yMin);
  let overlaps = 0;
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    for (let j = i + 1; j < sorted.length && sorted[j]!.yMin < a.yMax; j++) {
      const b = sorted[j]!;
      const width = Math.min(a.xMax, b.xMax) - Math.max(a.xMin, b.xMin);
      const height = Math.min(a.yMax, b.yMax) - Math.max(a.yMin, b.yMin);
      if (width <= 0 || height <= 0) continue;
      const smaller = Math.min((a.xMax - a.xMin) * (a.yMax - a.yMin), (b.xMax - b.xMin) * (b.yMax - b.yMin));
      if (width * height > 0.5 * smaller && ++overlaps >= 3) return true;
    }
  }
  return false;
}

/**
 * A run of words that is only dates ("March 31, June 30,", "31 March 2026 30 June 2025", "2026
 * 2025"), cut where each date starts; null when anything else is printed among them.
 */
function datesOf(tokens: Token[]): Token[][] | null {
  const day = /^\d{1,2}(?:st|nd|rd|th)?,?$/u;
  const parts: Token[][] = [];
  let current: Token[] = [];
  let hasMonth = false;
  let hasYear = false;
  for (const [index, token] of tokens.entries()) {
    const month = MONTH.test(token.text);
    const year = YEAR.test(token.text.replace(/,$/u, ''));
    if (!month && !year && !day.test(token.text)) return null;
    // A date starts at its month ("March 31"), at its day when the month follows ("31 March"), or,
    // among bare years, at each year.
    const next = tokens[index + 1];
    const dayFirst = day.test(token.text) && next !== undefined && MONTH.test(next.text);
    const afterItsDay = current.length > 0 && day.test(current.at(-1)!.text) && !hasMonth;
    const starts = (month && !afterItsDay) || dayFirst || (year && hasYear);
    if (starts && current.length > 0) {
      parts.push(current);
      current = [];
      hasMonth = false;
      hasYear = false;
    }
    current.push(token);
    hasMonth ||= month;
    hasYear ||= year;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Figures the page prints (not years or note references): how much a table reading has to account for. */
export function printedFigures(page: WordsPage): number {
  return page.words.filter((word) => kindOf(word.text) === 'figure' && !YEAR.test(word.text) && (/[,.]/u.test(word.text) || word.text.replace(/\D/gu, '').length >= 3)).length;
}

/** The vertical gap between two statements printed side by side must be at least this many times the median word height. */
const SIDE_GAP_HEIGHTS = 2.5;
/** Each side must print at least this many figures. */
const SIDE_MIN_FIGURES = 12;

/**
 * Rule T4: a page that sets two statements side by side (equity and liabilities | assets, whose
 * captions and figures `wordsGrid` refuses to join on one line) is cut at the widest empty vertical
 * band near its middle, or else where the second side's captions begin, and each side read on its own. The band must run the whole height of the
 * text, but for a few words (a signature line or a footer) that cross it. The two tables come back assets first, as a balance
 * sheet reads top to bottom (R6); a page whose halves are not an assets side and an equity and
 * liabilities side, or where either half is not a table with two value columns, is not split.
 * Returns the tables and the title block lines, or null.
 */
export function readSides(page: WordsPage, isStatementTable: (table: PageTable) => boolean): WordsGrid | null {
  if (page.words.length === 0) return null;
  const height = median(page.words.map((word) => word.yMax - word.yMin));
  if (!(height > 0)) return null;
  const left = Math.min(...page.words.map((word) => word.xMin));
  const right = Math.max(...page.words.map((word) => word.xMax));
  // The band must be empty down the page, but a line of signatures or a footer may run across it:
  // a few crossing words are allowed, assigned to the side holding most of them.
  const allowed = Math.max(2, Math.floor(page.words.length * 0.02));
  const runs: Array<{ from: number; to: number }> = [];
  let run: { from: number; to: number } | null = null;
  const end = left + (right - left) * 0.7;
  for (let x = left + (right - left) * 0.3; x <= end; x += 1) {
    const crossing = page.words.filter((word) => word.xMin < x && word.xMax > x).length;
    if (crossing > allowed) run = null;
    else if (run) run.to = x;
    else runs.push((run = { from: x, to: x }));
  }
  // Widest band first; the first whose two sides are an assets side and an equity and liabilities side wins.
  const wide = runs.filter((item) => item.to - item.from >= height * SIDE_GAP_HEIGHTS).sort((a, b) => b.to - b.from - (a.to - a.from)).slice(0, 4);
  for (const middle of [...wide.map((band) => (band.from + band.to) / 2), ...captionEdges(page, left, right)]) {
    const halves = [page.words.filter((word) => (word.xMin + word.xMax) / 2 < middle), page.words.filter((word) => (word.xMin + word.xMax) / 2 >= middle)];
    if (halves.some((words) => printedFigures({ ...page, words }) < SIDE_MIN_FIGURES)) continue;
    const grids = halves.map((words) => wordsGrid({ ...page, words }));
    if (grids.some((grid) => !grid.tables.some(isStatementTable))) continue;
    const found = assetsFirst(grids as [WordsGrid, WordsGrid]);
    if (found) return { tables: found.flatMap((grid) => grid.tables.filter(isStatementTable)), texts: grids.flatMap((grid) => grid.texts) };
  }
  return null;
}

/** Lines that must begin a caption at one left edge for it to be the second side's margin. */
const EDGE_MIN_LINES = 6;

/**
 * Where a second side's captions begin: left edges near the middle that many lines share, the most
 * shared first. Finds the cut on a page whose sides stand too close for an empty band (CHBL).
 */
function captionEdges(page: WordsPage, left: number, right: number): number[] {
  const starts = page.words.filter((word) => /^[A-Z][a-z(]|^[A-Z]{3}/u.test(word.text) && word.xMin > left + (right - left) * 0.3 && word.xMin < left + (right - left) * 0.7).map((word) => word.xMin);
  const edges = new Map<number, number>();
  for (const x of starts) edges.set(Math.round(x), starts.filter((other) => Math.abs(other - x) <= 1).length);
  const shared = [...edges].filter(([, count]) => count >= EDGE_MIN_LINES).sort((a, b) => b[1] - a[1]);
  return shared.filter(([x], index) => !shared.slice(0, index).some(([other]) => Math.abs(other - x) <= 2)).slice(0, 3).map(([x]) => x - 1.5);
}

/** The two sides' grids, the assets side first; null unless one is the assets and the other the equity and liabilities. */
function assetsFirst([first, second]: [WordsGrid, WordsGrid]): [WordsGrid, WordsGrid] | null {
  // The heading ("ASSETS") may be a cell of the table or a line above it.
  const text = (grid: WordsGrid) => [...grid.tables.flatMap((table) => table.cells.map((cell) => cell.text)), ...grid.texts.map((item) => item.text)].join(' ').toLowerCase();
  const asset = (grid: WordsGrid) => /\bassets\b/u.test(text(grid)) && !/\bliabilit/u.test(text(grid));
  const equity = (grid: WordsGrid) => /\bliabilit/u.test(text(grid)) && !/\btotal\s+assets\b|\bnon[-\s]?current\s+assets\b|\bcurrent\s+assets\b/u.test(text(grid));
  return asset(first) && equity(second) ? [first, second] : asset(second) && equity(first) ? [second, first] : null;
}

/** A word box this much taller than wide (for a word of three letters or more) belongs to text turned a quarter. */
const TURNED_RATIO = 1.5;
/** Share of the page's longer words that must be turned for the page to be read as turned. */
const TURNED_SHARE = 0.6;

/**
 * A landscape statement printed on a portrait page has its text turned a quarter: every line is a
 * column of the box coordinates, and no baseline can be found. The page's words are turned upright:
 * text reading bottom to top (the usual landscape print) is turned a quarter clockwise, text reading
 * top to bottom a quarter counter-clockwise. The direction is read from the order the words come in
 * (a line's words advance along the text). A page whose text is not mostly turned, or whose
 * direction cannot be told, is returned as it is.
 */
export function uprightWords(page: WordsPage): WordsPage {
  const long = page.words.filter((word) => word.text.length >= 3);
  const turned = long.filter((word) => word.yMax - word.yMin > TURNED_RATIO * (word.xMax - word.xMin));
  if (long.length === 0 || turned.length / long.length < TURNED_SHARE) return page;
  // Words printed the usual way (a running footer, a page number) have no place among the turned
  // lines: they would be read as the first words of the captions beside them. They and every word
  // on their baselines are set aside.
  const wide = long.filter((word) => word.xMax - word.xMin > word.yMax - word.yMin);
  const flat = wide.filter((word) => wide.filter((other) => Math.abs(other.yMin - word.yMin) < 0.5 && Math.abs(other.yMax - word.yMax) < 0.5).length >= 4);
  const kept = page.words.filter((word) => !flat.some((other) => word.yMin < other.yMax && word.yMax > other.yMin));
  let up = 0;
  let down = 0;
  for (let index = 1; index < kept.length; index++) {
    const [previous, word] = [kept[index - 1]!, kept[index]!];
    // Consecutive words of one line share their column of x.
    if (Math.abs(word.xMin - previous.xMin) > 1) continue;
    if (word.yMin < previous.yMin) up++;
    else if (word.yMin > previous.yMin) down++;
  }
  if (up === down) return page;
  const words: Word[] = kept.map((word) =>
    up > down
      ? { text: word.text, xMin: page.height - word.yMax, xMax: page.height - word.yMin, yMin: word.xMin, yMax: word.xMax }
      : { text: word.text, xMin: word.yMin, xMax: word.yMax, yMin: page.width - word.xMax, yMax: page.width - word.xMin },
  );
  return { width: page.height, height: page.width, words };
}
