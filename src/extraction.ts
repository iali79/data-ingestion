import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { DocumentExtractionError } from './errors.js';
import { fetchDocument } from './http.js';
import { CELL, cellSheet, cellText, enlarge, eraseRules, formFigure, GAP, readPgm, writePgm, type Cell, type GreyImage, type OcrWord } from './ruled.js';

export type DocumentKind = 'pdf' | 'image' | 'html' | 'text' | 'csv' | 'spreadsheet' | 'unsupported';

export interface ExtractedPage {
  pageNumber: number;
  method: string;
  text: string;
  confidence: number;
}

export interface ExtractedDocument {
  kind: DocumentKind;
  method: string;
  contentType: string | null;
  text: string;
  confidence: number;
  pages: ExtractedPage[];
  /** The downloaded bytes this text came from; absent when extracted from a buffer directly. */
  source?: { byteLength: number; sha256: string };
  /**
   * Whether near-empty (scanned) pages went through OCR. `skipped` means they were left as
   * `sparse` because the text layer already held what was needed -- see `OcrPolicy`.
   */
  ocr?: 'complete' | 'skipped';
}

/**
 * When to OCR a PDF's near-empty pages.
 * - `always`: every sparse page, up front (notices, where any page may carry the entitlement).
 * - `if-needed`: read the text layer first and OCR only when `needsOcr` says the text layer is
 *   not enough. Readable filings -- the large majority -- then never touch tesseract.
 * - `leading`: only sparse pages among the first `pages`. A results notice is a one- or two-page
 *   covering letter (entitlements, book closure) followed by 10 to 40 pages of statements; the
 *   letter is all a payout is read from, so the statements are not OCR'd.
 * - `cells`: the first `pages` pages, with every ruled table row added after the page's text as one
 *   line of cells (src/ruled.ts). A disclosure of interest is one such table.
 */
export type OcrPolicy =
  | { mode: 'always' }
  | { mode: 'if-needed'; needsOcr: (document: ExtractedDocument) => boolean }
  | { mode: 'leading'; pages: number }
  | { mode: 'cells'; pages: number };

/** Whether a document's first `pages` pages carry text (native or OCR'd), so `leading` OCR has nothing left to do. */
export function leadingPagesRead(document: ExtractedDocument, pages: number): boolean {
  return document.pages.slice(0, pages).every((page) => page.method !== 'sparse');
}

/**
 * Version of the page text this module produces. Bump it whenever the text for the same document
 * would change -- OCR resolution, tesseract mode, the sparse-page threshold -- so text saved in the
 * document corpus under an older version is extracted again instead of reused.
 */
export const TEXT_VERSION = 1;

const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 120_000;
/** A page with less native text than this is treated as a scan and sent to OCR. */
const SPARSE_PAGE_CHARS = 80;

/** Downloads a document from an allowlisted host, within the size limit. */
export async function downloadDocument(url: string, siteHost: string | null = null): Promise<{ buffer: Buffer; contentType: string | null }> {
  const response = await fetchDocument(url, siteHost);
  const declaredLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_DOCUMENT_BYTES) {
    await response.body?.cancel();
    throw new DocumentExtractionError('document_too_large', `document exceeds ${MAX_DOCUMENT_BYTES} bytes`);
  }
  return { buffer: await readResponseWithLimit(response, MAX_DOCUMENT_BYTES), contentType: response.headers.get('content-type') };
}

const FINANCIALS_PORTAL_FILE = /^https:\/\/financials\.psx\.com\.pk\/lib\/DownloadPDF\.php\?id=(\d+)$/u;
/** Room after the index pointer for the padding some scanners append. */
const FILE_END_BYTES = 2048;

/**
 * The filing's PDF. The financials portal answers some filings with an empty 200, with the words
 * "Requested File does not exist", or with a file cut short, for weeks or for good; PSX's data portal
 * keeps the same document under the same number, so that copy is read instead. Missing from both is a
 * failed download to retry later, not a document type that will never be readable.
 */
