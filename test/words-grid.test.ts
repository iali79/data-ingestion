import { describe, expect, it } from 'vitest';
import { buildStatementTable } from '../src/pipeline/normalize.js';
import { doclingUnusable, fromSidecar, readUnusablePages, type PageTable, type PageTables } from '../src/pipeline/tables.js';
import { parseBboxPages, wordsGrid, type Word, type WordsPage } from '../src/pipeline/words-grid.js';

// An invented company's statements, laid out as a text layer prints them: 7 pt type, 4.4 pt per
// character, captions from x = 60, a note column around x = 330, figures right-aligned at 400 and
// 470 with a closing bracket hanging 2.6 pt past the digits.
const HEIGHT = 7;
const CHAR = 4.4;

function left(text: string, x: number, y: number): Word[] {
  const out: Word[] = [];
  for (const part of text.split(' ')) {
    out.push({ text: part, xMin: x, xMax: x + part.length * CHAR, yMin: y - HEIGHT, yMax: y });
    x += part.length * CHAR + 2;
  }
  return out;
}

function right(text: string, edge: number, y: number): Word {
  const xMax = text.endsWith(')') ? edge + 2.6 : edge;
  return { text, xMin: xMax - text.length * CHAR, xMax, yMin: y - HEIGHT, yMax: y };
}

/** A body line: caption, optional note, and one figure (or '' for none) per column at 400 and 470. */
function row(y: number, caption: string, note: string, first: string, second: string): Word[] {
  const out = caption ? left(caption, 60, y) : [];
  if (note) out.push(...left(note, 330 - (note.length * CHAR) / 2, y));
  if (first) out.push(first === '-' ? { text: '-', xMin: 390, xMax: 393, yMin: y - HEIGHT, yMax: y } : right(first, 400, y));
  if (second) out.push(second === '-' ? { text: '-', xMin: 460, xMax: 463, yMin: y - HEIGHT, yMax: y } : right(second, 470, y));
  return out;
}

const balanceSheet: Word[] = [
  ...left('Example Mills Limited', 60, 60),
  ...left('Condensed Interim Statement of Financial Position', 60, 72),
  // A title line running on into the columns is the title, not a column header.
  ...left('As at March 31, 2026 (un-audited) with comparative figures as at June 30, 2025', 60, 84),
  // Two dates set close enough to read as one phrase; each belongs to its own column.
  ...left('March 31,', 362, 100),
  ...left('June 30,', 405, 100),
  right('2026', 396, 110),
  right('2025', 466, 110),
  ...left('(Un-audited)', 352, 120),
  ...left('(Audited)', 430, 120),
  ...left('Note', 321, 130),
  ...left('(Rupees in ‘000)', 372, 130),
  ...row(145, 'ASSETS', '', '', ''),
  ...row(155, 'Non-current assets', '', '', ''),
  ...row(165, 'Property, plant and equipment', '5', '1,234,567', '1,100,200'),
  ...row(175, 'Long term deposits', '', '12,300', '-'),
  ...row(185, '', '', '1,246,867', '1,100,200'),
  ...row(195, 'Current assets', '', '', ''),
  ...row(205, 'Stock-in-trade', '6', '450,000', '390,500'),
  // A caption wrapped onto two lines, the figures on the second.
  ...row(215, 'Advances, deposits and', '', '', ''),
  ...row(223, 'other receivables', '', '75,500', '60,250'),
  ...row(233, 'Cash and bank balances', '', '14,633', '9,050'),
  ...row(243, '', '', '540,133', '459,800'),
  ...row(253, 'TOTAL ASSETS', '', '1,787,000', '1,560,000'),
  ...row(268, 'EQUITY AND LIABILITIES', '', '', ''),
  ...row(278, 'Share capital', '7', '100,000', '100,000'),
  ...row(288, 'Accumulated loss', '', '(12,400)', '(15,600)'),
  // A long caption ending close to its note reference.
  ...left('Long term financing from associated undertaking', 60, 298),
  ...left('8', 328, 298),
  right('1,699,400', 400, 298),
  right('1,475,600', 470, 298),
  ...row(313, 'TOTAL EQUITY AND LIABILITIES', '', '1,787,000', '1,560,000'),
  ...left('The annexed notes 1 to 20 form an integral part of these statements.', 60, 335),
];

const page: WordsPage = { width: 612, height: 792, words: balanceSheet };

function cellText(table: PageTable, rowIndex: number, col: number): string {
  return table.cells.find((cell) => cell.row === rowIndex && cell.col === col)?.text ?? '';
}

