/**
 * Ruled tables in scanned pages. A form's ruling lines touch the text in its cells, and OCR then reads
 * the line as part of the first character: on PSX's own e-form "1000" came back as "L000" and "12.01"
 * as "l12.01" (4,800 image notices gave no trade for this reason, December 2026). Here the lines are
 * found, painted out before OCR, and kept: they say exactly which cell each word belongs to.
 */

export interface GreyImage {
  width: number;
  height: number;
  /** One byte per pixel, 0 black to 255 white, row by row. */
  data: Uint8Array;
}

export interface TableRow {
  top: number;
  bottom: number;
  /** Left edge of each cell and the right edge of the last: one more than there are cells. */
  edges: number[];
}

export interface OcrWord {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Marks the cells of a ruled row in page text. Not a character OCR produces, so it cannot be mistaken for text. */
export const CELL = '\u2502';

/** A form drawn by a computer rules its outer border in light grey; a scan's paper can be nearly that dark, so it gets a stricter limit. */
const DARK_DRAWN = 215;
const DARK_SCANNED = 170;

/** A binary PGM (P5, 8 bit), as pdftoppm and ImageMagick write it. */
export function readPgm(file: Buffer): GreyImage {
  const header = /^P5\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+255\s/u.exec(file.subarray(0, 512).toString('latin1'));
  if (!header) throw new Error('not an 8-bit binary PGM');
  const [width, height] = [Number(header[1]), Number(header[2])];
  const data = new Uint8Array(file.subarray(header[0].length, header[0].length + width * height));
  if (data.length !== width * height) throw new Error('truncated PGM');
  return { width, height, data };
}

export function writePgm(image: GreyImage): Buffer {
  return Buffer.concat([Buffer.from(`P5\n${image.width} ${image.height}\n255\n`, 'latin1'), image.data]);
}

interface Segment {
  /** Position across the line (y of a horizontal, x of a vertical), and its extent along it. */
  at: number;
  from: number;
  to: number;
}

/** Runs of dark pixels at least `least` long, along rows (`horizontal`) or columns. */
function darkRuns(image: GreyImage, horizontal: boolean, least: number, dark: number): Segment[] {
  const { width, height, data } = image;
  const [lanes, length] = horizontal ? [height, width] : [width, height];
  const out: Segment[] = [];
  for (let lane = 0; lane < lanes; lane += 1) {
    let from = -1;
    for (let i = 0; i <= length; i += 1) {
      const ink = i < length && data[horizontal ? lane * width + i : i * width + lane]! < dark;
      if (ink && from < 0) from = i;
      if (!ink && from >= 0) {
        if (i - from >= least) out.push({ at: lane, from, to: i });
        from = -1;
      }
    }
  }
  return out;
}

/** Neighbouring runs of one drawn line, which is several pixels thick and drifts on a tilted scan, as one. */
function joinLines(runs: Segment[], reach: number): Segment[] {
  const lines: Array<{ first: number; last: number; from: number; to: number }> = [];
  for (const run of [...runs].sort((a, b) => a.at - b.at)) {
    const line = lines.find((l) => run.at - l.last <= reach && run.from <= l.to + 3 * reach && run.to >= l.from - 3 * reach);
    if (line) {
      line.last = run.at;
      line.from = Math.min(line.from, run.from);
      line.to = Math.max(line.to, run.to);
    } else lines.push({ first: run.at, last: run.at, from: run.from, to: run.to });
  }
  return lines.map((l) => ({ at: (l.first + l.last) / 2, from: l.from, to: l.to }));
}

/**
 * `image` without its ruling lines, and the rows of cells they drew. `scale` is the text size against
 * PSX's e-form (1 for its GIFs, 3 for a page rendered at 300 dpi), which sets how long a line must be
 * to be a rule and not the stem of a letter.
 */
export function eraseRules(image: GreyImage, scale: number): { image: GreyImage; rows: TableRow[] } {
  const dark = scale === 1 ? DARK_DRAWN : DARK_SCANNED;
  const horizontals = darkRuns(image, true, Math.round(45 * scale), dark);
  const verticals = darkRuns(image, false, Math.round(18 * scale), dark);
  const data = new Uint8Array(image.data);
  const paint = (x: number, y: number) => {
    if (x >= 0 && y >= 0 && x < image.width && y < image.height) data[y * image.width + x] = 255;
  };
  // The pixel on either side carries the line's soft edge.
  for (const run of horizontals) for (let x = run.from; x < run.to; x += 1) for (let d = -1; d <= 1; d += 1) paint(x, run.at + d);
  for (const run of verticals) for (let y = run.from; y < run.to; y += 1) for (let d = -1; d <= 1; d += 1) paint(run.at + d, y);

  const reach = Math.round(3 * scale);
  const across = joinLines(horizontals, reach).filter((l) => l.to - l.from >= 100 * scale);
  const down = joinLines(verticals, reach);
  const rows: TableRow[] = [];
  const levels = across.sort((a, b) => a.at - b.at);
  for (let i = 0; i < levels.length; i += 1) {
    const top = levels[i]!;
    const bottom = levels.slice(i + 1).find((l) => l.at - top.at >= 10 * scale && l.from < top.to && l.to > top.from);
    if (!bottom) continue;
    const middle = (top.at + bottom.at) / 2;
    const edges = down
      .filter((v) => v.from <= middle && v.to >= middle && v.to - v.from >= 0.6 * (bottom.at - top.at))
      .map((v) => v.at)
      .sort((a, b) => a - b)
      .filter((x, k, all) => k === 0 || x - all[k - 1]! >= 8 * scale);
    if (edges.length >= 4) rows.push({ top: top.at, bottom: bottom.at, edges });
  }
  // A doubled rule, or one that a tilted page breaks into two levels, would have its row read twice.
  const once: TableRow[] = [];
  for (const row of rows) {
    const height = (r: TableRow) => r.bottom - r.top;
    const shared = (r: TableRow) => Math.min(r.bottom, row.bottom) - Math.max(r.top, row.top);
    const twin = once.findIndex((r) => shared(r) > 0.6 * Math.min(height(r), height(row)) && Math.min(r.edges.at(-1)!, row.edges.at(-1)!) > Math.max(r.edges[0]!, row.edges[0]!));
    if (twin < 0) once.push(row);
    else if (row.edges.length > once[twin]!.edges.length) once[twin] = row;
  }
  return { image: { ...image, data }, rows: once };
}

/** Enlarged `by` times with cubic interpolation, which keeps the edges of small type sharp. */
export function enlarge(image: GreyImage, by: number): GreyImage {
  if (by === 1) return image;
  const cubic = (t: number) => {
    const a = Math.abs(t);
    return a <= 1 ? 1.5 * a ** 3 - 2.5 * a ** 2 + 1 : a < 2 ? -0.5 * a ** 3 + 2.5 * a ** 2 - 4 * a + 2 : 0;
  };
  const taps = (size: number) =>
    Array.from({ length: size * by }, (_, i) => {
      const centre = (i + 0.5) / by - 0.5;
      const base = Math.floor(centre);
      return [-1, 0, 1, 2].map((k) => ({ at: Math.min(size - 1, Math.max(0, base + k)), weight: cubic(centre - base - k) }));
    });
  const [w, h] = [image.width * by, image.height * by];
  const wide = new Float32Array(w * image.height);
  const columns = taps(image.width);
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let sum = 0;
      for (const tap of columns[x]!) sum += tap.weight * image.data[y * image.width + tap.at]!;
      wide[y * w + x] = sum;
    }
  }
  const data = new Uint8Array(w * h);
  const lines = taps(image.height);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let sum = 0;
      for (const tap of lines[y]!) sum += tap.weight * wide[tap.at * w + x]!;
      data[y * w + x] = Math.min(255, Math.max(0, Math.round(sum)));
    }
  }
  return { width: w, height: h, data };
}