export async function downloadFiling(sourceUrl: string): Promise<Buffer> {
  const number = FINANCIALS_PORTAL_FILE.exec(sourceUrl)?.[1];
  const refused: unknown[] = [];
  let cutShort: Buffer | null = null;
  for (const url of number ? [sourceUrl, `https://dps.psx.com.pk/download/document/${number}.pdf`] : [sourceUrl]) {
    try {
      const { buffer } = await downloadDocument(url);
      if (buffer.subarray(0, 4).toString('ascii') === '%PDF') {
        // A whole PDF ends with a pointer to its index. Without one it may still open, so it is kept
        // for when the other copy is no better.
        if (buffer.includes('startxref', -FILE_END_BYTES)) return buffer;
        cutShort ??= buffer;
      } else {
        const missing = buffer.length === 0 || /^\s*Requested File does not exist/u.test(buffer.subarray(0, 100).toString('latin1'));
        refused.push(missing
          ? new DocumentExtractionError('download_failed', 'the portal has no file for this filing')
          : new DocumentExtractionError('unsupported_type', 'the filing is not a PDF'));
      }
    } catch (error) {
      refused.push(error);
    }
  }
  if (cutShort) return cutShort;
  // The second site's answer is why the filing could not be read at all, so it is reported too.
  const [first, second] = refused;
  if (second instanceof Error && first instanceof DocumentExtractionError) throw new DocumentExtractionError(first.code, `${first.message}; the data portal: ${second.message}`);
  throw first;
}

export async function downloadAndExtractDocument(url: string, ocr: OcrPolicy = { mode: 'always' }, siteHost: string | null = null): Promise<ExtractedDocument> {
  const { buffer, contentType } = FINANCIALS_PORTAL_FILE.test(url) ? { buffer: await downloadFiling(url), contentType: 'application/pdf' } : await downloadDocument(url, siteHost);
  const document = await extractDocument(buffer, { url, contentType, ocr });
  document.source = { byteLength: buffer.byteLength, sha256: createHash('sha256').update(buffer).digest('hex') };
  return document;
}

export async function extractDocument(
  buffer: Buffer,
  options: { url?: string; contentType?: string | null; ocr?: OcrPolicy },
): Promise<ExtractedDocument> {
  const kind = detectDocumentKind(buffer, options);
  if (kind === 'unsupported') {
    throw new DocumentExtractionError('unsupported_type', 'unsupported document type');
  }
  if (options.ocr?.mode === 'cells' && (kind === 'pdf' || kind === 'image')) return extractCells(buffer, kind, options.contentType ?? null, options.ocr.pages);
  if (kind === 'pdf') return extractPdf(buffer, options.contentType ?? null, options.ocr ?? { mode: 'always' });
  if (kind === 'image') return extractImage(buffer, extensionForKind(kind, options.url), options.contentType ?? null);
  if (kind === 'spreadsheet') return extractSpreadsheet(buffer, options.contentType ?? null);

  const decoded = buffer.toString('utf8');
  const text = kind === 'html' ? htmlToText(decoded) : decoded;
  const confidence = text.trim().length > 0 ? 0.8 : 0.2;
  return {
    kind,
    method: kind,
    contentType: options.contentType ?? null,
    text,
    confidence,
    pages: [{ pageNumber: 1, method: kind, text, confidence }],
  };
}

export function detectDocumentKind(
  buffer: Buffer,
  options: { url?: string; contentType?: string | null } = {},
): DocumentKind {
  const type = (options.contentType ?? '').split(';')[0]!.trim().toLowerCase();
  const ext = (options.url ? path.extname(new URL(options.url, 'https://local.invalid').pathname) : '').toLowerCase();
  const head = buffer.subarray(0, 12);

  if (head.subarray(0, 4).toString('ascii') === '%PDF') return 'pdf';
  if (head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return 'image';
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image';
  if (head.subarray(0, 4).toString('ascii') === 'GIF8') return 'image';
  if (head.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00]))) return 'image';
  if (head.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))) return 'image';
  if (head.subarray(0, 2).toString('ascii') === 'BM') return 'image';
  if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') return 'image';
  if (head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    return ext === '.xlsx' || type.includes('spreadsheet') || buffer.includes(Buffer.from('xl/'))
      ? 'spreadsheet'
      : 'unsupported';
  }
  if (head.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    return ext === '.xls' || type.includes('excel') ? 'spreadsheet' : 'unsupported';
  }

  if (type === 'application/pdf' || ext === '.pdf') return 'pdf';
  if (type.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.tif', '.tiff'].includes(ext)) return 'image';
  if (type.includes('spreadsheet') || type.includes('excel') || ['.xls', '.xlsx'].includes(ext)) return 'spreadsheet';
  if (type === 'text/csv' || ext === '.csv') return 'csv';
  if (type === 'text/plain' || ext === '.txt') return 'text';
  if (type === 'text/html' || ext === '.html' || ext === '.htm' || looksLikeHtml(buffer)) return 'html';
  return 'unsupported';
}

