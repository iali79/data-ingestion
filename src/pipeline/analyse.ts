import { mkdtemp, rm } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { runCommand } from '../extraction.js';
import { bodyLooksLike, type Classification } from './classify.js';
import { figureLines, MIN_FIGURE_LINES } from '../statements/pages.js';
import { detectRotation, renderUpright, type Rotation } from './orientation.js';

/**
 * Stage 1 -- fast analysis. Looks at every page cheaply so later stages only spend real work on
 * the few pages that matter:
 * - the text layer (`pdftotext -layout`, milliseconds for a whole filing);
 * - how much of the page is covered by raster images (`pdfimages -list`), to tell a scanned
 *   page from a native one;
 * - for scanned pages only, the top strip OCRed at low resolution -- enough to read the page's
 *   title for the classifier, a fraction of the cost of OCRing the whole page.
 *
 * Native vs scanned is decided per page, not per document: a filing can be typed text with a
 * scanned auditor's report, or scanned statements behind a typed cover.
 */
export type PageKind = 'native' | 'scanned' | 'blank';

export interface PageAnalysis {
  pageNumber: number;
  kind: PageKind;
  /**
   * Layout text for a native page. For a scanned one: the OCRed title strip (or whole page, see
   * `ocrWholePages`), followed by the overlay text layer.
   */
  text: string;
  /** A scanned page's own text layer (page number, running title, a caption or two), if any. */
  overlay: string;
  /** Where `text` came from. */
  textSource: 'pdftotext' | 'ocr-strip' | 'ocr-page' | 'none';
  /**
   * The page's top strip read from its image, for a native page whose title is drawn as outlines and
   * so missing from the text layer (rule P8). Only titles are taken from it.
   */
  imageTitle?: string;
  chars: number;
  /** The clockwise turn that makes a scanned page upright, when it was scanned sideways or upside down (rule P7). Absent: upright. */
  rotation?: Rotation;
  /** Share of the page area covered by raster images, 0..1. */
  imageCoverage: number;
  width: number;
  height: number;
}

export interface DocumentAnalysis {
  pageCount: number;
  pages: PageAnalysis[];
  ms: number;
}

/**
 * A page with less text layer than this, on top of raster images, is a scan: the characters are an
 * overlay (page number, running title, a few captions) printed over a scanned image of the page.
 * Real native statement pages carry well over a thousand characters.
 */
const SCANNED_MAX_CHARS = 400;
/** Share of the page covered by images from which a sparse-text page counts as scanned. */
const SCANNED_MIN_COVERAGE = 0.15;
/** Resolution and height of the title strip OCRed on scanned pages. */
const STRIP_DPI = 150;
const STRIP_SHARE = 0.35;
const PAGE_DPI = 150;

export async function analysePdf(pdf: string): Promise<DocumentAnalysis> {
  const started = Date.now();
  const [text, images, sizes] = await Promise.all([
    runCommand('pdftotext', ['-layout', pdf, '-']),
    runCommand('pdfimages', ['-list', pdf]).catch(() => ({ stdout: '' })),
    runCommand('pdfinfo', ['-f', '1', '-l', '100000', pdf]),
  ]);
  const pageSizes = parsePageSizes(sizes.stdout);
  const texts = text.stdout.split('\f');
  if (texts.length > pageSizes.size && texts.at(-1)?.trim() === '') texts.pop();
  const coverage = imageCoverage(images.stdout, pageSizes);

  const pages: PageAnalysis[] = texts.map((pageText, index) => {
    const pageNumber = index + 1;
    const size = pageSizes.get(pageNumber) ?? { width: 612, height: 792 };
    const chars = pageText.replace(/\s+/gu, '').length;
    const covered = coverage.get(pageNumber) ?? 0;
    const kind: PageKind = covered >= SCANNED_MIN_COVERAGE && chars < SCANNED_MAX_CHARS ? 'scanned' : chars > 0 ? 'native' : 'blank';
    const overlay = kind === 'scanned' ? pageText.trim() : '';
    return { pageNumber, kind, text: pageText, overlay, textSource: chars > 0 ? 'pdftotext' : 'none', chars, imageCoverage: round(covered), ...size };
  });

  const scanned = pages.filter((page) => page.kind === 'scanned');
  if (scanned.length > 0) {
    await ocrPages(pdf, scanned, 'strip');
    await straightenPages(pdf, scanned);
  }
  return { pageCount: pages.length, pages, ms: Date.now() - started };
}