/** Blank space between the cells of a sheet, in pixels of the page. */
export const GAP = 14;

export interface Cell extends Segment2d {
  row: number;
}

interface Segment2d {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * The cells of the ruled rows on a sheet of their own, moved apart. In the form a date and the word in
 * the next cell are two pixels apart once the rule is gone, and OCR ran them into one ("2025-10-08SELL").
 */
export function cellSheet(image: GreyImage, rows: TableRow[], scale: number): { sheet: GreyImage; cells: Cell[] } {
  const gap = Math.round(GAP * scale);
  const inset = Math.round(scale);
  const width = Math.max(1, ...rows.map((row) => row.edges.at(-1)! - row.edges[0]! + gap * (row.edges.length + 1)));
  const height = rows.reduce((sum, row) => sum + Math.round(row.bottom - row.top) + gap, gap);
  const sheet: GreyImage = { width: Math.ceil(width), height: Math.ceil(height), data: new Uint8Array(Math.ceil(width) * Math.ceil(height)).fill(255) };
  const cells: Cell[] = [];
  let y = gap;
  rows.forEach((row, index) => {
    let x = gap;
    const [top, bottom] = [Math.ceil(row.top) + inset, Math.floor(row.bottom) - inset];
    row.edges.slice(1).forEach((edge, i) => {
      const [left, right] = [Math.ceil(row.edges[i]!) + inset, Math.floor(edge) - inset + 1];
      for (let from = top; from <= bottom; from += 1) {
        const line = image.data.subarray(from * image.width + left, from * image.width + Math.max(left, right));
        if (y + from - top < sheet.height) sheet.data.set(line, (y + from - top) * sheet.width + x);
      }
      cells.push({ row: index, left: x, right: x + Math.max(0, right - left), top: y, bottom: y + bottom - top });
      x += Math.max(0, right - left) + gap;
    });
    y += Math.round(row.bottom - row.top) + gap;
  });
  return { sheet, cells };
}

/** The words of one cell in reading order. */
export function cellText(cell: Cell, words: OcrWord[], gap: number): string {
  const own = words.filter((w) => {
    const [x, y] = [w.left + w.width / 2, w.top + w.height / 2];
    return x > cell.left - gap / 2 && x < cell.right + gap / 2 && y > cell.top - gap / 2 && y < cell.bottom + gap / 2;
  });
  const tall = Math.max(1, ...own.map((w) => w.height));
  const middle = (w: OcrWord) => w.top + w.height / 2;
  const lines: OcrWord[][] = [];
  for (const word of own.sort((a, b) => middle(a) - middle(b))) {
    const line = lines.at(-1);
    if (line && middle(word) - middle(line[0]!) < 0.5 * tall) line.push(word);
    else lines.push([word]);
  }
  return lines.map((line) => line.sort((a, b) => a.left - b.left).map((w) => w.text).join(' ')).join(' ');
}

/** Each connected-by-column shape in a one-line cell, as its size and its ink in hexadecimal. */
function glyphs(sheet: GreyImage, cell: Cell): string[] {
  const ink = (x: number, y: number) => sheet.data[y * sheet.width + x]! < 128;
  const out: string[] = [];
  let from = -1;
  for (let x = cell.left; x <= cell.right; x += 1) {
    let any = false;
    for (let y = cell.top; y <= cell.bottom && !any; y += 1) any = x < cell.right && ink(x, y);
    if (any && from < 0) from = x;
    if (any || from < 0) continue;
    let [top, bottom] = [cell.bottom, cell.top];
    for (let y = cell.top; y <= cell.bottom; y += 1) for (let i = from; i < x; i += 1) if (ink(i, y)) [top, bottom] = [Math.min(top, y), Math.max(bottom, y)];
    let bits = '';
    for (let y = top; y <= bottom; y += 1) for (let i = from; i < x; i += 1) bits += ink(i, y) ? '1' : '0';
    out.push(`${x - from}x${bottom - top + 1}:${BigInt(`0b1${bits}`).toString(16)}`);
    from = -1;
  }
  return out;
}

/**
 * The figures of PSX's e-form by their exact pixels. The form is drawn by a computer, so each digit is
 * always one of these shapes (two sizes of type: the forms before and since 2025). OCR confused the
 * "8" with "6" and "5" in a third of its appearances; a shape cannot be confused. Learned from 126
 * notices, where every other shape was read as the same character every time.
 */
const FORM_FIGURES: Record<string, string> = {
  '7x10:4e2283060c1830511c': '0',
  '6x10:1732861861861c9c': '0',
  '6x10:17a30410c210843f': '2',
  '5x10:594210842109f': '1',
  '7x10:7f4081f2101020613c': '5',
  '4x10:12e22222227': '1',
  '6x10:17904107830418fe': '5',
  '4x1:1f': '-',
  '2x2:1b': '.',
  '1x2:7': '.',
  '7x10:4f31c102f63830519e': '6',
  '7x10:5f430204f0302061bc': '3',
  '7x10:5e6283071bd020e33c': '9',
  '6x10:17a10410c210843f': '2',
  '7x10:7f8204102081040820': '7',
  '7x10:430a2449142fe08102': '4',
  '7x10:4106142892285fc102': '4',
  '6x10:17a286185f0438bc': '9',
  '6x10:17810433830418fe': '3',
  '7x10:5f63838ce6383071be': '8',
  '6x10:1fe1082104208410': '7',
  '6x10:1390820ba386145e': '6',
  '6x10:17a18637a386185e': '8',
};

/** What a cell of the e-form says when it holds only a figure or a date, or null when any shape in it is something else. */
export function formFigure(sheet: GreyImage, cell: Cell): string | null {
  const shapes = glyphs(sheet, cell);
  if (shapes.length === 0) return null;
  const read = shapes.map((shape) => FORM_FIGURES[shape]);
  return read.every((character) => character !== undefined) ? read.join('') : null;
}