async function extractPdf(buffer: Buffer, contentType: string | null, policy: OcrPolicy): Promise<ExtractedDocument> {
  const dir = await mkdtemp(path.join(tmpdir(), 'report-'));
  try {
    const pdf = path.join(dir, 'source.pdf');
    await writeFile(pdf, buffer);
    const native = await runCommand('pdftotext', ['-layout', pdf, '-']);
    const nativePages = native.stdout.split(/\f/u);
    if (nativePages.at(-1)?.trim() === '') nativePages.pop();
    const pages: ExtractedPage[] = nativePages.map((text, index) => {
      const dense = text.trim().length >= SPARSE_PAGE_CHARS;
      return { pageNumber: index + 1, method: dense ? 'pdftotext' : 'sparse', text, confidence: dense ? 0.85 : 0.35 };
    });

    const sparse = pages.filter((page) => page.text.trim().length < SPARSE_PAGE_CHARS);
    const textOnly = (): ExtractedDocument => ({
      kind: 'pdf',
      method: 'pdftotext',
      contentType,
      text: pages.map((page) => page.text).join('\f'),
      confidence: averageConfidence(pages),
      pages,
      ocr: sparse.length > 0 ? 'skipped' : 'complete',
    });
    if (sparse.length === 0) return textOnly();
    if (policy.mode === 'if-needed' && !policy.needsOcr(textOnly())) return textOnly();

    const toOcr = policy.mode === 'leading' ? sparse.filter((page) => page.pageNumber <= policy.pages) : sparse;
    let replacements = new Map<number, { text: string; confidence: number }>();
    if (toOcr.length > 0 && (await commandAvailable('tesseract'))) {
      replacements = await ocrPdfPages(
        pdf,
        dir,
        toOcr.map((page) => page.pageNumber),
      ).catch(() => new Map<number, { text: string; confidence: number }>());
      for (const page of toOcr) {
        const replacement = replacements.get(page.pageNumber);
        if (replacement && replacement.text.trim().length > page.text.trim().length) {
          page.method = 'tesseract';
          page.text = replacement.text;
          page.confidence = replacement.confidence;
        }
      }
    }

    const usesOcr = pages.some((page) => page.method === 'tesseract');
    return {
      kind: 'pdf',
      method: usesOcr ? 'pdftotext+tesseract' : 'pdftotext',
      contentType,
      text: pages.map((page) => page.text).join('\f'),
      confidence: averageConfidence(pages),
      pages,
      // A page OCR could not read is `skipped` too, so saved text missing it is extracted again
      // rather than reused as if complete. A page OCR read as blank stays sparse but counts as done.
      ocr: toOcr.length < sparse.length || toOcr.some((page) => !replacements.has(page.pageNumber)) ? 'skipped' : 'complete',
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function ocrPdfPages(
  pdf: string,
  dir: string,
  pageNumbers: number[],
): Promise<Map<number, { text: string; confidence: number }>> {
  const prefix = path.join(dir, 'page');
  for (const [first, last] of contiguousRanges(pageNumbers)) {
    await runCommand('pdftoppm', ['-f', String(first), '-l', String(last), '-png', '-r', '200', pdf, prefix]);
  }

  const filesByPage = new Map<number, string>();
  for (const file of await readdir(dir)) {
    const match = /^page-0*(\d+)\.png$/u.exec(file);
    if (match) filesByPage.set(Number(match[1]), path.join(dir, file));
  }

  // Each Actions runner is its own machine, so OCR every core's worth of pages at once -- tesseract is
  // single-threaded per page and this is the whole cost of a scanned filing.
  const out = new Map<number, { text: string; confidence: number }>();
  const queue = pageNumbers.filter((pageNumber) => filesByPage.has(pageNumber));
  const lanes = Math.max(1, Math.min(availableParallelism(), queue.length));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        // A page that fails is left out on its own; the others keep their text.
        const result = await runTesseract(filesByPage.get(next)!).catch(() => null);
        if (result) out.set(next, result);
      }
    }),
  );
  return out;
}