describe('words grid (rule T2)', () => {
  it('reads a statement from word boxes into a grid stage 5 reads unchanged', () => {
    const grid = wordsGrid(page);
    expect(grid.tables).toHaveLength(1);
    const statement = buildStatementTable(
      { statementType: 'balance_sheet', basis: 'unknown', pages: [1] },
      [{ pageNumber: 1, method: 'pdf-words', width: 612, height: 792, texts: grid.texts, tables: grid.tables }],
      { periodEnded: '2026-03-31' },
    );
    expect(statement.method).toBe('pdf-words');
    expect(statement.title).toBe('Example Mills Limited Condensed Interim Statement of Financial Position As at March 31, 2026 (un-audited) with comparative figures as at June 30, 2025');
    expect(statement.unitScale).toBe(1000);
    expect(statement.columns.map((column) => `${column.periodEnd}:${column.kept}`)).toEqual(['2026-03-31:true', '2025-06-30:true']);
    expect(statement.rows.map((item) => [item.label, item.note, ...item.cells])).toEqual([
      ['Property, plant and equipment', '5', '1,234,567', '1,100,200'],
      ['Long term deposits', null, '12,300', '-'],
      ['', null, '1,246,867', '1,100,200'],
      ['Stock-in-trade', '6', '450,000', '390,500'],
      ['Advances, deposits and other receivables', null, '75,500', '60,250'],
      ['Cash and bank balances', null, '14,633', '9,050'],
      ['', null, '540,133', '459,800'],
      ['TOTAL ASSETS', null, '1,787,000', '1,560,000'],
      ['Share capital', '7', '100,000', '100,000'],
      ['Accumulated loss', null, '(12,400)', '(15,600)'],
      ['Long term financing from associated undertaking', '8', '1,699,400', '1,475,600'],
      ['TOTAL EQUITY AND LIABILITIES', null, '1,787,000', '1,560,000'],
    ]);
    expect(statement.rows[0]!.headings).toEqual(['ASSETS', 'Non-current assets']);
    expect(statement.rows[3]!.headings).toEqual(['Current assets']);
    expect(statement.rows[1]!.values).toEqual([12_300, 0]);
    expect(statement.rows[9]!.values).toEqual([-12_400, -15_600]);
    // Nothing below the last figure line is a row.
    expect(grid.texts.map((text) => text.text)).toContain('The annexed notes 1 to 20 form an integral part of these statements.');
  });

  it('leaves a cell empty when two figures on a line fall to one column, rather than choose', () => {
    // A text layer that prints two figures over one another at the first column's edge.
    const crowded = [...balanceSheet.filter((word) => word.yMax !== 233), ...left('Cash and bank balances', 60, 233), right('14,633', 400, 233), right('9,050', 399, 233)];
    const statement = buildStatementTable(
      { statementType: 'balance_sheet', basis: 'unknown', pages: [1] },
      [{ pageNumber: 1, method: 'pdf-words', width: 612, height: 792, ...wordsGrid({ ...page, words: crowded }) }],
      { periodEnded: '2026-03-31' },
    );
    // The line keeps no figure, so it reads as a heading over the total below it.
    expect(statement.rows.flatMap((item) => item.cells)).not.toContain('14,633');
    expect(statement.rows.find((item) => item.cells[0] === '540,133')!.headings).toEqual(['Cash and bank balances']);
  });

  it('gives up on a page whose figures do not line up in columns', () => {
    // Figures whose right edges drift a little more on every line: no column can be told apart.
    const drifting = Array.from({ length: 12 }, (_, index) => [...left(`Item ${index + 1}`, 60, 100 + index * 10), right('12,345', 380 + index * 3, 100 + index * 10), right('67,890', 450 + index * 3, 100 + index * 10)]).flat();
    expect(wordsGrid({ width: 612, height: 792, words: drifting }).tables).toEqual([]);
  });

  it('reads lines set so close that their boxes overlap by a third, above a signature rule', () => {
    const tight = balanceSheet.map((word) => ({ ...word, yMin: word.yMin - 5 }));
    const signed = [0, 1, 2].flatMap((n) => [...left('-sd-', 60 + n * 100, 360), { ...left('__________', 60 + n * 100, 361)[0]! }]);
    expect(wordsGrid({ ...page, words: [...tight, ...signed] }).tables).toHaveLength(1);
  });

  it('refuses a page with two text layers printed over one another', () => {
    // A template page under this page's words: its captions printed again a point or two off.
    const shifted = balanceSheet.filter((word) => word.yMax >= 145 && !/\d/u.test(word.text)).map((word) => ({ ...word, xMin: word.xMin + 1.5, xMax: word.xMax + 1.5, yMin: word.yMin + 1, yMax: word.yMax + 1 }));
    expect(wordsGrid({ ...page, words: [...balanceSheet, ...shifted] }).tables).toEqual([]);
  });

  it('refuses a column whose header lines print two different years', () => {
    const twice = [...balanceSheet, right('2025', 396, 113), right('2024', 466, 113)];
    expect(wordsGrid({ ...page, words: twice }).tables).toEqual([]);
  });

  it('refuses two statements printed side by side, whose figures would join the wrong captions', () => {
    const halves = Array.from({ length: 8 }, (_, index) => {
      const y = 150 + index * 10;
      return [...left(`Liability item ${index + 1}`, 30, y), right(`${index + 1}1,000`, 200, y), right(`${index + 1}2,000`, 260, y), ...left(`Asset item ${index + 1}`, 300, y), right(`${index + 1}3,000`, 480, y), right(`${index + 1}4,000`, 540, y)];
    }).flat();
    expect(wordsGrid({ width: 612, height: 792, words: [right('2026', 196, 130), right('2025', 256, 130), right('2026', 476, 130), right('2025', 536, 130), ...halves] }).tables).toEqual([]);
  });

  it('starts a second table at a second header block on the page', () => {
    const second = [
      ...left('Statement of Comprehensive Income', 60, 360),
      right('2026', 396, 372),
      right('2025', 466, 372),
      ...row(385, 'Profit for the period', '', '40,100', '35,000'),
      ...row(395, 'Other comprehensive income', '', '-', '-'),
      ...row(405, 'Total comprehensive income', '', '40,100', '35,000'),
    ];
    const grid = wordsGrid({ ...page, words: [...balanceSheet, ...second] });
    expect(grid.tables).toHaveLength(2);
    const [, comprehensive] = grid.tables;
    expect(cellText(comprehensive!, 0, 1)).toBe('2026');
    expect(cellText(comprehensive!, 1, 0)).toBe('Profit for the period');
    expect(cellText(comprehensive!, 3, 2)).toBe('35,000');
    expect(grid.texts.map((text) => text.text)).toContain('Statement of Comprehensive Income');
  });

  it('joins a caption whose second line carries no figures only when the text shows the break', () => {
    const words = [
      right('2026', 396, 90),
      right('2025', 466, 90),
      ...row(100, 'Revenue', '', '900,000', '800,000'),
      ...row(110, 'Cost of sales', '', '(600,000)', '(550,000)'),
      ...row(120, 'Gross profit', '', '300,000', '250,000'),
      // A heading, not a wrapped caption: the next caption starts a sentence.
      ...row(130, 'Taxation', '', '', ''),
      ...row(140, 'Current year', '', '(20,000)', '(18,000)'),
      ...row(150, 'Profit after tax for', '', '', ''),
      ...row(158, 'the period', '', '280,000', '232,000'),
    ];
    const [table] = wordsGrid({ width: 612, height: 792, words }).tables;
    const captions = table!.cells.filter((cell) => cell.col === 0).map((cell) => `${cell.text}${cell.rowSection ? ' (section)' : ''}`);
    expect(captions).toEqual(['Revenue', 'Cost of sales', 'Gross profit', 'Taxation (section)', 'Current year', 'Profit after tax for the period']);
  });

  it('reads pdftotext word boxes, cleaning what the text layer mangles', () => {
    const xml = [
      '<doc><page width="612.000000" height="792.000000">',
      '<word xMin="60.0" yMin="93.0" xMax="140.0" yMax="100.0">Proﬁt&#9;&#9;</word>',
      '<word xMin="300.0" yMin="93.0" xMax="340.0" yMax="100.0">\u0091000&amp;</word>',
      '</page><page width="595.0" height="842.0"></page></doc>',
    ].join('\n');
    const pages = parseBboxPages(xml);
    expect(pages.map((item) => `${item.width}x${item.height}:${item.words.length}`)).toEqual(['612x792:2', '595x842:0']);
    const [profit, unit] = pages[0]!.words;
    expect(profit!.text).toBe('Profit');
    // The tab leader is not part of the printed word: six characters at half the font height each.
    expect(profit!.xMax).toBe(81);
    expect(unit!.text).toBe('‘000&');
  });
});