/**
 * OCR scanned pages in full (low resolution) when their title strips were not enough to find
 * the statements -- a title printed below the top third, or a strip too noisy to read.
 */
export async function ocrWholePages(pdf: string, pages: PageAnalysis[]): Promise<void> {
  await ocrPages(
    pdf,
    pages.filter((page) => page.kind === 'scanned' && page.textSource !== 'ocr-page'),
    'page',
  );
}

/**
 * Why a page's text layer cannot show the statement the page may print, if so:
 * - `drawn`: next to no text and no raster image, yet the page may carry a statement whose letters
 *   are drawn as outlines (or a blank-looking page that is not blank); only rendering shows it.
 * - `garbled`: a text layer most of whose words are not words: an embedded OCR of poor quality over
 *   a scan ("CO!\"OE NSED INTERIM STAmMENT"), or a font without a usable character map.
 */
export function unreadableTextLayer(page: Pick<PageAnalysis, 'kind' | 'chars' | 'imageCoverage' | 'text'>): 'drawn' | 'garbled' | null {
  if (page.kind === 'blank' || (page.kind === 'native' && page.chars < SCANNED_MAX_CHARS && page.imageCoverage < SCANNED_MIN_COVERAGE)) return 'drawn';
  if (page.kind !== 'native') return null;
  const words = page.text.split(/\s+/u).filter((token) => /[A-Za-z]/u.test(token));
  if (words.length < GARBLED_MIN_WORDS) return null;
  const garbled = words.filter((token) => !WORD.test(token.replace(/^[.,;:()[\]"'‘’“”*-]+|[.,;:()[\]"'‘’“”*-]+$/gu, ''))).length;
  return garbled / words.length >= GARBLED_SHARE ? 'garbled' : null;
}

/** A word as printed: letters (joined by an apostrophe, hyphen, slash or "&"), in lower, upper or title case, or up to three letters in any case. */
const WORD = /^(?:[a-z]+(?:['’\-/&][a-z]+)*|[A-Z]+(?:['’\-/&][A-Z]+)*|[A-Z][a-z]+(?:['’\-/&][A-Za-z][a-z]*)*|[A-Za-z]{1,3})$/u;
/** Latin-letter tokens needed to judge a layer; an Urdu page, or a page of figures, has few. */
const GARBLED_MIN_WORDS = 30;
/** Share of tokens that are not words from which a layer is garbled. Statement and report pages stay well under a quarter. */
const GARBLED_SHARE = 0.4;
/** OCR characters a drawn page's title strip must show; a blank page shows none, a page number a few. */
const DRAWN_MIN_CHARS = 40;

/**
 * Stage 1, second look, for a filing whose statements were not all found: pages whose text layer is
 * unreadable (`unreadableTextLayer`) are read as scans -- their title strip OCRed, and from then on
 * treated like any scanned page (whole-page OCR, a 300 dpi image for table extraction). A drawn
 * page keeps its text layer as the overlay, so nothing the layer printed is lost; one whose strip
 * OCR reads next to nothing stays as it was (blank, or a page number).
 * Returns whether any page changed.
 */
export async function readUnreadablePages(pdf: string, analysis: DocumentAnalysis): Promise<boolean> {
  const candidates = analysis.pages.flatMap((page) => {
    const why = unreadableTextLayer(page);
    // A garbled layer is not kept as an overlay: its stray figures and captions would count as the page's.
    return why ? [{ page, why, trial: { ...page, kind: 'scanned' as const, overlay: why === 'drawn' ? page.text.trim() : '' } }] : [];
  });
  if (candidates.length === 0) return false;
  await ocrPages(pdf, candidates.map((candidate) => candidate.trial), 'strip');
  let changed = false;
  for (const { page, why, trial } of candidates) {
    const read = trial.text.replace(/\s+/gu, '').length - trial.overlay.replace(/\s+/gu, '').length;
    if (why === 'drawn' && read < DRAWN_MIN_CHARS) continue;
    Object.assign(page, trial);
    changed = true;
  }
  return changed;
}

/** Words of four letters or more a strip must read before its page is taken to be upright. */
const READABLE_WORDS = 6;
/** Pages per filing for which all turns are tried when Tesseract's orientation check is unsure. */
const MAX_TURN_TRIES = 12;

/** How many words of an OCRed strip look like words; a page scanned sideways reads as noise. */
export function readableWords(text: string): number {
  return text.split(/\s+/u).filter((token) => token.length >= 4 && WORD.test(token.replace(/^[.,;:()[\]"'‘’“”*-]+|[.,;:()[\]"'‘’“”*-]+$/gu, ''))).length;
}

/**
 * Rule P7: a scanned page whose strip reads as noise is checked for its orientation at 300 dpi and,
 * when Tesseract is sure it is sideways or upside down, read again upright. The turn is kept only
 * if the strip then reads better; otherwise the page stays as it was.
 */
async function straightenPages(pdf: string, pages: PageAnalysis[]): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'orient-'));
  try {
    const queue = pages.filter((page) => readableWords(page.text) < READABLE_WORDS);
    let tries = MAX_TURN_TRIES;
    const lanes = Math.max(1, Math.min(availableParallelism(), queue.length));
    await Promise.all(
      Array.from({ length: lanes }, async () => {
        for (let page = queue.shift(); page; page = queue.shift()) {
          const sure = await detectRotation(pdf, page.pageNumber, path.join(dir, `o${page.pageNumber}`));
          // Tesseract cannot always tell (a low-resolution scan has too few characters): then each turn is
          // tried, within a bound, and one is taken only if its strip reads as a page (rule P7).
          const turns: Rotation[] = sure ? [sure] : tries-- > 0 ? [90, 270, 180] : [];
          let best: { turn: Rotation; trial: PageAnalysis } | null = null;
          for (const turn of turns) {
            const trial: PageAnalysis = { ...page, rotation: turn, text: page.overlay };
            await ocrPages(pdf, [trial], 'strip');
            if (readableWords(trial.text) > (best ? readableWords(best.trial.text) : readableWords(page.text))) best = { turn, trial };
          }
          if (best && (sure || readableWords(best.trial.text) >= READABLE_WORDS)) Object.assign(page, { rotation: best.turn, text: best.trial.text, textSource: best.trial.textSource });
        }
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Page-image title reads per filing (P8) and drawn-table pages read as scans per filing (P9): bounds on a second look. */
const MAX_TITLE_READS = 12;
const MAX_DRAWN_TABLES = 8;
/** A page with a real title and fewer figure lines than this prints its table as drawn outlines (P9). */
const DRAWN_TABLE_FIGURE_LINES = 3;

/**
 * Stage 1, second look at a filing whose statements were not all found, for two kinds of native
 * page the text layer cannot fully show:
 * - P8: a page whose body is a statement's table but whose title is drawn as outlines, so it is
 *   missing from the text layer. The page's top strip is read from its image and only its title is
 *   taken from it; the page stays native and its figures come from its text layer.
 * - P9: a page with a real title over a table drawn as outlines (next to no figure lines). It is
 *   read as a scan, like a drawn page (P5).
 * `classification` is the one just made. Returns whether any page changed.
 */
export async function readDrawnStatements(pdf: string, analysis: DocumentAnalysis, classification: Classification): Promise<boolean> {
  const have = new Set(classification.statements.map((statement) => statement.statementType));
  const decisions = new Map(classification.pages.map((decision) => [decision.pageNumber, decision]));
  const titleless: Array<{ page: PageAnalysis; anchors: number }> = [];
  const emptyTables: PageAnalysis[] = [];
  for (const page of analysis.pages) {
    const decision = decisions.get(page.pageNumber);
    if (page.kind !== 'native' || page.imageTitle !== undefined || !decision || decision.selected) continue;
    if (decision.reasons.some((reason) => reason.endsWith(': title without a statement table')) && figureLines(page.text) < DRAWN_TABLE_FIGURE_LINES) emptyTables.push(page);
    else if (decision.reasons.includes('no statement title in the heading')) {
      const body = bodyLooksLike(page.text);
      if (body && !have.has(body.type)) titleless.push({ page, anchors: body.anchors });
    }
  }
  let changed = false;
  const reads = titleless.sort((a, b) => b.anchors - a.anchors).slice(0, MAX_TITLE_READS);
  if (reads.length > 0) {
    const trials = reads.map(({ page }) => ({ page, trial: { ...page, overlay: '', rotation: undefined } as PageAnalysis }));
    await ocrPages(pdf, trials.map((item) => item.trial), 'strip');
    for (const { page, trial } of trials) {
      page.imageTitle = trial.text;
      changed = true;
    }
  }
  const drawn = emptyTables.slice(0, MAX_DRAWN_TABLES).map((page) => ({ page, trial: { ...page, kind: 'scanned' as const, overlay: page.text.trim() } }));
  if (drawn.length > 0) {
    await ocrPages(pdf, drawn.map((item) => item.trial), 'strip');
    for (const { page, trial } of drawn) {
      if (trial.text.replace(/\s+/gu, '').length - trial.overlay.replace(/\s+/gu, '').length < DRAWN_MIN_CHARS) continue;
      Object.assign(page, trial);
      changed = true;
    }
  }
  return changed;
}

async function ocrPages(pdf: string, pages: PageAnalysis[], mode: 'strip' | 'page'): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'analyse-'));
  try {
    const queue = [...pages];
    const lanes = Math.max(1, Math.min(availableParallelism(), queue.length));
    await Promise.all(
      Array.from({ length: lanes }, async () => {
        for (let page = queue.shift(); page; page = queue.shift()) {
          const dpi = mode === 'strip' ? STRIP_DPI : PAGE_DPI;
          const prefix = path.join(dir, `p${page.pageNumber}-${mode}`);
          const crop = mode === 'strip' ? ['-x', '0', '-y', '0', '-W', String(Math.ceil((page.width / 72) * dpi)), '-H', String(Math.ceil((page.height / 72) * dpi * STRIP_SHARE))] : [];
          // A page scanned sideways is turned upright first; the strip is then the top of the upright page.
          if (page.rotation) await renderUpright(pdf, page.pageNumber, dpi, page.rotation, prefix, mode === 'strip' ? STRIP_SHARE : 1);
          else await runCommand('pdftoppm', ['-f', String(page.pageNumber), '-l', String(page.pageNumber), '-r', String(dpi), '-gray', '-singlefile', ...crop, '-png', pdf, prefix]);
          const image = `${prefix}.png`;
          const result = await runTesseractLayout(image);
          // Keep the overlay text too: it can carry a caption or title the OCR misreads.
          page.text = page.overlay ? `${result}\n${page.overlay}` : result;
          page.textSource = mode === 'strip' ? 'ocr-strip' : 'ocr-page';
          await rm(image, { force: true });
        }
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Tesseract keeping line layout (`--psm 4`, one column of variable-size text), so a heading keeps
 * its words together and a statement row keeps its caption and figures on one line. One thread
 * per process: pages already run one per core, and tesseract's own OpenMP threads on top of that
 * oversubscribe the CPU until single pages take minutes.
 */
async function runTesseractLayout(image: string): Promise<string> {
  const { stdout } = await runCommand('tesseract', [image, 'stdout', '-l', 'eng', '--psm', '4'], 90_000, { OMP_THREAD_LIMIT: '1' });
  return stdout;
}

function parsePageSizes(info: string): Map<number, { width: number; height: number }> {
  const sizes = new Map<number, { width: number; height: number }>();
  for (const match of info.matchAll(/^Page\s+(\d+)\s+size:\s+([\d.]+)\s+x\s+([\d.]+)\s+pts/gmu)) {
    sizes.set(Number(match[1]), { width: Number(match[2]), height: Number(match[3]) });
  }
  return sizes;
}

/** Sum of image areas per page (in points, from pixel size and ppi) over the page area, capped at 1. */
function imageCoverage(list: string, sizes: Map<number, { width: number; height: number }>): Map<number, number> {
  const covered = new Map<number, number>();
  for (const line of list.split('\n').slice(2)) {
    const cells = line.trim().split(/\s+/u);
    if (cells.length < 14 || cells[2] !== 'image') continue;
    const [page, width, height, xppi, yppi] = [cells[0], cells[3], cells[4], cells[12], cells[13]].map(Number) as [number, number, number, number, number];
    const size = sizes.get(page);
    if (!size || !(xppi > 0) || !(yppi > 0)) continue;
    const area = ((width / xppi) * 72 * (height / yppi) * 72) / (size.width * size.height);
    covered.set(page, Math.min(1, (covered.get(page) ?? 0) + area));
  }
  return covered;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

