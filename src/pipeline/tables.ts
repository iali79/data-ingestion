import { readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { runCommand } from '../extraction.js';
import { columnLayout, parseFigure, toGrid } from './normalize.js';
import type { PageSubset } from './subset.js';
import { parseBboxPages, printedFigures, readSides, uprightWords, wordsGrid, type WordsPage } from './words-grid.js';

/**
 * Stage 4 -- table extraction. Runs the Docling sidecar (`python -m docstage tables`) over the page
 * subset and maps its output back to the filing's page numbers. A native page whose Docling reading
 * is unusable is read again from its word boxes (rule T2, words-grid.ts).
 *
 * The sidecar is located through the environment, so the same code runs on a runner and locally:
 *   DOCSTAGE_PYTHON  python executable with docling installed (default: python3)
 *   DOCSTAGE_PATH    directory containing the `docstage` package (default: ./python)
 *   DOCLING_MODELS   directory of verified Docling models (required)
 *   TESSERACT        tesseract executable for scanned pages (default: tesseract)
 */
export interface TableCell {
  row: number;
  col: number;
  rowSpan: number;
  colSpan: number;
  text: string;
  columnHeader: boolean;
  rowHeader: boolean;
  rowSection: boolean;
}

export interface PageTable {
  /** [left, top, right, bottom] in points, top-left origin. */
  bbox: [number, number, number, number];
  rows: number;
  cols: number;
  cells: TableCell[];
}

export interface PageText {
  label: string;
  text: string;
  bbox: [number, number, number, number];
}

export interface PageTables {
  pageNumber: number;
  /** `pdf-words`: a native page read from its text layer's word boxes, Docling's grid being unusable (T2). */
  method: 'docling-pdf' | 'docling-ocr' | 'pdf-words' | 'ocr-words';
  width: number;
  height: number;
  texts: PageText[];
  tables: PageTable[];
}

export interface TableExtraction {
  pages: PageTables[];
  seconds: Record<string, number>;
}

interface SidecarPage {
  width: number;
  height: number;
  texts: PageText[];
  tables: PageTable[];
}

interface SidecarOutput {
  schemaVersion: number;
  native: Array<SidecarPage & { index: number }>;
  images: Array<SidecarPage & { file: string }>;
  seconds: Record<string, number>;
}

const SIDECAR_TIMEOUT_MS = 30 * 60_000;

export async function extractTables(subset: PageSubset, dir: string, statementPages?: ReadonlySet<number>): Promise<TableExtraction> {
  if (!subset.nativePdf && subset.images.length === 0) return { pages: [], seconds: {} };
  const models = process.env.DOCLING_MODELS;
  if (!models) throw new Error('DOCLING_MODELS is not set');
  const out = path.join(dir, 'docstage.json');
  const args = ['-m', 'docstage', 'tables', '--models', models, '--threads', String(availableParallelism()), '--out', out];
  if (subset.nativePdf) args.push('--native', subset.nativePdf);
  for (const image of subset.images) args.push('--image', image.file);
  args.push('--tesseract', process.env.TESSERACT ?? 'tesseract');
  await runCommand(process.env.DOCSTAGE_PYTHON ?? 'python3', args, SIDECAR_TIMEOUT_MS, {
    PYTHONPATH: process.env.DOCSTAGE_PATH ?? path.resolve('python'),
    HF_HUB_OFFLINE: '1',
  });
  const sidecar = fromSidecar(JSON.parse(await readFile(out, 'utf8')) as SidecarOutput, subset);
  const extraction = await readUnusableScans(sidecar, subset, statementPages);
  if (!subset.nativePdf) return extraction;
  const words = new Map<number, WordsPage>();
  try {
    const xml = (await runCommand('pdftotext', ['-bbox', subset.nativePdf, '-'])).stdout;
    parseBboxPages(xml).forEach((page, index) => {
      const pageNumber = subset.nativePages[index];
      if (pageNumber !== undefined) words.set(pageNumber, page);
    });
  } catch {
    // No word boxes: every page keeps Docling's reading.
    return extraction;
  }
  return readUnusablePages(extraction, words);
}

/**
 * Rule T5: other readings of a native page the table model did read, from its word boxes, for when the
 * statement on it delivers no figure: its two sides apart, then the page whole. A grid can look usable
 * and still have fused the halves of a balance sheet set side by side (CHBL, SNGP). `pagePdf` is the
 * page on its own, as subset.ts cuts it.
 */
export async function wordReadings(page: PageTables, pagePdf: string): Promise<PageTables[]> {
  if (page.method !== 'docling-pdf') return [];
  const [found] = await runCommand('pdftotext', ['-bbox', pagePdf, '-']).then(({ stdout }) => parseBboxPages(stdout), () => []);
  if (!found) return [];
  const upright = uprightWords(found);
  return [readSides(upright, statementTable), wordsGrid(upright)]
    .filter((grid) => grid !== null && grid.tables.some(statementTable))
    .map((grid) => ({ ...page, method: 'pdf-words' as const, width: upright.width, height: upright.height, texts: grid!.texts, tables: grid!.tables }));
}

const OCR_WORDS_TIMEOUT_MS = 120_000;
/** The resolution subset.ts renders scanned pages at; the word boxes' pixels are points at this many per inch. */
const SCAN_DPI = 300;

/**
 * Rule T3: a scanned page whose table the table model did not find (no ruling lines: it reads each
 * row as a list item and drops the figures) is read from the OCR's own word boxes, as T2 reads a text
 * layer's: rows by baseline, value columns by the aligned right edges of the figures. Taken only
 * when it gives a statement table, and the figures still pass every check (V6). Pages the table
 * model read well, and pages that are not a statement's (notes), are never touched.
 */
export async function readUnusableScans(extraction: TableExtraction, subset: PageSubset, statementPages?: ReadonlySet<number>): Promise<TableExtraction> {
  const pages: PageTables[] = [];
  for (const page of extraction.pages) {
    const image = page.method === 'docling-ocr' && (!statementPages || statementPages.has(page.pageNumber)) && !page.tables.some(statementTable) ? subset.images.find((item) => item.pageNumber === page.pageNumber) : undefined;
    const words = image ? await ocrWords(image.file) : null;
    const grid = words ? wordsGrid(words) : null;
    pages.push(grid?.tables.some(statementTable) && words ? { ...page, method: 'ocr-words', width: words.width, height: words.height, texts: grid.texts, tables: grid.tables } : page);
  }
  return { ...extraction, pages };
}

/** One scanned page's word boxes from Tesseract, in points; null when it cannot be read. */
async function ocrWords(image: string): Promise<WordsPage | null> {
  try {
    const [{ stdout }, png] = await Promise.all([
      runCommand(process.env.TESSERACT ?? 'tesseract', [image, 'stdout', '-l', 'eng', '--psm', '6', 'tsv'], OCR_WORDS_TIMEOUT_MS, { OMP_THREAD_LIMIT: '1' }),
      readFile(image),
    ]);
    // The PNG header holds the pixel size at bytes 16 to 24.
    const size = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    return parseTsvWords(stdout, size, SCAN_DPI);
  } catch {
    return null;
  }
}

/** Tesseract's TSV (one row per word: level 5, pixel box, confidence, text) as a page of word boxes in points. */
export function parseTsvWords(tsv: string, size: { width: number; height: number }, dpi: number): WordsPage {
  const scale = 72 / dpi;
  const words: WordsPage['words'] = [];
  for (const line of tsv.split('\n')) {
    const cells = line.split('\t');
    if (cells.length < 12 || cells[0] !== '5') continue;
    const [left, top, width, height] = [cells[6], cells[7], cells[8], cells[9]].map(Number) as [number, number, number, number];
    const text = cells.slice(11).join('\t').trim();
    if (!text || Number(cells[10]) < 0 || ![left, top, width, height].every(Number.isFinite)) continue;
    words.push({ text, xMin: left * scale, yMin: top * scale, xMax: (left + width) * scale, yMax: (top + height) * scale });
  }
  return { width: size.width * scale, height: size.height * scale, words };
}

/** Docling's text for a font it cannot decode: one "MT<character code>" per glyph. */
const GLYPH_CODES = /(?:MT\d{2,3}){3,}/u;
/** Entries a usable statement table has in its caption column and in each of at least two value columns. */
const MIN_CELLS = 5;
/** Figures a page's text layer must print before a grid without them counts as having missed them. */
const MIN_PRINTED_FIGURES = 4 * MIN_CELLS;

/**
 * Rule T2: Docling's reading of a native page is unusable when its tables' text is glyph codes, or when no
 * table it found has a caption column and two value columns of figures although the page's text
 * layer prints many figures. Scanned pages are never judged here: they have no text layer.
 */
export function doclingUnusable(page: PageTables, words: WordsPage): 'glyph-codes' | 'no-statement-table' | null {
  if (page.method !== 'docling-pdf') return null;
  // Only the tables count: a page whose logo or footer font is undecodable has readable tables.
  if (page.tables.some((table) => table.cells.some((cell) => GLYPH_CODES.test(cell.text)))) return 'glyph-codes';
  if (printedFigures(words) < MIN_PRINTED_FIGURES) return null;
  return page.tables.some(statementTable) ? null : 'no-statement-table';
}

/** A caption column and two value columns, each with at least MIN_CELLS entries. */
function statementTable(table: PageTable): boolean {
  const grid = toGrid(table);
  const layout = columnLayout(grid);
  const count = (col: number, test: (text: string) => boolean) => {
    let n = 0;
    for (let r = grid.bodyStart; r < grid.rows; r++) if (test(grid.cell(r, col).replace(/\s+/gu, ' ').trim())) n++;
    return n;
  };
  const captions = count(layout.label, (text) => /[a-z]{3}/iu.test(text) && parseFigure(text) === null);
  const valued = layout.values.filter((col) => count(col, (text) => text !== '' && parseFigure(text) !== null) >= MIN_CELLS);
  return captions >= MIN_CELLS && valued.length >= 2;
}

/**
 * Each native page Docling read unusably (T2) is read from its word boxes instead, when they give
 * something better: any table with two value columns where Docling's text is glyph codes, a
 * statement table where Docling found none. Every other page is returned exactly as Docling read it.
 */
export function readUnusablePages(extraction: TableExtraction, words: Map<number, WordsPage>): TableExtraction {
  const pages = extraction.pages.map((page) => {
    const found = words.get(page.pageNumber);
    // The word boxes must be of the same page geometry as Docling's, or the title block (matched
    // to the table by position) would not line up.
    if (!found || Math.abs(found.width - page.width) > 1 || Math.abs(found.height - page.height) > 1) return page;
    const why = doclingUnusable(page, found);
    if (!why) return page;
    // A landscape statement on a portrait page has its text turned: read upright (T4).
    const upright = uprightWords(found);
    let grid = wordsGrid(upright);
    // Two statements side by side, which the whole page's grid refuses: each side read on its own (T4).
    if (grid.tables.length === 0) grid = readSides(upright, statementTable) ?? grid;
    if (grid.tables.length === 0 || (why === 'no-statement-table' && !grid.tables.some(statementTable))) return page;
    return { ...page, method: 'pdf-words' as const, width: upright.width, height: upright.height, texts: grid.texts, tables: grid.tables };
  });
  return { ...extraction, pages };
}

/** Maps the sidecar's pages (native.pdf page index, image file) back to the filing's page numbers. */
export function fromSidecar(output: SidecarOutput, subset: PageSubset): TableExtraction {
  if (output.schemaVersion !== 1) throw new Error(`docstage schema ${output.schemaVersion} is not supported`);
  const pages: PageTables[] = [];
  for (const page of output.native) {
    const pageNumber = subset.nativePages[page.index - 1];
    if (pageNumber === undefined) continue;
    pages.push({ pageNumber, method: 'docling-pdf', width: page.width, height: page.height, texts: page.texts, tables: page.tables });
  }
  for (const page of output.images) {
    const image = subset.images.find((item) => path.basename(item.file) === page.file);
    if (!image) continue;
    pages.push({ pageNumber: image.pageNumber, method: 'docling-ocr', width: page.width, height: page.height, texts: page.texts, tables: page.tables });
  }
  pages.sort((a, b) => a.pageNumber - b.pageNumber);
  return { pages, seconds: output.seconds };
}