describe('unusable Docling pages (rule T2)', () => {
  const printed: WordsPage = page;
  const docling = (tables: PageTable[], method: PageTables['method'] = 'docling-pdf'): PageTables => ({ pageNumber: 1, method, width: 612, height: 792, texts: [], tables });
  const tableOf = (lines: string[][]): PageTable => ({
    bbox: [60, 90, 470, 320],
    rows: lines.length,
    cols: lines[0]!.length,
    cells: lines.flatMap((line, r) => line.map((text, col) => ({ row: r, col, rowSpan: 1, colSpan: 1, text, columnHeader: r === 0, rowHeader: false, rowSection: false }))),
  });
  const good = tableOf([
    ['', '2026', '2025'],
    ['Property, plant and equipment', '1,234,567', '1,100,200'],
    ['Long term deposits', '12,300', '-'],
    ['Stock-in-trade', '450,000', '390,500'],
    ['Cash and bank balances', '14,633', '9,050'],
    ['Share capital', '100,000', '100,000'],
    ['Accumulated loss', '(12,400)', '(15,600)'],
  ]);
  // Docling's text for a font it cannot decode: "MT<code>" per glyph ("Property" and "1,234,567").
  const glyphs = tableOf([
    ['', 'MT50MT48MT50MT54', 'MT50MT48MT50MT53'],
    ['MT80MT114MT111MT112MT101MT114MT116MT121', 'MT49MT44MT50MT51MT52MT44MT53MT54MT55', 'MT49MT44MT49MT48MT48'],
  ]);
  // Every figure fused into the caption column: no value columns at all.
  const fused = tableOf([
    ['', ''],
    ['Property, plant and equipment 1,234,567 1,100,200', ''],
    ['Long term deposits 12,300 -', ''],
    ['Stock-in-trade 450,000 390,500', ''],
  ]);

  it('judges a page by its own reading, and never a scanned page', () => {
    expect(doclingUnusable(docling([good]), printed)).toBeNull();
    expect(doclingUnusable(docling([glyphs]), printed)).toBe('glyph-codes');
    expect(doclingUnusable(docling([fused]), printed)).toBe('no-statement-table');
    expect(doclingUnusable(docling([]), printed)).toBe('no-statement-table');
    // A page that prints few figures is not one Docling failed to read.
    expect(doclingUnusable(docling([]), { ...printed, words: balanceSheet.filter((word) => !/\d{3}/u.test(word.text)) })).toBeNull();
    expect(doclingUnusable(docling([glyphs], 'docling-ocr'), printed)).toBeNull();
    // An undecodable font outside the tables (a logo, a footer) leaves the tables readable.
    expect(doclingUnusable({ ...docling([good]), texts: [{ label: 'page_footer', text: 'MT69MT120MT97MT109', bbox: [60, 760, 200, 770] }] }, printed)).toBeNull();
  });

  it('replaces only the unusable native pages, leaving every other page exactly as Docling read it', () => {
    const empty = { width: 612, height: 792, texts: [] };
    const sidecar = {
      schemaVersion: 1,
      native: [{ index: 1, ...empty, texts: [{ label: 'section_header', text: 'MT69MT120MT97MT109', bbox: [60, 60, 200, 72] as [number, number, number, number] }], tables: [glyphs] }, { index: 2, ...empty, tables: [good] }],
      images: [{ file: 'scan-30.png', ...empty, tables: [glyphs] }],
      seconds: {},
    };
    const mapped = fromSidecar(sidecar, { nativePdf: 'native.pdf', nativePages: [12, 13], images: [{ file: '/work/scan-30.png', pageNumber: 30 }] });
    const before = JSON.stringify(mapped);
    const read = readUnusablePages(mapped, new Map([[12, printed], [13, printed], [30, printed]]));
    expect(JSON.stringify(mapped)).toBe(before);
    expect(read.pages.map((item) => `${item.pageNumber}:${item.method}`)).toEqual(['12:pdf-words', '13:docling-pdf', '30:docling-ocr']);
    expect(read.pages[1]).toBe(mapped.pages[1]);
    expect(read.pages[2]).toBe(mapped.pages[2]);
    expect(read.pages[0]!.texts.map((text) => text.text)).toContain('Condensed Interim Statement of Financial Position');
    expect(cellText(read.pages[0]!.tables[0]!, 6, 2)).toBe('1,234,567');
  });

  it('keeps Docling when the word boxes give nothing better or belong to another page size', () => {
    const mapped = { pages: [docling([fused])], seconds: {} };
    const sparse: WordsPage = { width: 612, height: 792, words: Array.from({ length: 25 }, (_, index) => right('12,345', 100 + index * 20, 100 + index * 15)) };
    expect(readUnusablePages(mapped, new Map([[1, sparse]])).pages[0]).toBe(mapped.pages[0]);
    expect(readUnusablePages(mapped, new Map([[1, { ...printed, width: 842, height: 595 }]])).pages[0]).toBe(mapped.pages[0]);
  });
});