/**
 * A document read for its ruled tables: each page's text with its columns kept, then a line per table
 * row with its cells apart (`CELL`). A page with its own text layer gives its own words; a scan or an
 * image is read with the table's rules painted out, and the cells again on a sheet where they stand apart.
 */
async function extractCells(buffer: Buffer, kind: 'pdf' | 'image', contentType: string | null, limit: number): Promise<ExtractedDocument> {
  const dir = await mkdtemp(path.join(tmpdir(), 'report-cells-'));
  try {
    const source = path.join(dir, 'source');
    await writeFile(source, buffer);
    const native = kind === 'pdf' ? (await runCommand('pdftotext', ['-layout', '-l', String(limit), source, '-'])).stdout.split(/\f/u) : [];
    const files = kind === 'pdf' ? await renderPdf(source, dir, limit) : [await greyPicture(source, dir)];
    // A form is about 800 pixels wide; a page at 300 dpi has type three times its size.
    const scale = kind === 'pdf' ? 3 : 1;
    const pages: ExtractedPage[] = [];
    for (const [index, file] of files.entries()) {
      const { image, rows } = eraseRules(readPgm(await readFile(file)), scale);
      const own = native[index]?.trim().length ?? 0;
      if (own >= SPARSE_PAGE_CHARS) {
        const words = rows.length > 0 ? await nativeWords(source, index + 1) : [];
        const cells = rows.flatMap((row, i) => row.edges.slice(1).map((right, k) => ({ row: i, left: row.edges[k]!, right, top: row.top, bottom: row.bottom })));
        pages.push({ pageNumber: index + 1, method: 'pdftotext', text: withCells(native[index]!, rows.length, cells, (cell) => cellText(cell, words, 0)), confidence: 0.85 });
        continue;
      }
      const enlarged = scale === 1 ? 3 : 1;
      const read = async (picture: GreyImage, name: string) => {
        const out = path.join(dir, `${name}-${index}.pgm`);
        await writeFile(out, writePgm(enlarge(picture, enlarged)));
        return (await runCommand('tesseract', [out, 'stdout', '-l', 'eng', '--psm', '11', 'tsv'], COMMAND_TIMEOUT_MS, { OMP_THREAD_LIMIT: '1' })).stdout;
      };
      const page = layoutFromTsv(await read(image, 'page'));
      let text = page.text;
      if (rows.length > 0) {
        const { sheet, cells } = cellSheet(image, rows, scale);
        const words = tsvWords(await read(sheet, 'cells')).map((w) => ({ text: w.text, left: w.left / enlarged, top: w.top / enlarged, width: w.width / enlarged, height: w.height / enlarged }));
        text = withCells(text, rows.length, cells, (cell) => (scale === 1 ? formFigure(sheet, cell) : null) ?? cellText(cell, words, GAP * scale));
      }
      pages.push({ pageNumber: index + 1, method: 'tesseract', text, confidence: page.confidence });
    }
    return { kind, method: 'cells', contentType, text: pages.map((page) => page.text).join('\f'), confidence: averageConfidence(pages), pages };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function withCells(text: string, rows: number, cells: Cell[], read: (cell: Cell) => string): string {
  const lines = Array.from({ length: rows }, (_, row) => cells.filter((cell) => cell.row === row).map(read));
  return [text, ...lines.filter((line) => line.some(Boolean)).map((line) => `${CELL}${line.join(CELL)}${CELL}`)].join('\n');
}

async function renderPdf(pdf: string, dir: string, limit: number): Promise<string[]> {
  await runCommand('pdftoppm', ['-l', String(limit), '-gray', '-r', '300', pdf, path.join(dir, 'page')]);
  const files = (await readdir(dir)).filter((file) => /^page-\d+\.pgm$/u.test(file));
  return files.sort((a, b) => Number(/\d+/u.exec(a)![0]) - Number(/\d+/u.exec(b)![0])).map((file) => path.join(dir, file));
}

/** An image as an 8-bit grey PGM on white. */
async function greyPicture(file: string, dir: string): Promise<string> {
  const command = await imageMagickCommand();
  if (!command) throw new DocumentExtractionError('extract_failed', 'ImageMagick is not installed');
  const out = path.join(dir, 'picture.pgm');
  await runCommand(command, [`${file}[0]`, '-background', 'white', '-alpha', 'remove', '-colorspace', 'Gray', '-depth', '8', `pgm:${out}`]);
  return out;
}

/** The words of a page's own text layer and where they stand, in pixels at 300 dpi. */
async function nativeWords(pdf: string, page: number): Promise<OcrWord[]> {
  const { stdout } = await runCommand('pdftotext', ['-bbox', '-f', String(page), '-l', String(page), pdf, '-']);
  const at = 300 / 72;
  return [...stdout.matchAll(/<word xMin="([\d.-]+)" yMin="([\d.-]+)" xMax="([\d.-]+)" yMax="([\d.-]+)">([^<]*)<\/word>/gu)].map((m) => {
    const [left, top, right, bottom] = m.slice(1, 5).map((v) => Number(v) * at) as [number, number, number, number];
    const text = m[5]!.replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&quot;/gu, '"').replace(/&#39;|&apos;/gu, "'").replace(/&amp;/gu, '&');
    return { text, left, top, width: right - left, height: bottom - top };
  });
}

/**
 * An image document: PSX notices filed as scanned pages, and nothing else in practice. Most are PSX's
 * own e-form, a GIF about 800 pixels wide whose ruled table OCR reads badly at that size ("ANDLEES
 * [ausaR", a date run into the nature). Measured on 2026-11-06 against such a notice: enlarged three
 * times and read word by word (`--psm 11`), with the lines rebuilt from where each word sits
 * (`layoutFromTsv`), every field of its row came out right; the plain reading gave the parser
 * nothing. The image is enlarged only when ImageMagick is installed (the workflows install it);
 * without it the original is read the same way.
 */
async function extractImage(buffer: Buffer, ext: string, contentType: string | null): Promise<ExtractedDocument> {
  const dir = await mkdtemp(path.join(tmpdir(), 'report-image-'));
  try {
    const file = path.join(dir, `source${ext || '.png'}`);
    await writeFile(file, buffer);
    const enlarged = await enlargeImage(file, path.join(dir, 'enlarged.png'));
    const result = await runTesseractLayout(enlarged ?? file);
    const method = enlarged ? 'tesseract-layout-3x' : 'tesseract-layout';
    return {
      kind: 'image',
      method,
      contentType,
      text: result.text,
      confidence: result.confidence,
      pages: [{ pageNumber: 1, method: 'tesseract', text: result.text, confidence: result.confidence }],
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** How much an image is enlarged before OCR; see `extractImage`. */
const IMAGE_SCALE = '300%';

let imageMagick: Promise<string | null> | null = null;

/** ImageMagick's command: `magick` (version 7) or `convert` (6, Ubuntu's package), or null when neither is installed. */
function imageMagickCommand(): Promise<string | null> {
  imageMagick ??= (async () => {
    for (const command of ['magick', 'convert']) if (await commandAvailable(command, '-version')) return command;
    return null;
  })();
  return imageMagick;
}

/** `file` enlarged and greyed into `out`, or null when ImageMagick is missing or fails (the caller reads the original). */
async function enlargeImage(file: string, out: string): Promise<string | null> {
  const command = await imageMagickCommand();
  if (!command) return null;
  // `[0]`: the first frame. A GIF can hold several, and ImageMagick would write one file per frame.
  return runCommand(command, [`${file}[0]`, '-filter', 'Lanczos', '-resize', IMAGE_SCALE, '-colorspace', 'Gray', out]).then(
    () => out,
    () => null,
  );
}

/** OCR word by word, then the lines rebuilt with their columns (`layoutFromTsv`). */
export async function runTesseractLayout(file: string): Promise<{ text: string; confidence: number }> {
  const result = await runCommand('tesseract', [file, 'stdout', '-l', 'eng', '--psm', '11', 'tsv'], COMMAND_TIMEOUT_MS, { OMP_THREAD_LIMIT: '1' });
  return layoutFromTsv(result.stdout);
}

/** The words of tesseract's TSV output with their boxes. */
function tsvWords(tsv: string): Array<OcrWord & { confidence: number }> {
  return tsv.split(/\r?\n/u).slice(1).flatMap((row) => {
    const columns = row.split('\t');
    // Level 5 is a word; the others are pages, blocks, paragraphs and lines.
    if (columns.length < 12 || columns[0] !== '5') return [];
    const text = columns.slice(11).join('\t').trim();
    const [left, top, width, height, confidence] = columns.slice(6, 11).map(Number) as [number, number, number, number, number];
    if (!text || ![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return [];
    return [{ text, left, top, width, height, confidence: Number.isFinite(confidence) ? confidence : -1 }];
  });
}

/**
 * Page text rebuilt from tesseract's word boxes. `--psm 11` reads a ruled table's words well but puts
 * each on a line of its own; here words whose middles sit within half a line height of each other
 * are one line again, in order across the page, each starting at the column its left edge implies
 * (one column per median character width). The insider parser reads a row by those columns.
 */
export function layoutFromTsv(tsv: string): { text: string; confidence: number } {
  const read = tsvWords(tsv);
  const confidences = read.map((w) => w.confidence).filter((c) => c >= 0);
  const words = read.map((w) => ({ ...w, mid: w.top + w.height / 2 }));
  if (words.length === 0) return { text: '', confidence: 0.2 };
  const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
  const lineHeight = median(words.map((w) => w.height));
  const charWidth = Math.max(1, median(words.map((w) => w.width / w.text.length)));

  const lines: Array<{ mid: number; words: typeof words }> = [];
  for (const word of [...words].sort((a, b) => a.mid - b.mid)) {
    const line = lines.at(-1);
    if (line && Math.abs(word.mid - line.mid) <= lineHeight / 2) {
      line.words.push(word);
      line.mid += (word.mid - line.mid) / line.words.length;
    } else {
      lines.push({ mid: word.mid, words: [word] });
    }
  }
  const text = lines
    .map((line) => {
      let out = '';
      for (const word of [...line.words].sort((a, b) => a.left - b.left)) {
        const column = Math.round(word.left / charWidth);
        out += ' '.repeat(out.length === 0 ? column : Math.max(1, column - out.length)) + word.text;
      }
      return out;
    })
    .join('\n');
  const confidence = confidences.length > 0 ? Number((confidences.reduce((sum, v) => sum + v, 0) / confidences.length / 100).toFixed(4)) : 0.2;
  return { text, confidence };
}

async function extractSpreadsheet(buffer: Buffer, contentType: string | null): Promise<ExtractedDocument> {
  const XLSX = await import('@e965/xlsx');
  const book = XLSX.read(buffer, { type: 'buffer' });
  const sheets = book.SheetNames.map((name) => ({ name, csv: XLSX.utils.sheet_to_csv(book.Sheets[name]!) }));
  const text = sheets.map((sheet) => `# ${sheet.name}\n${sheet.csv}`).join('\n\n');
  return {
    kind: 'spreadsheet',
    method: 'xlsx',
    contentType,
    text,
    confidence: text.trim().length > 0 ? 0.9 : 0.2,
    pages: sheets.map((sheet, index) => ({ pageNumber: index + 1, method: 'xlsx', text: sheet.csv, confidence: 0.9 })),
  };
}

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style[\s\S]*?<\/style>/giu, ' ')
    .replace(/<\/(tr|p|div|li|h[1-6])>/giu, '\n')
    .replace(/<\/(td|th)>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/\s+\n/gu, '\n')
    .replace(/[ \t]{2,}/gu, ' ');
}

function looksLikeHtml(buffer: Buffer): boolean {
  return /<(html|table|body|div)\b/iu.test(buffer.subarray(0, 512).toString('utf8'));
}

function extensionForKind(kind: DocumentKind, url?: string): string {
  if (url) {
    const ext = path.extname(new URL(url, 'https://local.invalid').pathname);
    if (ext) return ext;
  }
  return kind === 'image' ? '.png' : '';
}

function averageConfidence(pages: Array<{ confidence: number }>): number {
  if (pages.length === 0) return 0;
  return Number((pages.reduce((sum, page) => sum + page.confidence, 0) / pages.length).toFixed(4));
}

async function readResponseWithLimit(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new DocumentExtractionError('document_too_large', `document exceeds ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, size);
}

export async function runTesseract(file: string): Promise<{ text: string; confidence: number }> {
  // One thread per process: pages are already OCR'd one per core (ocrPdfPages), and tesseract's
  // default OpenMP threads on top of that oversubscribed the runner -- 3-page notices took over
  // the 120 s command timeout and lost their OCR (the 2026-11-02 notice sample: 231 of 614).
  const result = await runCommand('tesseract', [file, 'stdout', '-l', 'eng', '--psm', '6', 'tsv'], COMMAND_TIMEOUT_MS, { OMP_THREAD_LIMIT: '1' });
  return parseTesseractTsv(result.stdout);
}

/**
 * Fails fast if any extraction tool is missing. Without tesseract, scanned pages would silently
 * yield no text -- a degraded result that still looks like a success -- so a runner that can't
 * OCR must not take work at all.
 */
export async function assertToolchain(): Promise<void> {
  const missing: string[] = [];
  // Poppler's tools reject `--version` (exit 1) and only accept `-v`; tesseract takes `--version`.
  for (const [tool, flag] of [['pdftotext', '-v'], ['pdftoppm', '-v'], ['tesseract', '--version']] as const) {
    if (!(await commandAvailable(tool, flag))) missing.push(tool);
  }
  if (missing.length > 0) throw new Error(`extraction toolchain incomplete: ${missing.join(', ')} not available`);
}

export async function commandAvailable(command: string, versionFlag = '--version'): Promise<boolean> {
  return runCommand(command, [versionFlag]).then(
    () => true,
    () => false,
  );
}

function contiguousRanges(values: number[]): Array<[number, number]> {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  const ranges: Array<[number, number]> = [];
  for (const value of sorted) {
    const current = ranges.at(-1);
    if (current && value === current[1] + 1) current[1] = value;
    else ranges.push([value, value]);
  }
  return ranges;
}

export function parseTesseractTsv(tsv: string): { text: string; confidence: number } {
  const lines = new Map<string, string[]>();
  const confidences: number[] = [];
  for (const row of tsv.split(/\r?\n/u).slice(1)) {
    const columns = row.split('\t');
    if (columns.length < 12) continue;
    const word = columns.slice(11).join('\t').trim();
    if (!word) continue;
    const confidence = Number(columns[10]);
    if (Number.isFinite(confidence) && confidence >= 0) confidences.push(confidence);
    const key = columns.slice(1, 5).join(':');
    const words = lines.get(key) ?? [];
    words.push(word);
    lines.set(key, words);
  }
  const text = [...lines.values()].map((words) => words.join(' ')).join('\n');
  const confidence =
    confidences.length > 0
      ? Number((confidences.reduce((sum, value) => sum + value, 0) / confidences.length / 100).toFixed(4))
      : 0.2;
  return { text, confidence };
}

export function runCommand(command: string, args: string[], timeoutMs = COMMAND_TIMEOUT_MS, env?: Record<string, string>): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env: { ...process.env, ...env } } : {}) });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new DocumentExtractionError('extract_failed', `${command} timed out`)));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)));
    child.on('error', (error: NodeJS.ErrnoException) =>
      finish(() =>
        reject(
          new DocumentExtractionError(
            'extract_failed',
            error.code === 'ENOENT' ? `${command} is not installed` : `${command} failed to start`,
          ),
        ),
      ),
    );
    child.on('close', (code) => {
      if (code === 0) finish(() => resolve({ stdout: Buffer.concat(stdout).toString('utf8') }));
      else {
        const detail = Buffer.concat(stderr).toString('utf8').slice(0, 200);
        finish(() => reject(new DocumentExtractionError('extract_failed', `${command} exited ${code}: ${detail}`)));
      }
    });
  });
}
